'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { createCollector } = require('../src/main/collector');
const remoteCollector = require('../src/main/remote-collector');

function encodeVarint(value) {
  let v = BigInt(value);
  const bytes = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}
function fVarint(n, v) {
  return Buffer.concat([encodeVarint((n << 3) | 0), encodeVarint(v)]);
}
function fBytes(n, b) {
  const buf = Buffer.isBuffer(b) ? b : Buffer.from(String(b), 'utf8');
  return Buffer.concat([encodeVarint((n << 3) | 2), encodeVarint(buf.length), buf]);
}

function buildLocalDb(dbPath, inputTokens = 12345) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, error_details BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0);
  `);
  const tsBuf = Buffer.concat([fVarint(1, 1796900000), fVarint(2, 0)]);
  const stepMeta = fBytes(1, tsBuf);
  db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(0, 14, 3, stepMeta, null);
  const cmBuf = Buffer.concat([
    fVarint(3, 1525),
    fBytes(4, Buffer.concat([fVarint(2, inputTokens), fVarint(3, 100), fVarint(5, 500)])),
    fBytes(19, 'gemini-4-hydrogen'),
    fBytes(21, 'Gemini 4 Hydrogen (High)')
  ]);
  db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)').run(0, Buffer.concat([fBytes(1, cmBuf), fBytes(2, encodeVarint(0))]), 0);
  db.close();
}

test('remote-collector: strict local vs SSH isolation, incremental session/subagents/context, and scoped usage cache', async () => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-vario-ssh-'));
  const dataDir = path.join(rootTmp, 'local-data');
  const stateDir = path.join(rootTmp, 'state');
  const convDir = path.join(dataDir, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  try {
    // Seed a local conversation with the SAME ID as a remote conversation to verify zero local leakage
    buildLocalDb(path.join(convDir, 'conv-today.db'), 999999);

    let nowMs = Date.parse('2026-12-11T10:00:00Z');
    let remoteConnected = true;

    const rpcCounts = {
      quota: 0,
      steps: new Map(),
      gm: new Map(),
      search: 0,
      allTraj: 0
    };

    const remoteSteps = {
      'conv-today': [
        {
          type: 'CORTEX_STEP_TYPE_USER_INPUT',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: { createdAt: '2026-12-11T09:00:00Z' }
        },
        {
          type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: { createdAt: '2026-12-11T09:01:00Z' },
          invokeSubagent: {
            subagents: [{ typeName: 'research', role: 'Code Auditor', model: 'MODEL_PLACEHOLDER_M437' }],
            results: [{ conversationId: 'sub-done' }]
          }
        },
        {
          type: 'CORTEX_STEP_TYPE_CHECKPOINT',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: { createdAt: '2026-12-11T09:02:00Z' }
        }
      ],
      'conv-week': [
        {
          type: 'CORTEX_STEP_TYPE_USER_INPUT',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: { createdAt: '2026-12-08T09:00:00Z' }
        }
      ],
      'conv-old': [
        {
          type: 'CORTEX_STEP_TYPE_USER_INPUT',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: { createdAt: '2026-10-01T09:00:00Z' }
        }
      ]
    };

    const remoteGm = {
      'conv-today': [
        {
          stepIndices: [0, 1],
          chatModel: {
            modelDisplayName: 'Gemini 4 Neon (High)',
            usage: { inputTokens: 4000, outputTokens: 500, cacheReadTokens: 8000 },
            timeToFirstToken: '1.2s',
            streamingDuration: '2.5s'
          }
        }
      ],
      'sub-done': [
        {
          stepIndices: [0],
          chatModel: {
            modelDisplayName: 'Gemini 4 Hydrogen (High)',
            usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 2000 }
          }
        }
      ],
      'sub-running': [
        {
          stepIndices: [0],
          chatModel: {
            modelDisplayName: 'Gemini 4 Neon (High)',
            usage: { inputTokens: 1500, outputTokens: 300, cacheReadTokens: 3000 }
          }
        }
      ],
      'conv-week': [
        {
          stepIndices: [0],
          chatModel: {
            modelDisplayName: 'Gemini 4 Hydrogen (High)',
            usage: { inputTokens: 2000, outputTokens: 400, cacheReadTokens: 1000 }
          }
        }
      ],
      'conv-old': [
        {
          stepIndices: [0],
          chatModel: {
            modelDisplayName: 'Gemini 4 Hydrogen (High)',
            usage: { inputTokens: 6000, outputTokens: 600, cacheReadTokens: 0 }
          }
        }
      ]
    };

    let searchList = [
      { cascadeId: 'conv-today', title: 'Remote Today Chat', lastModifiedTime: '2026-12-11T09:05:00Z' },
      { cascadeId: 'conv-week', title: 'Remote Week Chat', lastModifiedTime: '2026-12-08T09:05:00Z' },
      { cascadeId: 'conv-old', title: 'Remote Old Chat', lastModifiedTime: '2026-10-01T09:05:00Z' }
    ];

    const fakeRemoteConn = {
      async callRemoteLs(method, body = {}) {
        if (!remoteConnected) {
          throw new Error('Not connected.');
        }
        if (method === 'RetrieveUserQuotaSummary') {
          rpcCounts.quota++;
          return {
            status: 200,
            body: {
              response: {
                groups: [
                  {
                    groupId: 'gemini-main',
                    displayName: 'Gemini Models',
                    buckets: [
                      { bucketId: 'b5h', window: '5h', remainingFraction: 0.72, resetTime: '2026-12-11T15:00:00Z' }
                    ]
                  }
                ]
              }
            }
          };
        }
        if (method === 'GetUserStatus') {
          return {
            status: 200,
            body: {
              userStatus: {
                name: 'Linux Pilot',
                email: 'linux@example.com',
                userTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra (5x)' },
                cascadeModelConfigData: {
                  clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', maxContextTokens: 512000 }]
                }
              }
            }
          };
        }
        if (method === 'GetAllCascadeTrajectories') {
          rpcCounts.allTraj++;
          return {
            status: 200,
            body: {
              trajectorySummaries: {
                'conv-today': {
                  summary: 'Remote Today Chat',
                  stepCount: remoteSteps['conv-today'].length,
                  createdTime: '2026-12-11T09:00:00Z',
                  lastModifiedTime: '2026-12-11T09:05:00Z',
                  status: 'CASCADE_RUN_STATUS_RUNNING'
                },
                'sub-running': {
                  summary: '',
                  stepCount: 5,
                  createdTime: '2026-12-11T09:03:00Z',
                  lastModifiedTime: '2026-12-11T09:04:00Z',
                  status: 'CASCADE_RUN_STATUS_RUNNING',
                  trajectoryMetadata: {
                    parentConversationId: 'conv-today',
                    rootConversationId: 'conv-today',
                    subagentSpec: { typeName: 'self', role: 'Live Worker' }
                  }
                }
              }
            }
          };
        }
        if (method === 'SearchConversations') {
          rpcCounts.search++;
          return { status: 200, body: { results: searchList } };
        }
        if (method === 'GetCascadeTrajectorySteps') {
          const cid = body.cascadeId;
          const off = Number(body.stepOffset) || 0;
          rpcCounts.steps.set(cid, (rpcCounts.steps.get(cid) || 0) + 1);
          const all = remoteSteps[cid] || [];
          return { status: 200, body: { steps: all.slice(off) } };
        }
        if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
          const cid = body.cascadeId;
          const off = Number(body.generatorMetadataOffset) || 0;
          rpcCounts.gm.set(cid, (rpcCounts.gm.get(cid) || 0) + 1);
          if (body.includeMessages) {
            return {
              status: 200,
              body: {
                generatorMetadata: [
                  {
                    chatModel: {
                      modelDisplayName: 'Gemini 4 Neon (High)',
                      usage: { inputTokens: 4000, cacheReadTokens: 8000 },
                      promptSections: [{ title: 'identity', content: 'R'.repeat(400), tokenType: 'TOKEN_TYPE_SYSTEM_PROMPT' }],
                      tools: [{ name: 'run_command', description: 'run', jsonSchemaString: '{}', serverName: '' }],
                      messagePrompts: [{ numTokens: 5000 }]
                    }
                  }
                ]
              }
            };
          }
          const all = remoteGm[cid] || [];
          return { status: 200, body: { generatorMetadata: all.slice(off) } };
        }
        return { status: 404, body: { error: 'unknown method' } };
      }
    };

    const sshBackend = { kind: 'ssh', hostId: 'my-linux', label: 'my-linux' };

    const collector = createCollector({
      dataDir,
      stateDir,
      pricingSyncEnabled: false,
      nowFn: () => nowMs,
      getRemoteConnectionFn: (hostId) => (hostId === 'my-linux' ? fakeRemoteConn : null),
      createRpcClientFn: () => ({
        retrieveUserQuotaSummary: async () => ({ response: { groups: [] } }),
        getUserStatus: async () => ({
          userStatus: {
            name: 'Mac Local Pilot',
            email: 'mac@example.com',
            userTier: { id: 'g1-pro-tier' },
            cascadeModelConfigData: {
              clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', maxContextTokens: 1000000 }]
            }
          }
        })
      })
    });

    // 1. Populate local quota/profile first -> MUST NOT leak into SSH Usage!
    const localQ = await collector.getQuotaSnapshot({ origin: 'https://127.0.0.1:63718' });
    assert.equal(localQ.ok, true);
    assert.equal(localQ.data.profile.name, 'Mac Local Pilot');

    const sshUsageBeforeQuota = await collector.getUsageReport({ backend: sshBackend, period: '7D' });
    assert.equal(sshUsageBeforeQuota.ok, true);
    assert.equal(sshUsageBeforeQuota.profile, null); // Never leaks Mac Local Pilot!
    // Must NOT include local SQLite's 999,999 tokens!
    assert.ok(sshUsageBeforeQuota.data.summary.tokens < 100000);

    // 2. Fetch SSH quota/profile -> isolated per SSH host
    const sshQ = await collector.getQuotaSnapshot({ origin: 'https://127.0.0.1:44707', backend: sshBackend });
    assert.equal(sshQ.ok, true);
    assert.equal(sshQ.data.profile.name, 'Linux Pilot');
    assert.equal(sshQ.data.pools[0].bucket5h.remainingFraction, 0.72);
    assert.equal(sshQ.data.summaryRings.window5h.percent, 72);
    assert.equal(rpcCounts.quota, 1);

    // Local Usage still returns Mac Local Pilot + local SQLite data
    const localUsage = await collector.getUsageReport({ period: '7D' });
    assert.equal(localUsage.profile.name, 'Mac Local Pilot');
    assert.ok(localUsage.data.summary.tokens >= 999999);

    // 3. SSH Session snapshot: main + running subagent (from GetAllCascadeTrajectories) + done subagent (from step invokeSubagent)
    const s1 = await collector.getSessionSnapshot({
      origin: 'https://127.0.0.1:44707',
      backend: sshBackend,
      conversationId: 'conv-today'
    });
    assert.equal(s1.ok, true);
    assert.equal(s1.source, 'remote-rpc');
    assert.equal(s1.data.main.turns, 1);
    assert.equal(s1.data.main.compaction.count, 1);
    assert.equal(s1.data.main.waterline.contextLimit, 512000); // From SSH clientModelConfigs, NOT local 1M!
    assert.equal(s1.data.main.totalTokens, 12500);
    assert.equal(s1.data.subagentSummary.badgeText, '1/2');
    assert.equal(s1.data.totalTokens, 12500 + 3200 + 4800);

    // 4. Incremental poll: append 1 step + 1 call to conv-today -> done subagent is NOT re-fetched!
    const doneSubGmBefore = rpcCounts.gm.get('sub-done');
    const runSubGmBefore = rpcCounts.gm.get('sub-running');
    remoteSteps['conv-today'].push({
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: '2026-12-11T09:06:00Z' }
    });
    remoteGm['conv-today'].push({
      stepIndices: [3],
      chatModel: {
        modelDisplayName: 'Gemini 4 Neon (High)',
        usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0 }
      }
    });
    const s2 = await collector.getSessionSnapshot({
      origin: 'https://127.0.0.1:44707',
      backend: sshBackend,
      conversationId: 'conv-today'
    });
    assert.equal(s2.ok, true);
    assert.equal(s2.data.main.turns, 2);
    assert.equal(s2.data.main.totalTokens, 13600);
    assert.equal(rpcCounts.gm.get('sub-done'), doneSubGmBefore); // Done subagent cached!
    assert.equal(rpcCounts.gm.get('sub-running'), runSubGmBefore + 1); // Running subagent refreshed!

    // 5. SSH Context breakdown: pure remote RPC, never reads local conv-today.db
    const ctxRes = await collector.getContextBreakdown({
      origin: 'https://127.0.0.1:44707',
      backend: sshBackend,
      conversationId: 'conv-today'
    });
    assert.equal(ctxRes.ok, true);
    assert.equal(ctxRes.source, 'remote-rpc');
    assert.equal(ctxRes.data.exactPromptTokens, 12000);
    assert.equal(ctxRes.data.waterline.contextLimit, 512000);

    // 6. SSH Usage scope & caching:
    //    Earlier 7D (30D scope) scanned conv-today + sub-done + sub-running + conv-week, NOT conv-old!
    assert.equal(rpcCounts.gm.get('conv-old') || 0, 0);
    const cacheFile = path.join(stateDir, remoteCollector.remoteUsageCacheFilename('my-linux'));
    assert.ok(fs.existsSync(cacheFile));

    // Expanding to ALL fetches conv-old and caches it
    nowMs += 15000;
    const allUsage = await collector.getUsageReport({ backend: sshBackend, period: 'ALL' });
    assert.equal(allUsage.ok, true);
    assert.equal(allUsage.profile.name, 'Linux Pilot');
    assert.equal(rpcCounts.gm.get('conv-old'), 1);
    assert.ok(allUsage.data.summary.tokens > sshUsageBeforeQuota.data.summary.tokens);

    // Switching back to Today within throttle hits cached ALL scan with 0 extra SearchConversations calls
    const searchBefore = rpcCounts.search;
    const todayRes = await collector.getTodayUsageSummary({ backend: sshBackend });
    assert.equal(todayRes.ok, true);
    assert.equal(rpcCounts.search, searchBefore);
    assert.ok(todayRes.data.totalTokens > 0);

    // 7. Disconnected SSH host fails honestly instead of falling back to local SQLite
    remoteConnected = false;
    const disconnectedSession = await collector.getSessionSnapshot({
      origin: 'https://127.0.0.1:44707',
      backend: sshBackend,
      conversationId: 'brand-new-remote-chat'
    });
    assert.equal(disconnectedSession.ok, false);
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});

test('remote-collector: Today scan only fetches chats modified today, and Usage 7D expands scope without wrong throttle', async () => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-vario-ssh-scope-'));
  const stateDir = path.join(rootTmp, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  try {
    const nowMs = Date.parse('2026-12-11T10:00:00Z');
    const fetchedGm = [];
    const fakeConn = {
      async callRemoteLs(method, body = {}) {
        if (method === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: {} } };
        if (method === 'SearchConversations') {
          return {
            status: 200,
            body: {
              results: [
                { cascadeId: 'today-1', title: 'Today', lastModifiedTime: '2026-12-11T08:00:00Z' },
                { cascadeId: 'week-1', title: 'Last Week', lastModifiedTime: '2026-12-07T08:00:00Z' }
              ]
            }
          };
        }
        if (method === 'GetCascadeTrajectorySteps') return { status: 200, body: { steps: [] } };
        if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
          fetchedGm.push(body.cascadeId);
          return {
            status: 200,
            body: {
              generatorMetadata: [
                {
                  chatModel: {
                    modelDisplayName: 'Gemini 4 Hydrogen (High)',
                    usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0 }
                  }
                }
              ]
            }
          };
        }
        return { status: 404, body: {} };
      }
    };

    const sshBackend = { kind: 'ssh', hostId: 'box-2', label: 'box-2' };
    const collector = createCollector({
      dataDir: path.join(rootTmp, 'empty-local'),
      stateDir,
      pricingSyncEnabled: false,
      nowFn: () => nowMs,
      getRemoteConnectionFn: () => fakeConn
    });

    // 1. Today scan ONLY fetches today-1 (not week-1)
    const t = await collector.getTodayUsageSummary({ backend: sshBackend });
    assert.equal(t.ok, true);
    assert.equal(t.data.totalTokens, 1100);
    assert.deepEqual(fetchedGm, ['today-1']);

    // 2. Immediately opening Usage (7D) expands scope to 30D -> fetches ONLY week-1 (today-1 hits cache!)
    const u = await collector.getUsageReport({ backend: sshBackend, period: '7D' });
    assert.equal(u.ok, true);
    assert.equal(u.data.summary.tokens, 2200);
    assert.deepEqual(fetchedGm, ['today-1', 'week-1']);
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});

test('remote-collector: quiet session polls reuse the heavy trajectory index and only send 2-byte incremental reads', async () => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-vario-ssh-idle-'));
  const stateDir = path.join(rootTmp, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  try {
    let nowMs = Date.parse('2026-12-11T10:00:00Z');
    let stepCalls = 0;
    let gmCalls = 0;
    let indexCalls = 0;
    const stepOffsets = [];
    let summary = {
      summary: 'Idle Chat',
      stepCount: 1,
      createdTime: '2026-12-11T09:00:00Z',
      lastModifiedTime: '2026-12-11T09:01:00Z',
      status: 'CASCADE_RUN_STATUS_IDLE'
    };
    const steps = [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: { createdAt: '2026-12-11T09:00:00Z' } }
    ];
    const gm = [
      {
        stepIndices: [0],
        chatModel: {
          modelDisplayName: 'Gemini 4 Neon (High)',
          usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0 }
        }
      }
    ];

    const fakeConn = {
      async callRemoteLs(method, body = {}) {
        if (method === 'GetAllCascadeTrajectories') {
          indexCalls++;
          return { status: 200, body: { trajectorySummaries: { 'idle-1': summary } } };
        }
        if (method === 'GetCascadeTrajectorySteps') {
          stepCalls++;
          stepOffsets.push(body.stepOffset);
          assert.equal(body.trajectoryVerbosity, 2);
          return { status: 200, body: { steps: steps.slice(body.stepOffset || 0) } };
        }
        if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
          gmCalls++;
          return { status: 200, body: { generatorMetadata: gm.slice(body.generatorMetadataOffset || 0) } };
        }
        return { status: 404, body: {} };
      }
    };

    const sshBackend = { kind: 'ssh', hostId: 'idle-box', label: 'idle-box' };
    const collector = createCollector({
      dataDir: path.join(rootTmp, 'empty'),
      stateDir,
      pricingSyncEnabled: false,
      nowFn: () => nowMs,
      getRemoteConnectionFn: () => fakeConn
    });

    // 1. Initial load fetches index + Steps + GM once
    const s1 = await collector.getSessionSnapshot({ backend: sshBackend, conversationId: 'idle-1' });
    assert.equal(s1.ok, true);
    assert.equal(s1.data.main.totalTokens, 1200);
    assert.equal(stepCalls, 1);
    assert.equal(gmCalls, 1);
    assert.equal(indexCalls, 1);

    // 2. Quiet polls (past the 15s active TTL, within the 60s idle TTL): no index refetch,
    //    only incremental reads at the current cursor.
    nowMs += 20000;
    const s2 = await collector.getSessionSnapshot({ backend: sshBackend, conversationId: 'idle-1' });
    assert.equal(s2.ok, true);
    assert.equal(s2.data.main.totalTokens, 1200);
    assert.equal(indexCalls, 1);
    assert.deepEqual(stepOffsets, [0, 1]);
    assert.equal(gmCalls, 2);

    // 3. New message arrives -> picked up by the incremental reads immediately.
    nowMs += 8000;
    steps.push({
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: '2026-12-11T09:05:00Z' }
    });
    gm.push({
      stepIndices: [1],
      chatModel: {
        modelDisplayName: 'Gemini 4 Neon (High)',
        usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 0 }
      }
    });
    summary = {
      ...summary,
      stepCount: 2,
      lastModifiedTime: '2026-12-11T09:05:00Z'
    };

    const s3 = await collector.getSessionSnapshot({ backend: sshBackend, conversationId: 'idle-1' });
    assert.equal(s3.ok, true);
    assert.equal(s3.data.main.turns, 2);
    assert.equal(s3.data.main.totalTokens, 1800);
    assert.equal(stepCalls, 3);
    assert.equal(gmCalls, 3);
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});
