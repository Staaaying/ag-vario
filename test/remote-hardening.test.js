'use strict';

/**
 * Regression tests for the SSH remote-support audit findings: fail-closed
 * backend routing, session cursor races, reconnect recovery, serialized usage
 * scans, safe pruning, child retries, cache-key hygiene, avatar isolation,
 * stale quota writes, and installer patch safety.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const injectMain = require('../src/main/inject-main');
const { createCollector, httpsGetLimited } = require('../src/main/collector');
const remoteCollector = require('../src/main/remote-collector');
const sqliteReader = require('../src/main/sqlite-reader');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function gmItem(input, output = 0, stepIdx = 0) {
  return {
    stepIndices: [stepIdx],
    chatModel: {
      modelDisplayName: 'Gemini 4 Neon (High)',
      usage: { inputTokens: input, outputTokens: output, cacheReadTokens: 0 }
    }
  };
}

function userStep(iso) {
  return { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: { createdAt: iso } };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// ---------------------------------------------------------------------------
// P0 · fail-closed backend routing
// ---------------------------------------------------------------------------

test('hardening: IPC routing fails closed when the SSH backend cannot be confirmed', async () => {
  const frame = { url: 'https://127.0.0.1:44707/c/abc' };
  const defaultSession = { name: 'default' };
  const sshPartition = { name: 'ssh-partition' };

  const noMapping = { remoteBackendOf: () => null };
  const cases = [
    { name: 'missing resolver', wb: {}, ses: defaultSession },
    { name: 'missing sender session', wb: noMapping },
    { name: 'missing default session', wb: noMapping, ses: defaultSession, defaultSession: null },
    { name: 'module unavailable with manager', ses: defaultSession, remoteManager: {} },
    { name: 'remoteBackendOf throws', wb: { remoteBackendOf: () => { throw new Error('boom'); } }, ses: defaultSession },
    { name: 'malformed ssh info (no hostId)', wb: { remoteBackendOf: () => ({ kind: 'ssh' }) }, ses: defaultSession },
    { name: 'unknown backend kind', wb: { remoteBackendOf: () => ({ kind: 'wsl', hostId: 'x' }) }, ses: defaultSession },
    { name: 'no mapping but non-default session', wb: { remoteBackendOf: () => undefined }, ses: sshPartition },
    { name: 'module missing and non-default session', wb: null, ses: sshPartition }
  ];

  for (const c of cases) {
    const handlers = new Map();
    let collectorCalls = 0;
    const spy = async () => {
      collectorCalls++;
      return { ok: true, data: {} };
    };
    injectMain.registerIpcHandlers({
      ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
      collector: {
        getSessionSnapshot: spy,
        getContextBreakdown: spy,
        getQuotaSnapshot: spy,
        getUsageReport: spy,
        getTodayUsageSummary: spy
      },
      windowBackends: c.wb,
      remoteManager: c.remoteManager,
      defaultSession: c.defaultSession === null ? null : defaultSession
    });
    const event = { senderFrame: frame, sender: { id: 7, mainFrame: frame, session: c.ses, getURL: () => frame.url } };
    for (const ch of ['ag-vario:get-session', 'ag-vario:get-context', 'ag-vario:get-quota', 'ag-vario:get-usage', 'ag-vario:get-today']) {
      const res = await handlers.get(ch)(event, { conversationId: 'abc' });
      assert.equal(res.ok, false, `${c.name} → ${ch} must be rejected`);
    }
    assert.equal(collectorCalls, 0, `${c.name}: no collector call may happen`);
  }

  // Positive control: default session with no SSH mapping is local.
  const local = injectMain.resolveSenderBackend(
    { sender: { session: defaultSession } },
    { windowBackends: { remoteBackendOf: () => undefined }, defaultSession }
  );
  assert.deepEqual(local, { kind: 'local' });
});

test('hardening: collector rejects malformed backends instead of serving local data', async () => {
  const root = mkTmp('ag-vario-hard-backend-');
  try {
    let localRpc = 0;
    const col = createCollector({
      dataDir: path.join(root, 'data'),
      stateDir: path.join(root, 'state'),
      pricingSyncEnabled: false,
      createRpcClientFn: () => {
        localRpc++;
        return {};
      }
    });
    for (const backend of [{ kind: 'ssh' }, { kind: 'ssh', hostId: '  ' }, { kind: 'bogus' }, 'ssh', 42]) {
      assert.equal((await col.getUsageReport({ backend })).ok, false);
      assert.equal((await col.getTodayUsageSummary({ backend })).ok, false);
      assert.equal((await col.getQuotaSnapshot({ origin: 'https://127.0.0.1:1', backend })).ok, false);
      assert.equal((await col.getSessionSnapshot({ backend, conversationId: 'abc' })).ok, false);
      assert.equal((await col.getContextBreakdown({ backend, conversationId: 'abc' })).ok, false);
    }
    assert.equal(localRpc, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P1 · session cursor races and reconnect recovery
// ---------------------------------------------------------------------------

function makeSessionConn(state) {
  return {
    async callRemoteLs(method, body = {}) {
      if (method === 'GetAllCascadeTrajectories') {
        return {
          status: 200,
          body: {
            trajectorySummaries: {
              c1: {
                summary: 'Chat',
                stepCount: state.steps.length,
                lastModifiedTime: state.modified,
                status: state.status
              }
            }
          }
        };
      }
      if (method === 'GetCascadeTrajectorySteps') {
        state.stepOffsets.push(body.stepOffset);
        if (state.gate) await state.gate;
        if ((body.stepOffset || 0) > state.steps.length) {
          return { status: 400, body: { message: 'offset out of range' } };
        }
        return { status: 200, body: { steps: state.steps.slice(body.stepOffset || 0) } };
      }
      if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
        state.gmOffsets.push(body.generatorMetadataOffset);
        return { status: 200, body: { generatorMetadata: state.gm.slice(body.generatorMetadataOffset || 0) } };
      }
      return { status: 404, body: {} };
    }
  };
}

test('hardening: concurrent polls of one session never double-count or skip', async () => {
  const root = mkTmp('ag-vario-hard-race-');
  try {
    const gate = deferred();
    const state = {
      steps: [userStep('2026-12-11T09:00:00Z')],
      gm: [gmItem(1000, 100)],
      modified: '2026-12-11T09:00:00Z',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      gate: gate.promise,
      stepOffsets: [],
      gmOffsets: []
    };
    const conn = makeSessionConn(state);
    const col = createCollector({
      dataDir: path.join(root, 'data'),
      stateDir: path.join(root, 'state'),
      pricingSyncEnabled: false,
      getRemoteConnectionFn: () => conn
    });
    const backend = { kind: 'ssh', hostId: 'h1', label: 'h1' };

    const p1 = col.getSessionSnapshot({ backend, conversationId: 'c1' });
    const p2 = col.getSessionSnapshot({ backend, conversationId: 'c1' });
    await new Promise((r) => setTimeout(r, 5));
    gate.resolve();
    state.gate = null;
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.deepEqual(state.stepOffsets, [0], 'only one in-flight Steps fetch');
    for (const r of [r1, r2]) {
      assert.equal(r.ok, true);
      assert.equal(r.data.main.turns, 1);
      assert.equal(r.data.main.totalTokens, 1100);
    }

    // Next append is fetched from the correct cursor, not past it.
    state.steps.push(userStep('2026-12-11T09:05:00Z'));
    state.gm.push(gmItem(500, 50, 1));
    const r3 = await col.getSessionSnapshot({ backend, conversationId: 'c1' });
    assert.equal(r3.data.main.turns, 2);
    assert.equal(r3.data.main.totalTokens, 1650);
    assert.equal(state.stepOffsets.at(-1), 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('hardening: reconnect with a new SshConnection resets cursors; shortened idle trajectories resync', async () => {
  const root = mkTmp('ag-vario-hard-reconnect-');
  try {
    let nowMs = Date.parse('2026-12-11T10:00:00Z');
    const stateA = {
      steps: [userStep('2026-12-11T09:00:00Z'), userStep('2026-12-11T09:01:00Z'), userStep('2026-12-11T09:02:00Z')],
      gm: [gmItem(1000), gmItem(1000, 0, 1), gmItem(1000, 0, 2)],
      modified: '2026-12-11T09:02:00Z',
      status: 'CASCADE_RUN_STATUS_IDLE',
      stepOffsets: [],
      gmOffsets: []
    };
    let conn = makeSessionConn(stateA);
    const col = createCollector({
      dataDir: path.join(root, 'data'),
      stateDir: path.join(root, 'state'),
      pricingSyncEnabled: false,
      nowFn: () => nowMs,
      getRemoteConnectionFn: () => conn
    });
    const backend = { kind: 'ssh', hostId: 'h2', label: 'h2' };

    const r1 = await col.getSessionSnapshot({ backend, conversationId: 'c1' });
    assert.equal(r1.data.main.turns, 3);
    assert.equal(r1.data.main.totalTokens, 3000);

    // Reconnect: a NEW connection object whose server reverted the chat to 1 step.
    const stateB = {
      steps: [userStep('2026-12-11T09:00:00Z')],
      gm: [gmItem(1000)],
      modified: '2026-12-11T09:10:00Z',
      status: 'CASCADE_RUN_STATUS_IDLE',
      stepOffsets: [],
      gmOffsets: []
    };
    conn = makeSessionConn(stateB);
    nowMs += 8000;
    const r2 = await col.getSessionSnapshot({ backend, conversationId: 'c1' });
    assert.equal(r2.data.main.turns, 1);
    assert.equal(r2.data.main.totalTokens, 1000);
    assert.deepEqual(stateB.stepOffsets, [0]);

    // Same connection, idle trajectory shrinks below the cursor → full resync.
    stateB.steps.push(userStep('2026-12-11T09:11:00Z'), userStep('2026-12-11T09:12:00Z'));
    stateB.gm.push(gmItem(1000, 0, 1), gmItem(1000, 0, 2));
    stateB.modified = '2026-12-11T09:12:00Z';
    nowMs += 8000;
    assert.equal((await col.getSessionSnapshot({ backend, conversationId: 'c1' })).data.main.turns, 3);
    stateB.steps = [userStep('2026-12-11T09:00:00Z')];
    stateB.gm = [gmItem(1000)];
    stateB.modified = '2026-12-11T09:20:00Z';
    nowMs += 8000;
    const r4 = await col.getSessionSnapshot({ backend, conversationId: 'c1' });
    assert.equal(r4.data.main.turns, 1);
    assert.equal(r4.data.main.totalTokens, 1000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('hardening: remote client rejects malformed 200 bodies instead of treating them as "no new data"', async () => {
  const { createRemoteRpcClient } = require('../src/main/rpc-client');
  const client = createRemoteRpcClient({
    hostId: 'h',
    getConnection: () => ({ callRemoteLs: async () => ({ status: 200, body: undefined }) })
  });
  await assert.rejects(() => client.getCascadeTrajectorySteps('c1', 3), /Invalid JSON/);
});

// ---------------------------------------------------------------------------
// P1 · usage scans: serialization, scope rank, pruning, retries
// ---------------------------------------------------------------------------

function makeUsageConn(cfg) {
  const stats = { activeScans: 0, maxActiveScans: 0, allCalls: 0, gm: [] };
  const conn = {
    async callRemoteLs(method, body = {}) {
      if (method === 'GetAllCascadeTrajectories') {
        stats.allCalls++;
        stats.activeScans++;
        stats.maxActiveScans = Math.max(stats.maxActiveScans, stats.activeScans);
        await new Promise((r) => setTimeout(r, 2));
        stats.activeScans--;
        return { status: 200, body: { trajectorySummaries: cfg.summaries || {} } };
      }
      if (method === 'SearchConversations') {
        return { status: 200, body: { results: typeof cfg.search === 'function' ? cfg.search() : cfg.search } };
      }
      if (method === 'GetCascadeTrajectorySteps') {
        if (cfg.stepsFail && cfg.stepsFail(body.cascadeId)) return { status: 503, body: { message: 'busy' } };
        return { status: 200, body: { steps: (cfg.steps && cfg.steps[body.cascadeId]) || [] } };
      }
      if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
        stats.gm.push(body.cascadeId);
        if (cfg.gmFail && cfg.gmFail(body.cascadeId)) return { status: 503, body: { message: 'busy' } };
        return { status: 200, body: { generatorMetadata: [gmItem(1000, 100)] } };
      }
      return { status: 404, body: {} };
    }
  };
  return { conn, stats };
}

test('hardening: overlapping TODAY/30D/ALL usage scans run one writer at a time and report true coverage', async () => {
  const root = mkTmp('ag-vario-hard-scan-');
  try {
    let nowMs = Date.parse('2026-12-11T10:00:00Z');
    const { conn, stats } = makeUsageConn({
      search: [
        { cascadeId: 'm-today', title: 'T', lastModifiedTime: '2026-12-11T08:00:00Z' },
        { cascadeId: 'm-old', title: 'O', lastModifiedTime: '2026-09-01T08:00:00Z' }
      ]
    });
    const col = createCollector({
      dataDir: path.join(root, 'data'),
      stateDir: path.join(root, 'state'),
      pricingSyncEnabled: false,
      nowFn: () => nowMs,
      getRemoteConnectionFn: () => conn
    });
    const backend = { kind: 'ssh', hostId: 'h3', label: 'h3' };

    const results = await Promise.all([
      col.getTodayUsageSummary({ backend }),
      col.getUsageReport({ backend, period: '7D' }),
      col.getUsageReport({ backend, period: 'ALL' })
    ]);
    assert.ok(results.every((r) => r.ok));
    assert.equal(stats.maxActiveScans, 1, 'never two scans at once');
    assert.equal(stats.gm.filter((id) => id === 'm-today').length, 1, 'shared cache: m-today fetched once');
    assert.equal(stats.gm.filter((id) => id === 'm-old').length, 1);

    // ALL → forced 30D → ALL must rescan, because the 30D scan only covered 30 days.
    const allCallsBefore = stats.allCalls;
    await col.getUsageReport({ backend, period: '7D', force: true });
    await col.getUsageReport({ backend, period: 'ALL' });
    assert.equal(stats.allCalls, allCallsBefore + 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('hardening: usage cache is never pruned from an empty, capped, or one-sided search response', async () => {
  const root = mkTmp('ag-vario-hard-prune-');
  try {
    const nowMs = Date.parse('2026-12-11T10:00:00Z');
    let search = [
      { cascadeId: 'keep-a', title: 'A', lastModifiedTime: '2026-12-10T08:00:00Z' },
      { cascadeId: 'keep-b', title: 'B', lastModifiedTime: '2026-12-09T08:00:00Z' }
    ];
    const { conn } = makeUsageConn({ search: () => search });
    const col = createCollector({
      dataDir: path.join(root, 'data'),
      stateDir: path.join(root, 'state'),
      pricingSyncEnabled: false,
      nowFn: () => nowMs,
      getRemoteConnectionFn: () => conn
    });
    const backend = { kind: 'ssh', hostId: 'h4', label: 'h4' };
    const cachePath = path.join(root, 'state', remoteCollector.remoteUsageCacheFilename('h4'));

    await col.getUsageReport({ backend, period: 'ALL', force: true });
    const ids = () => Object.keys(JSON.parse(fs.readFileSync(cachePath, 'utf8')).entries).sort();
    assert.deepEqual(ids(), ['keep-a', 'keep-b']);

    // Empty list: not proof of deletion.
    search = [];
    await col.getUsageReport({ backend, period: 'ALL', force: true });
    assert.deepEqual(ids(), ['keep-a', 'keep-b']);

    // A list at the request limit may be truncated: no pruning, flagged as truncated.
    search = Array.from({ length: remoteCollector.SEARCH_LIMIT }, (_, i) => ({
      cascadeId: `bulk-${i}`,
      title: `Bulk ${i}`,
      lastModifiedTime: '2026-08-01T08:00:00Z'
    }));
    const capped = await col.getUsageReport({ backend, period: '7D', force: true });
    assert.equal(capped.scanStats.truncated, true);
    assert.ok(ids().includes('keep-a') && ids().includes('keep-b'));

    // A complete list that genuinely drops keep-b (newer than the oldest hit) prunes it.
    search = [
      { cascadeId: 'keep-a', title: 'A', lastModifiedTime: '2026-12-10T08:00:00Z' },
      { cascadeId: 'older', title: 'Old', lastModifiedTime: '2026-11-01T08:00:00Z' }
    ];
    await col.getUsageReport({ backend, period: 'ALL', force: true });
    assert.ok(ids().includes('keep-a'));
    assert.ok(!ids().includes('keep-b'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('hardening: step-only children are retried after failure and a failed Steps read never seals the parent', async () => {
  const root = mkTmp('ag-vario-hard-child-');
  try {
    let nowMs = Date.parse('2026-12-11T10:00:00Z');
    let childFails = true;
    let stepsFail = true;
    const parentSteps = [
      userStep('2026-12-11T09:00:00Z'),
      {
        type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: { createdAt: '2026-12-11T09:01:00Z' },
        invokeSubagent: { subagents: [{ role: 'Worker' }], results: [{ conversationId: 'kid-1' }] }
      }
    ];
    const { conn, stats } = makeUsageConn({
      search: [
        { cascadeId: 'parent', title: 'P', lastModifiedTime: '2026-12-11T09:05:00Z' },
        // Search also lists the child as if it were top-level.
        { cascadeId: 'kid-1', title: 'Kid', lastModifiedTime: '2026-12-11T09:04:00Z' }
      ],
      steps: { parent: parentSteps },
      stepsFail: (id) => id === 'parent' && stepsFail,
      gmFail: (id) => id === 'kid-1' && childFails
    });
    const col = createCollector({
      dataDir: path.join(root, 'data'),
      stateDir: path.join(root, 'state'),
      pricingSyncEnabled: false,
      nowFn: () => nowMs,
      getRemoteConnectionFn: () => conn
    });
    const backend = { kind: 'ssh', hostId: 'h5', label: 'h5' };

    // Scan 1: parent Steps fail → parent stored as partial.
    const u1 = await col.getUsageReport({ backend, period: '7D', force: true });
    assert.ok(u1.scanStats.errors.some((e) => e.conversationId === 'parent'));

    // Scan 2: Steps recover → parent rescanned (not sealed); child GM still failing.
    stepsFail = false;
    nowMs += 15000;
    const gmParentBefore = stats.gm.filter((id) => id === 'parent').length;
    const u2 = await col.getUsageReport({ backend, period: '7D', force: true });
    assert.equal(stats.gm.filter((id) => id === 'parent').length, gmParentBefore + 1);
    assert.ok(u2.scanStats.errors.some((e) => e.conversationId === 'kid-1'));

    // Scan 3: child recovers → retried and rolled up under the parent, counted once.
    childFails = false;
    nowMs += 15000;
    const u3 = await col.getUsageReport({ backend, period: '7D', force: true });
    assert.equal(u3.scanStats.errors.length, 0);
    const top = u3.data.topSessions;
    assert.equal(top.length, 1, 'child is not listed as a separate top-level chat');
    assert.equal(top[0].conversationId, 'parent');
    assert.equal(top[0].subagentCount, 1);
    assert.equal(u3.data.summary.tokens, 2200);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P2 · cache key hygiene and relationship sanity
// ---------------------------------------------------------------------------

test('hardening: reserved object keys are rejected and the remote cache dictionary is prototype-free', () => {
  for (const id of ['__proto__', 'constructor', 'prototype']) {
    assert.equal(sqliteReader.isValidConversationId(id), false);
  }
  assert.equal(sqliteReader.isValidConversationId('abc-123_X'), true);

  const root = mkTmp('ag-vario-hard-proto-');
  try {
    const p = path.join(root, 'cache.json');
    fs.writeFileSync(
      p,
      '{"version":1,"entries":{"__proto__":{"calls":[]},"good":{"calls":[]},"bad":{"calls":"x"},"constructor":{"calls":[]}}}'
    );
    const loaded = remoteCollector.loadRemoteCache(p);
    assert.equal(Object.getPrototypeOf(loaded.entries), null);
    assert.deepEqual(Object.keys(loaded.entries), ['good']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('hardening: self-referencing children are treated as main sessions, never as their own subagent', () => {
  const idx = remoteCollector.parseRemoteTrajectoriesIndex({
    trajectorySummaries: {
      loop: {
        summary: 'Loop',
        stepCount: 1,
        trajectoryMetadata: { parentConversationId: 'loop', rootConversationId: 'loop' }
      },
      kid: {
        summary: 'Kid',
        stepCount: 1,
        trajectoryMetadata: { parentConversationId: 'root', rootConversationId: 'root' }
      }
    }
  });
  assert.equal(idx.byId.get('loop').isChild, false);
  assert.equal((idx.childrenByRoot.get('loop') || []).length, 0);
  assert.equal(idx.byId.get('kid').rootConversationId, 'root');
});

// ---------------------------------------------------------------------------
// P1 · avatar isolation and stale quota writes
// ---------------------------------------------------------------------------

test('hardening: SSH avatars ignore the local custom avatar, use isolated cache keys, and refuse private hosts', async () => {
  const root = mkTmp('ag-vario-hard-avatar-');
  try {
    const stateDir = path.join(root, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'avatar-custom.png'), Buffer.from('LOCALPNG'));
    const fetched = [];
    const col = createCollector({
      dataDir: path.join(root, 'data'),
      stateDir,
      pricingSyncEnabled: false,
      fetchUrlFn: async (url) => {
        fetched.push(url);
        return { contentType: 'image/png', buffer: Buffer.from('REMOTEPNG') };
      }
    });

    const local = await col.resolveAvatarDataUrl({ profilePictureUrl: 'https://cdn.example/p.png' });
    assert.ok(local.includes(Buffer.from('LOCALPNG').toString('base64')));

    const ssh = await col.resolveAvatarDataUrl({
      profilePictureUrl: 'https://cdn.example/p.png',
      backend: { kind: 'ssh', hostId: 'h6' }
    });
    assert.ok(ssh.includes(Buffer.from('REMOTEPNG').toString('base64')));
    assert.deepEqual(fetched, ['https://cdn.example/p.png']);

    assert.equal(await col.resolveAvatarDataUrl({ profilePictureUrl: 'https://x/p.png', backend: { kind: 'ssh' } }), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  const { EventEmitter } = require('node:events');
  const mockGet = (redirectTo) => (parsed, _opts, cb) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = () => {};
    queueMicrotask(() => {
      const res = new EventEmitter();
      res.statusCode = 302;
      res.headers = { location: redirectTo };
      res.resume = () => {};
      cb(res);
    });
    return req;
  };
  for (const bad of ['https://127.0.0.1/a.png', 'https://10.0.0.5/a.png', 'https://[::1]/a.png', 'https://printer.local/a.png']) {
    await assert.rejects(
      httpsGetLimited(bad, { requireImage: true, rejectPrivateHosts: true, getFn: mockGet('https://cdn.example/x') }),
      /Private or local hosts/
    );
  }
  await assert.rejects(
    httpsGetLimited('https://cdn.example/a.png', {
      requireImage: true,
      rejectPrivateHosts: true,
      getFn: mockGet('https://192.168.1.20/internal.png')
    }),
    /Private or local hosts/
  );
});

test('hardening: an older, slower quota refresh never overwrites a newer committed profile', async () => {
  const root = mkTmp('ag-vario-hard-quota-');
  try {
    const slow = deferred();
    let call = 0;
    const conn = {
      async callRemoteLs(method) {
        if (method === 'RetrieveUserQuotaSummary') return { status: 200, body: { response: { groups: [] } } };
        if (method === 'GetUserStatus') {
          call++;
          if (call === 1) {
            await slow.promise;
            return { status: 200, body: { userStatus: { name: 'Stale Name' } } };
          }
          return { status: 200, body: { userStatus: { name: 'Fresh Name' } } };
        }
        return { status: 404, body: {} };
      }
    };
    const col = createCollector({
      dataDir: path.join(root, 'data'),
      stateDir: path.join(root, 'state'),
      pricingSyncEnabled: false,
      getRemoteConnectionFn: () => conn
    });
    const backend = { kind: 'ssh', hostId: 'h7', label: 'h7' };

    const older = col.getQuotaSnapshot({ origin: 'https://127.0.0.1:1', backend, force: true });
    const newer = await col.getQuotaSnapshot({ origin: 'https://127.0.0.1:1', backend, force: true });
    assert.equal(newer.data.profile.name, 'Fresh Name');
    slow.resolve();
    const olderRes = await older;
    assert.equal(olderRes.stale, true);

    const cached = await col.getQuotaSnapshot({ origin: 'https://127.0.0.1:1', backend });
    assert.equal(cached.cached, true);
    assert.equal(cached.data.profile.name, 'Fresh Name');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P1 · installer patch safety
// ---------------------------------------------------------------------------

test('hardening: sshBridge patch keeps host code on same-line brace layouts and ignores commented anchors', () => {
  const { patchSshBridgeSource } = require('../scripts/install');
  const layouts = [
    [
      '/* multi-line comment',
      'function registerSshBridgeIpc(fake) {',
      '*/ const s = "function registerSshBridgeIpc(other) {";',
      "const t = 'function registerSshBridgeIpc(other) {';",
      'const u = `function registerSshBridgeIpc(other) {`;',
      'u.trim(); // function registerSshBridgeIpc(old) {',
      'function registerSshBridgeIpc(backend) { backend.register(); }',
      'registerSshBridgeIpc(backend);'
    ].join('\n'),
    'function registerSshBridgeIpc(backend) { backend.register();\n}\nregisterSshBridgeIpc(backend);',
    'function registerSshBridgeIpc(backend) {\n    backend.register();\n}\nregisterSshBridgeIpc(backend);',
    '// function registerSshBridgeIpc(old) {\nfunction registerSshBridgeIpc(backend) {\n  backend.register();\n}\nregisterSshBridgeIpc(backend);'
  ];
  for (const src of layouts) {
    const calls = [];
    vm.runInNewContext(patchSshBridgeSource(src), {
      backend: { register: () => calls.push('host') },
      require: () => ({ attachRemoteManager: () => calls.push('hud') })
    });
    assert.deepEqual(calls.sort(), ['host', 'hud']);
  }
  assert.throws(() => patchSshBridgeSource('const x = 1;'), /found 0/);
});

const stamp = '2026-12-11T09:00:00Z';
const backend = { kind: 'ssh', hostId: 'remote' };
const chat = { backend, conversationId: 'root' };
const unavailable = { ok: false, error: 'SSH remote connection unavailable' };

function remoteFixture(t, overrides = {}) {
  const stateDir = mkTmp('ag-vario-remote-');
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const client = {
    epoch: 1,
    getConnectionEpoch() { return this.epoch; },
    getAllCascadeTrajectories: async () => ({
      trajectorySummaries: { root: { stepCount: 1, lastModifiedTime: stamp } }
    }),
    searchConversations: async () => ({}),
    getCascadeTrajectorySteps: async (_, offset) => ({ steps: [userStep(stamp)].slice(offset) }),
    getCascadeTrajectoryGeneratorMetadata: async (_, { offset }) => ({ generatorMetadata: [gmItem(100)].slice(offset) }),
    ...overrides
  };
  const col = createCollector({
    stateDir,
    dataDir: stateDir,
    nowFn: () => Date.parse(stamp),
    pricingSyncEnabled: false,
    createRemoteRpcClientFn: () => client
  });
  const cachePath = path.join(stateDir, remoteCollector.remoteUsageCacheFilename(backend.hostId));
  return { col, client, cachePath };
}

test('session: an old idle index cannot undo appends, even when forced refresh fails', async (t) => {
  const steps = [userStep(stamp)];
  const offsets = [];
  let reads = 0;
  const { col } = remoteFixture(t, {
    async getAllCascadeTrajectories() {
      if (++reads === 2) throw new Error('index offline');
      return { trajectorySummaries: { root: { stepCount: steps.length } } };
    },
    async getCascadeTrajectorySteps(_, offset) {
      offsets.push(offset);
      return { steps: steps.slice(offset) };
    }
  });
  await col.getSessionSnapshot(chat);
  steps.push(userStep(stamp));
  assert.equal((await col.getSessionSnapshot(chat)).data.main.turns, 2);
  assert.equal(reads, 1);
  for (let i = 0; i < 3; i++) assert.equal((await col.getSessionSnapshot(chat)).data.main.turns, 2);
  assert.deepEqual(offsets, [0, 1, 2, 2, 2]);
  assert.equal(reads, 3);
});

test('session: 65 unchanged completed children stay cached and a running child retries 4xx from zero', async (t) => {
  const summaries = { root: { stepCount: 1 } };
  for (let i = 0; i < 65; i++) summaries['done-' + i] = { parentConversationId: 'root' };
  summaries.live = { parentConversationId: 'root', status: 'CASCADE_RUN_STATUS_RUNNING' };
  const liveOffsets = [];
  let completedReads = 0;
  const { col } = remoteFixture(t, {
    getAllCascadeTrajectories: async () => ({ trajectorySummaries: summaries }),
    async getCascadeTrajectoryGeneratorMetadata(id, { offset }) {
      if (id === 'live') {
        liveOffsets.push(offset);
        if (offset) throw Object.assign(new Error('bad offset'), { statusCode: 400 });
        return { generatorMetadata: [gmItem(liveOffsets.length)] };
      }
      if (id.startsWith('done-')) completedReads++;
      return { generatorMetadata: [gmItem(10)].slice(offset) };
    }
  });
  assert.equal((await col.getSessionSnapshot(chat)).data.totalTokens, 661);
  assert.equal((await col.getSessionSnapshot(chat)).data.totalTokens, 663);
  assert.deepEqual(liveOffsets, [0, 1, 0]);
  assert.equal(completedReads, 65);
});

test('rollback: new parent steps revoke removed children in Session, Usage and the saved JSON', async (t) => {
  const steps = [userStep(stamp), {
    metadata: { createdAt: stamp },
    invokeSubagent: { results: [{ conversationId: 'gone' }, { conversationId: 'indexed' }] }
  }];
  const { col, cachePath } = remoteFixture(t, {
    getAllCascadeTrajectories: async () => ({
      trajectorySummaries: {
        root: { stepCount: steps.length, lastModifiedTime: stamp },
        indexed: { parentConversationId: 'root', lastModifiedTime: stamp }
      }
    }),
    getCascadeTrajectorySteps: async (_, offset) => ({ steps: steps.slice(offset) })
  });
  assert.equal((await col.getSessionSnapshot(chat)).data.totalTokens, 300);
  assert.equal((await col.getUsageReport({ backend })).data.summary.tokens, 300);
  steps.pop();
  // Let an out-of-range offset return an empty page instead of HTTP 400.
  await col.getUsageReport({ backend, force: true });
  assert.equal((await col.getSessionSnapshot(chat)).data.totalTokens, 200);
  assert.equal((await col.getUsageReport({ backend })).data.summary.tokens, 200);
  assert.deepEqual(Object.keys(remoteCollector.loadRemoteCache(cachePath).entries).sort(), ['indexed', 'root']);
});

test('remote RPC failures never produce an empty Session or Today and failed GM skips usage Steps', async (t) => {
  let steps = 0;
  const { col } = remoteFixture(t, {
    async getCascadeTrajectorySteps() { steps++; return { steps: [userStep(stamp)] }; },
    async getCascadeTrajectoryGeneratorMetadata() { throw new Error('GM unavailable'); }
  });
  const failed = { ok: false, error: 'GM unavailable' };
  assert.deepEqual(await col.getSessionSnapshot(chat), failed);
  assert.deepEqual(await col.getTodayUsageSummary({ backend }), failed);
  assert.equal(steps, 1);
});

test('usage: three workers never exceed three simultaneous GM and Steps requests', async (t) => {
  let active = 0;
  let peak = 0;
  const wait = async () => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return {};
  };
  const { col } = remoteFixture(t, {
    getAllCascadeTrajectories: async () => ({
      trajectorySummaries: Object.fromEntries(Array.from({ length: 10 }, (_, i) => ['c' + i, {}]))
    }),
    getCascadeTrajectoryGeneratorMetadata: wait,
    getCascadeTrajectorySteps: wait
  });
  const report = await col.getUsageReport({ backend });
  assert.equal(report.scanStats.scanned, 10);
  assert.equal(peak, 3);
});

test('Today: authoritative GM+Steps scan avoids locking in stale cross-midnight session fallback dates', async (t) => {
  const yesterday = '2026-12-10T09:00:00Z';
  const today = '2026-12-11T09:00:00Z';
  let steps = [userStep(yesterday)];
  let calls = [gmItem(100, 0, 0), gmItem(900, 0, 1)];
  let summary = { stepCount: 1, lastModifiedTime: yesterday, status: 'CASCADE_RUN_STATUS_IDLE' };
  const { col } = remoteFixture(t, {
    getAllCascadeTrajectories: async () => ({ trajectorySummaries: { root: summary } }),
    searchConversations: async () => ({ results: [{ cascadeId: 'root', lastModifiedTime: summary.lastModifiedTime }] }),
    getCascadeTrajectorySteps: async (_, off) => ({ steps: steps.slice(off) }),
    getCascadeTrajectoryGeneratorMetadata: async (_, { offset }) => ({ generatorMetadata: calls.slice(offset) })
  });

  // Poll 1: GM saw call[1] before Steps saw step[1], so live session fell back to yesterday.
  await col.getSessionSnapshot(chat);
  // Now step[1] is present with today's timestamp.
  steps = [userStep(yesterday), userStep(today)];
  summary = { stepCount: 2, lastModifiedTime: today, status: 'CASCADE_RUN_STATUS_IDLE' };

  const todayRes = await col.getTodayUsageSummary({ backend });
  assert.equal(todayRes.ok, true);
  assert.equal(todayRes.data.totalTokens, 900);
});

test('session & usage: 1->0 rollback resets calls, GM failure on cached session returns ok:false, Usage all-fail returns ok:false, and revoked indexed child is purged', async (t) => {
  let stepList = [
    userStep('2026-12-11T09:00:00Z'),
    {
      type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: '2026-12-11T09:01:00Z' },
      invokeSubagent: { subagents: [{ role: 'Helper' }], results: [{ conversationId: 'kid-idx' }] }
    }
  ];
  let gmList = [gmItem(100, 0, 0)];
  let includeKid = true;
  let gmFail = false;
  let nowMs = Date.parse('2026-12-11T09:05:00Z');
  const stateDir = mkTmp('ag-vario-rollback-zero-');
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const client = {
    epoch: 1,
    getConnectionEpoch() { return this.epoch; },
    getAllCascadeTrajectories: async () => ({
      trajectorySummaries: {
        root: { stepCount: stepList.length, lastModifiedTime: '2026-12-11T09:05:00Z', status: 'CASCADE_RUN_STATUS_IDLE' },
        ...(includeKid
          ? {
              'kid-idx': {
                stepCount: 1,
                lastModifiedTime: '2026-12-11T09:02:00Z',
                status: 'CASCADE_RUN_STATUS_IDLE',
                trajectoryMetadata: { parentConversationId: 'root', rootConversationId: 'root' }
              }
            }
          : {})
      }
    }),
    searchConversations: async () => ({ results: [{ cascadeId: 'root', lastModifiedTime: '2026-12-11T09:05:00Z' }] }),
    getCascadeTrajectorySteps: async (_, off) => ({ steps: stepList.slice(off) }),
    getCascadeTrajectoryGeneratorMetadata: async (id, { offset }) => {
      if (gmFail) throw new Error('rpc down');
      const list = id === 'kid-idx' ? [gmItem(800, 0, 0)] : gmList;
      return { generatorMetadata: list.slice(offset) };
    }
  };
  const col = createCollector({
    stateDir,
    dataDir: stateDir,
    nowFn: () => nowMs,
    pricingSyncEnabled: false,
    createRemoteRpcClientFn: () => client
  });

  // 1. Seed Session + Usage with indexed child
  assert.equal((await col.getSessionSnapshot(chat)).data.totalTokens, 900);
  const u1 = await col.getUsageReport({ backend, period: 'ALL', force: true });
  assert.equal(u1.ok, true);
  assert.equal(u1.data.summary.tokens, 900);

  // 2. Rollback root to 0 steps & revoke kid-idx from both steps and index; advance past 60s idle index TTL
  stepList = [];
  gmList = [];
  includeKid = false;
  nowMs += 65_000;
  const sZero = await col.getSessionSnapshot(chat);
  assert.equal(sZero.ok, true);
  assert.equal(sZero.data.totalTokens, 0);

  const u2 = await col.getUsageReport({ backend, period: 'ALL', force: true });
  assert.equal(u2.ok, true);
  assert.equal(u2.data.summary.tokens, 0);

  // 3. After loading calls, GM failure on live connection must return ok:false (never stale ok:true)
  stepList = [userStep('2026-12-11T09:00:00Z')];
  gmList = [gmItem(250, 0, 0)];
  assert.equal((await col.getSessionSnapshot(chat)).data.totalTokens, 250);
  gmFail = true;
  assert.equal((await col.getSessionSnapshot(chat)).ok, false);

  // 4. Usage with all candidates failing and 0 cache hits returns ok:false
  const { col: failCol } = remoteFixture(t, {
    getCascadeTrajectoryGeneratorMetadata: async () => {
      throw new Error('all gm failed');
    }
  });
  const failUsage = await failCol.getUsageReport({ backend, period: '7D', force: true });
  assert.equal(failUsage.ok, false);
  assert.match(failUsage.error, /all gm failed/);

  // 5. Electron requireSession rejects null === null
  const nullBoth = injectMain.resolveSenderBackend(
    { sender: {} },
    { windowBackends: { remoteBackendOf: () => undefined }, defaultSession: null, requireSession: true }
  );
  assert.deepEqual(nullBoth, { kind: 'unknown' });
});

test('reconnect: late Session and Context cannot revive a previous cursor, and disconnect rejects cached data', async (t) => {
  const gate = deferred();
  const started = deferred();
  const { col, client } = remoteFixture(t, {
    async getCascadeTrajectoryGeneratorMetadata(_, { offset }) {
      const epoch = this.epoch;
      if (epoch === 1) {
        started.resolve();
        await gate.promise;
      }
      return { generatorMetadata: [gmItem(100 * epoch)].slice(offset) };
    }
  });
  const old = col.getSessionSnapshot(chat);
  const context = col.getContextBreakdown(chat);
  await started.promise;
  await new Promise((resolve) => setImmediate(resolve));
  client.epoch++;
  assert.equal((await col.getSessionSnapshot(chat)).data.totalTokens, 200);
  gate.resolve();
  assert.deepEqual(await old, unavailable);
  assert.deepEqual(await context, unavailable);
  assert.equal((await col.getSessionSnapshot(chat)).data.totalTokens, 200);
  client.epoch = null;
  assert.deepEqual(await col.getSessionSnapshot(chat), unavailable);
});

for (const stage of ['GM', 'file write']) {
  test(`reconnect: new usage scan bypasses old ${stage} and alone commits to memory and disk`, async (t) => {
    const gate = deferred();
    const started = deferred();
    const { col, client, cachePath } = remoteFixture(t, {
      async getCascadeTrajectoryGeneratorMetadata() {
        const epoch = this.epoch;
        if (stage === 'GM' && epoch === 1) {
          started.resolve();
          await gate.promise;
        }
        return { generatorMetadata: [gmItem(epoch * 100)] };
      }
    });
    if (stage === 'file write') {
      const write = fs.promises.writeFile;
      t.mock.method(fs.promises, 'writeFile', async (...args) => {
        await write(...args);
        if (client.epoch === 1) {
          started.resolve();
          await gate.promise;
        }
      });
    }
    const old = col.getUsageReport({ backend });
    await started.promise;
    client.epoch++;
    const fresh = await col.getUsageReport({ backend });
    assert.equal(fresh.data.summary.tokens, 200);
    gate.resolve();
    assert.deepEqual(await old, unavailable);
    assert.equal((await col.getUsageReport({ backend })).data.summary.tokens, 200);
    assert.equal((await col.getUsageReport({ backend, force: true })).data.summary.tokens, 200);
    assert.equal(remoteCollector.loadRemoteCache(cachePath).entries.root.calls[0].inputTokens, 200);
    assert.deepEqual(fs.readdirSync(path.dirname(cachePath)), [path.basename(cachePath)]);
  });
}

test('reconnect: SSH quota, account and model configs expire together, including in-flight quota', async (t) => {
  const gate = deferred();
  let delay = false;
  const { col, client } = remoteFixture(t, {
    async retrieveUserQuotaSummary() { return { response: { groups: [] } }; },
    async getUserStatus() {
      const epoch = this.epoch;
      if (delay) await gate.promise;
      return { userStatus: {
        name: 'Pilot ' + epoch,
        cascadeModelConfigData: {
          clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', maxContextTokens: 512000 * epoch }]
        }
      } };
    }
  });
  assert.equal((await col.getQuotaSnapshot({ backend })).data.profile.name, 'Pilot 1');
  assert.equal((await col.getSessionSnapshot(chat)).data.main.waterline.contextLimit, 512000);
  delay = true;
  const late = col.getQuotaSnapshot({ backend, force: true });
  client.epoch++;
  gate.resolve();
  assert.deepEqual(await late, unavailable);
  assert.equal((await col.getUsageReport({ backend })).profile, null);
  const fresh = await col.getSessionSnapshot({ ...chat, contextLimitHint: 123456 });
  assert.equal(fresh.data.main.waterline.contextLimit, 123456);
  const q = await col.getQuotaSnapshot({ backend });
  assert.equal(q.cached, false);
  assert.equal(q.data.profile.name, 'Pilot 2');
  client.epoch++;
  assert.equal((await col.getUsageReport({ backend })).profile, null);
  assert.equal((await col.getQuotaSnapshot({ backend })).data.profile.name, 'Pilot 3');
  client.epoch = null;
  assert.deepEqual(await col.getQuotaSnapshot({ backend }), unavailable);
});

test('session: concurrent polls share the same 4xx recovery and clear the previous child cursor', async (t) => {
  const steps = [userStep(stamp), {
    metadata: { createdAt: stamp },
    invokeSubagent: { results: [{ conversationId: 'kid' }] }
  }];
  const offsets = [];
  const childOffsets = [];
  const { col } = remoteFixture(t, {
    getAllCascadeTrajectories: async () => ({ trajectorySummaries: {
      root: { stepCount: steps.length },
      kid: { parentConversationId: 'root', stepCount: 1 }
    } }),
    async getCascadeTrajectorySteps(_, offset) {
      offsets.push(offset);
      if (offset > steps.length) throw Object.assign(new Error('reverted'), { statusCode: 400 });
      return { steps: steps.slice(offset) };
    },
    async getCascadeTrajectoryGeneratorMetadata(id, { offset }) {
      if (id === 'kid') childOffsets.push(offset);
      return { generatorMetadata: [gmItem(steps.length * 100)].slice(offset) };
    }
  });
  assert.equal((await col.getSessionSnapshot(chat)).data.totalTokens, 400);
  steps.pop();
  const results = await Promise.all([col.getSessionSnapshot(chat), col.getSessionSnapshot(chat)]);
  assert.deepEqual(results.map((r) => r.data.totalTokens), [200, 200]);
  assert.deepEqual(offsets, [0, 2, 0]);
  assert.deepEqual(childOffsets, [0, 0]);
});
