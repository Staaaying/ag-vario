'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const injectMain = require('../src/main/inject-main');

test('inject-main: isLocalMainFrameSender validates loopback and mainFrame', () => {
  const mf = { url: 'https://127.0.0.1:43000/c/123' };
  const okUrl = injectMain.isLocalMainFrameSender({
    senderFrame: mf,
    sender: { mainFrame: mf, getURL: () => mf.url }
  });
  assert.equal(okUrl.origin, 'https://127.0.0.1:43000');

  // Subframe rejected
  const subRejected = injectMain.isLocalMainFrameSender({
    senderFrame: { url: 'https://127.0.0.1:43000/iframe' },
    sender: { mainFrame: mf, getURL: () => mf.url }
  });
  assert.equal(subRejected, null);

  // External host rejected
  const extRejected = injectMain.isLocalMainFrameSender({
    senderFrame: { url: 'https://evil.example/c/123' },
    sender: { getURL: () => 'https://evil.example/c/123' }
  });
  assert.equal(extRejected, null);
});

test('inject-main: getWindowWebContents supports BrowserWindow, utils, and BaseWindow contentView', () => {
  const directWc = { isDestroyed: () => false, getURL: () => 'https://127.0.0.1:1000/' };
  assert.equal(injectMain.getWindowWebContents({ webContents: directWc }), directWc);

  const hubWc = { isDestroyed: () => false, getURL: () => 'https://127.0.0.1:2000/' };
  assert.equal(
    injectMain.getWindowWebContents({}, { utils: { getHubWebContents: () => hubWc } }),
    hubWc
  );

  const curtainWc = { isDestroyed: () => false, getURL: () => 'data:text/html,loading' };
  const mainViewWc = { isDestroyed: () => false, getURL: () => 'https://127.0.0.1:3000/' };
  assert.equal(
    injectMain.getWindowWebContents({
      contentView: { children: [{ webContents: curtainWc }, { webContents: mainViewWc }] }
    }),
    mainViewWc
  );
});

test('inject-main: registerIpcHandlers binds 6 channels once and enforces loopback origin', async () => {
  const handlers = new Map();
  const fakeIpcMain = {
    handle(channel, fn) {
      handlers.set(channel, fn);
    }
  };
  let seenOrigin = null;
  const fakeCollector = {
    getSessionSnapshot: async ({ origin }) => {
      seenOrigin = origin;
      return { ok: true, data: {} };
    },
    getContextBreakdown: async () => ({ ok: true, data: {} }),
    getQuotaSnapshot: async () => ({ ok: true, data: {} }),
    getUsageReport: async () => ({ ok: true, data: {} }),
    getTodayUsageSummary: async () => ({ ok: true, data: {} })
  };

  assert.equal(injectMain.registerIpcHandlers({ ipcMain: fakeIpcMain, collector: fakeCollector }), true);
  assert.equal(handlers.size, 6);
  for (const ch of [
    'ag-vario:ping',
    'ag-vario:get-session',
    'ag-vario:get-context',
    'ag-vario:get-quota',
    'ag-vario:get-usage',
    'ag-vario:get-today'
  ]) {
    assert.ok(handlers.has(ch));
  }

  // Unauthorized sender rejected
  const badRes = await handlers.get('ag-vario:get-session')(
    { sender: { getURL: () => 'https://example.com/' } },
    { conversationId: '1' }
  );
  assert.equal(badRes.ok, false);

  // Authorized sender passes origin from event (not payload)
  const mf = { url: 'http://127.0.0.1:44444/c/abc' };
  const goodRes = await handlers.get('ag-vario:get-session')(
    { senderFrame: mf, sender: { mainFrame: mf, getURL: () => mf.url } },
    { conversationId: '1', origin: 'https://spoofed.example' }
  );
  assert.equal(goodRes.ok, true);
  assert.equal(seenOrigin, 'http://127.0.0.1:44444');
});

test('inject-main: resolves SSH sender backend via windowBackends and attaches RemoteManager', async () => {
  const handlers = new Map();
  const fakeIpcMain = {
    handle(channel, fn) {
      handlers.set(channel, fn);
    }
  };
  const seenBackends = {};
  const fakeCollector = {
    getSessionSnapshot: async ({ backend }) => {
      seenBackends.session = backend;
      return { ok: true, data: {} };
    },
    getContextBreakdown: async ({ backend }) => {
      seenBackends.context = backend;
      return { ok: true, data: {} };
    },
    getQuotaSnapshot: async ({ backend }) => {
      seenBackends.quota = backend;
      return { ok: true, data: {} };
    },
    getUsageReport: async ({ backend }) => {
      seenBackends.usage = backend;
      return { ok: true, data: {} };
    },
    getTodayUsageSummary: async ({ backend }) => {
      seenBackends.today = backend;
      return { ok: true, data: {} };
    }
  };

  const sshSender = { id: 99, mainFrame: null, getURL: () => 'https://127.0.0.1:44707/c/abc' };
  const sshFrame = { url: 'https://127.0.0.1:44707/c/abc' };
  sshSender.mainFrame = sshFrame;

  const localSender = { id: 10, mainFrame: null, getURL: () => 'https://127.0.0.1:63718/c/xyz' };
  const localFrame = { url: 'https://127.0.0.1:63718/c/xyz' };
  localSender.mainFrame = localFrame;

  const fakeWindowBackends = {
    remoteBackendOf: (sender) =>
      sender?.id === 99 ? { kind: 'ssh', hostId: 'linux-box', label: 'my-linux' } : undefined
  };

  injectMain.registerIpcHandlers({
    ipcMain: fakeIpcMain,
    collector: fakeCollector,
    windowBackends: fakeWindowBackends
  });

  const sshEvent = { senderFrame: sshFrame, sender: sshSender };
  const pingSsh = await handlers.get('ag-vario:ping')(sshEvent, {});
  assert.deepEqual(pingSsh, {
    ok: true,
    origin: 'https://127.0.0.1:44707',
    backend: { kind: 'ssh', hostId: 'linux-box', label: 'my-linux' }
  });

  await handlers.get('ag-vario:get-session')(sshEvent, { conversationId: 'abc' });
  await handlers.get('ag-vario:get-context')(sshEvent, { conversationId: 'abc' });
  await handlers.get('ag-vario:get-quota')(sshEvent, {});
  await handlers.get('ag-vario:get-usage')(sshEvent, { period: '7D' });
  await handlers.get('ag-vario:get-today')(sshEvent, {});
  for (const key of ['session', 'context', 'quota', 'usage', 'today']) {
    assert.deepEqual(seenBackends[key], { kind: 'ssh', hostId: 'linux-box', label: 'my-linux' });
  }

  const pingLocal = await handlers.get('ag-vario:ping')({ senderFrame: localFrame, sender: localSender }, {});
  assert.deepEqual(pingLocal.backend, { kind: 'local' });

  // RemoteManager connection lookup respects disposed flag
  const liveConn = { callRemoteLs: async () => ({ status: 200, body: {} }) };
  const fakeManager = {
    hosts: new Map([
      ['linux-box', { disposed: false, connection: liveConn }],
      ['gone-box', { disposed: true, connection: liveConn }]
    ])
  };
  assert.equal(injectMain.getRemoteConnection('linux-box', { remoteManager: fakeManager }), liveConn);
  assert.equal(injectMain.getRemoteConnection('gone-box', { remoteManager: fakeManager }), null);
  assert.equal(injectMain.getRemoteConnection('missing', { remoteManager: fakeManager }), null);
});

test('inject-main: buildRendererBundle compiles cleanly with vm.Script', () => {
  const bundle = injectMain.buildRendererBundle();
  assert.ok(bundle.length > 5000);
  const script = new vm.Script(bundle, { filename: 'ag-vario-renderer-bundle.js' });
  assert.ok(script);
  assert.ok(injectMain.PRELOAD_BRIDGE_SNIPPET.includes('agVarioAPI'));
});


test('inject-main: buildRendererBundle caches default dir and bypasses cache for custom rendererDir', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  // Warm default cache
  const first = injectMain.buildRendererBundle();
  const origRead = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function (...args) {
    reads++;
    return origRead.apply(this, args);
  };
  try {
    const second = injectMain.buildRendererBundle();
    assert.equal(second, first);
    assert.equal(reads, 0);

    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-vario-rnd-'));
    try {
      for (const f of injectMain.RENDERER_FILES) {
        fs.writeFileSync(path.join(customDir, f), `/* custom ${f} */`, 'utf8');
      }
      const customBundle = injectMain.buildRendererBundle({ rendererDir: customDir });
      assert.equal(reads, injectMain.RENDERER_FILES.length);
      assert.ok(customBundle.includes('/* custom mount.js */'));
    } finally {
      fs.rmSync(customDir, { recursive: true, force: true });
    }
  } finally {
    fs.readFileSync = origRead;
  }
});

test('inject-main: ensureInjected coalesces concurrent calls, skips when alive, and installAgVario avoids double injection', async () => {
  const { EventEmitter } = require('node:events');

  function makeFakeWin() {
    const wc = new EventEmitter();
    wc.isDestroyed = () => false;
    wc.getURL = () => 'https://127.0.0.1:43000/c/11111111-1111-1111-1111-111111111111';
    const scripts = [];
    let alive = false;
    let releaseCheck;
    let pauseFirstCheck = false;
    wc.executeJavaScript = async (code) => {
      scripts.push(code);
      if (code.includes('isAlive()')) {
        if (pauseFirstCheck) {
          pauseFirstCheck = false;
          await new Promise((r) => {
            releaseCheck = r;
          });
        }
        return alive;
      }
      alive = true;
      return true;
    };
    const win = new EventEmitter();
    win.isDestroyed = () => false;
    win.webContents = wc;
    return {
      win,
      wc,
      scripts,
      pauseNextAliveCheck: () => {
        pauseFirstCheck = true;
      },
      releaseAliveCheck: () => releaseCheck?.(),
      bundleExecCount: () => scripts.filter((s) => !s.includes('isAlive()')).length
    };
  }

  // 1. Concurrent non-forced ensureInjected calls coalesce via inFlightByWc
  const fake1 = makeFakeWin();
  fake1.pauseNextAliveCheck();
  const p1 = injectMain.ensureInjected(fake1.win, { force: false });
  const p2 = injectMain.ensureInjected(fake1.win, { force: false });
  await new Promise((r) => setTimeout(r, 5));
  fake1.releaseAliveCheck();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, true);
  assert.equal(r2, true);
  assert.equal(fake1.bundleExecCount(), 1);

  // 2. Subsequent non-forced call sees isAlive() === true and skips bundle execution
  const r3 = await injectMain.ensureInjected(fake1.win, { force: false });
  assert.equal(r3, true);
  assert.equal(fake1.bundleExecCount(), 1);

  // 3. installAgVario handles dom-ready followed by did-finish-load without double-injecting
  const fake2 = makeFakeWin();
  const fakeIpcMain = { handle() {} };
  injectMain.installAgVario(fake2.win, { ipcMain: fakeIpcMain, collector: {} });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fake2.bundleExecCount(), 1);

  fake2.wc.emit('dom-ready');
  fake2.wc.emit('did-finish-load');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fake2.bundleExecCount(), 1);
});

test('inject-main: broken backend modules and missing dependencies never authorize IPC', async (t) => {
  const hostModule = require.cache[require.resolve('../src/main/inject-main')];
  const frame = { url: 'https://127.0.0.1:44707/c/abc' };
  const session = {};
  const event = { senderFrame: frame, sender: { mainFrame: frame, session, getURL: () => frame.url } };
  const handlers = new Map();
  const spy = t.mock.fn();
  injectMain.registerIpcHandlers({
    ipcMain: { handle: (key, fn) => handlers.set(key, fn) },
    collector: { getSessionSnapshot: spy },
    defaultSession: session
  });
  for (const error of [new Error('broken'), Object.assign(new Error("Cannot find module 'dependency'"), {
    code: 'MODULE_NOT_FOUND'
  })]) {
    const mock = t.mock.method(hostModule, 'require', () => { throw error; });
    assert.equal((await handlers.get('ag-vario:get-session')(event)).ok, false);
    mock.mock.restore();
  }
  assert.equal(spy.mock.callCount(), 0);
});
