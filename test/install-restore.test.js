'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const asarLib = require('../scripts/asar-lib');
const { install } = require('../scripts/install');
const { restore } = require('../scripts/restore');

function buildSyntheticAsar(destPath, filesMap, { unpackedMap = new Map(), execSet = new Set() } = {}) {
  let offset = 0;
  const chunks = [];
  const root = { files: {} };

  const putNode = (rel, node) => {
    const parts = rel.split('/');
    let dir = root.files;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!dir[parts[i]]) dir[parts[i]] = { files: {} };
      dir = dir[parts[i]].files;
    }
    dir[parts[parts.length - 1]] = node;
  };

  for (const [rel, buf] of filesMap.entries()) {
    const node = {
      size: buf.length,
      offset: String(offset),
      integrity: asarLib.computeAsarIntegrity(buf)
    };
    if (execSet.has(rel)) node.executable = true;
    offset += buf.length;
    chunks.push(buf);
    putNode(rel, node);
  }

  for (const [rel, buf] of unpackedMap.entries()) {
    const node = {
      size: buf.length,
      unpacked: true,
      integrity: asarLib.computeAsarIntegrity(buf)
    };
    putNode(rel, node);
    const uPath = path.join(`${destPath}.unpacked`, rel);
    fs.mkdirSync(path.dirname(uPath), { recursive: true });
    fs.writeFileSync(uPath, buf);
  }

  const jsonBuf = Buffer.from(JSON.stringify(root), 'utf8');
  const padding = (4 - (jsonBuf.length % 4)) % 4;
  const aligned = jsonBuf.length + padding;
  const header = Buffer.alloc(16 + aligned);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(8 + aligned, 4);
  header.writeUInt32LE(4 + aligned, 8);
  header.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(header, 16);

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const fd = fs.openSync(destPath, 'w');
  fs.writeFileSync(fd, header);
  for (const c of chunks) fs.writeSync(fd, c);
  fs.closeSync(fd);
}

function makeOfficialFiles() {
  const utilsJs = [
    '"use strict";',
    'function createWindow(url, storageManager, options) {',
    '    const skipBootstrapMint = Boolean(options?.partition);',
    '    void loadHubWindowUrl(win, url, { skipBootstrapMint });',
    '    return win;',
    '}'
  ].join('\n');
  const preloadJs = [
    '"use strict";',
    'const electron_1 = require("electron");',
    'console.log("preload ready");'
  ].join('\n');
  return new Map([
    ['package.json', Buffer.from(JSON.stringify({ name: 'antigravity', version: '2.34.0', main: 'dist/main.js' }), 'utf8')],
    ['dist/utils.js', Buffer.from(utilsJs, 'utf8')],
    ['dist/preload.js', Buffer.from(preloadJs, 'utf8')],
    ['dist/main.js', Buffer.from('console.log("host main");', 'utf8')],
    ['bin/helper', Buffer.from('#!/bin/sh\necho ok\n', 'utf8')]
  ]);
}

test('install & restore: clean backup, unpacked/executable preservation, dirty cleanup, and lossless restore', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-vario-asar-'));
  try {
    const targetAsar = path.join(tmpRoot, 'app.asar');
    const cleanSource = path.join(tmpRoot, 'official-2.34.0.asar');
    const stateDir = path.join(tmpRoot, 'state');

    const officialFiles = makeOfficialFiles();
    const unpackedFiles = new Map([['node_modules/mcp/native.node', Buffer.from('binary-payload')]]);
    const execSet = new Set(['bin/helper']);

    buildSyntheticAsar(cleanSource, officialFiles, { unpackedMap: unpackedFiles, execSet });
    const origSha = asarLib.sha256File(cleanSource);
    const origHeaderSha = asarLib.readAsarHeader(cleanSource).headerSha256;

    // Simulate dirty target containing upstream meter-main.js
    const dirtyFiles = new Map(officialFiles);
    dirtyFiles.set('dist/meter-main.js', Buffer.from('// upstream', 'utf8'));
    dirtyFiles.set(
      'dist/utils.js',
      Buffer.from('require("./meter-main").installContextMeter(win);\n    void loadHubWindowUrl(win, url, { skipBootstrapMint });', 'utf8')
    );
    buildSyntheticAsar(targetAsar, dirtyFiles, { unpackedMap: unpackedFiles, execSet });

    // Fail-closed if no clean source given and target is dirty
    assert.throws(
      () => install({ targetAsar, stateDir: path.join(tmpRoot, 'fail-state') }),
      /No clean official Antigravity app\.asar source found/
    );

    // Install using verified cleanSource -> strips upstream traces and preserves flags
    const res1 = install({ targetAsar, stateDir, cleanSourcePath: cleanSource });
    assert.equal(res1.ok, true);
    assert.equal(res1.originalSha256, origSha);

    const installedEntries = new Map(asarLib.listAsarFiles(targetAsar).map((e) => [e.path, e]));
    assert.equal(installedEntries.has('dist/meter-main.js'), false);
    assert.equal(installedEntries.has('dist/ag-vario/main/inject-main.js'), true);
    assert.equal(installedEntries.has('dist/ag-vario/core/pb.js'), true);
    assert.equal(installedEntries.has('dist/ag-vario/renderer/mount.js'), true);
    assert.equal(installedEntries.get('node_modules/mcp/native.node').unpacked, true);
    assert.equal(installedEntries.get('bin/helper').executable, true);

    const patchedUtils = asarLib.extractAsarFile(targetAsar, 'dist/utils.js').toString('utf8');
    assert.ok(patchedUtils.includes('./ag-vario/main/inject-main'));
    assert.ok(patchedUtils.includes('void loadHubWindowUrl(win, url, { skipBootstrapMint });'));
    const patchedPreload = asarLib.extractAsarFile(targetAsar, 'dist/preload.js').toString('utf8');
    assert.ok(patchedPreload.includes('agVarioAPI'));

    // Re-install idempotency using own backup
    const res2 = install({ targetAsar, stateDir });
    assert.equal(res2.ok, true);
    assert.equal(res2.originalSha256, origSha);

    // Dry-run restore does not alter target
    const dryRes = restore({ targetAsar, stateDir, dryRun: true });
    assert.equal(dryRes.dryRun, true);
    assert.equal(asarLib.sha256File(targetAsar), res2.patchedSha256);

    // Real restore brings back exact original file & header SHA-256
    const rest1 = restore({ targetAsar, stateDir });
    assert.equal(rest1.ok, true);
    assert.equal(rest1.alreadyRestored, false);
    assert.equal(rest1.sha256, origSha);
    assert.equal(rest1.headerSha256, origHeaderSha);

    // Idempotent second restore
    const rest2 = restore({ targetAsar, stateDir });
    assert.equal(rest2.alreadyRestored, true);

    // Corrupted backup refuses restore
    fs.writeFileSync(res1.backupPath, Buffer.from('corrupted', 'utf8'));
    assert.throws(() => restore({ targetAsar, stateDir }), /Backup checksum mismatch/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('install & verify: streaming repack handles missing integrity fields and detects packed byte corruption', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-vario-asar-stream-'));
  try {
    const { verifyPackedAgainstSource, collectAgVarioPayload } = require('../scripts/install');
    const srcNoIntegrity = path.join(tmpRoot, 'no-integrity.asar');
    const dstRepacked = path.join(tmpRoot, 'repacked.asar');

    // Build ASAR without integrity fields on entries
    const filesMap = makeOfficialFiles();
    filesMap.set('empty.txt', Buffer.alloc(0));
    let offset = 0;
    const chunks = [];
    const root = { files: {} };
    for (const [rel, buf] of filesMap.entries()) {
      const parts = rel.split('/');
      let dir = root.files;
      for (let i = 0; i < parts.length - 1; i++) {
        if (!dir[parts[i]]) dir[parts[i]] = { files: {} };
        dir = dir[parts[i]].files;
      }
      dir[parts[parts.length - 1]] = { size: buf.length, offset: String(offset) };
      offset += buf.length;
      chunks.push(buf);
    }
    const jsonBuf = Buffer.from(JSON.stringify(root), 'utf8');
    const pad = (4 - (jsonBuf.length % 4)) % 4;
    const header = Buffer.alloc(16 + jsonBuf.length + pad);
    header.writeUInt32LE(4, 0);
    header.writeUInt32LE(8 + jsonBuf.length + pad, 4);
    header.writeUInt32LE(4 + jsonBuf.length + pad, 8);
    header.writeUInt32LE(jsonBuf.length, 12);
    jsonBuf.copy(header, 16);
    const fd = fs.openSync(srcNoIntegrity, 'w');
    fs.writeSync(fd, header);
    for (const c of chunks) if (c.length > 0) fs.writeSync(fd, c);
    fs.closeSync(fd);

    const { additions } = collectAgVarioPayload(path.resolve(__dirname, '..'), { hostVersion: '2.34.0' });
    const packRes = asarLib.repackAsarWithOverlay(srcNoIntegrity, dstRepacked, { additions });
    assert.equal(packRes.fileSha256, asarLib.sha256File(dstRepacked));

    const entries = new Map(asarLib.listAsarFiles(dstRepacked).map((e) => [e.path, e]));
    assert.ok(entries.get('dist/main.js').integrity?.hash);
    assert.equal(entries.get('empty.txt').integrity?.blocks?.length, 1);

    // Verification passes before corruption
    assert.equal(verifyPackedAgainstSource(srcNoIntegrity, dstRepacked, additions), filesMap.size);

    // Flip 1 byte in dist/main.js inside packed ASAR -> verifyPackedAgainstSource rejects
    const parsed = asarLib.readAsarHeader(dstRepacked);
    const mainNode = asarLib.getAsarNode(parsed.header, 'dist/main.js');
    const corruptFd = fs.openSync(dstRepacked, 'r+');
    const one = Buffer.alloc(1);
    const pos = parsed.baseOffset + Number(mainNode.offset);
    fs.readSync(corruptFd, one, 0, 1, pos);
    one[0] = one[0] ^ 0xff;
    fs.writeSync(corruptFd, one, 0, 1, pos);
    fs.closeSync(corruptFd);

    assert.throws(
      () => verifyPackedAgainstSource(srcNoIntegrity, dstRepacked, additions),
      /Unexpected content modification in dist\/main\.js/
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('restore: refuses cross-target restore, detects host upgrade, and allows --force override', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-vario-restore-guards-'));
  try {
    const targetAsar = path.join(tmpRoot, 'app.asar');
    const otherAsar = path.join(tmpRoot, 'other.asar');
    const stateDir = path.join(tmpRoot, 'state');

    const officialFiles = makeOfficialFiles();
    buildSyntheticAsar(targetAsar, officialFiles);
    buildSyntheticAsar(otherAsar, officialFiles);
    const origSha = asarLib.sha256File(targetAsar);

    const inst = install({ targetAsar, stateDir });
    assert.equal(inst.ok, true);

    // 1. Cross-target mismatch rejected
    assert.throws(
      () => restore({ targetAsar: otherAsar, stateDir }),
      /refusing cross-target restore/
    );

    // 2. Host upgrade (clean modified ASAR without ag-vario markers) rejected without --force
    const upgradedFiles = makeOfficialFiles();
    upgradedFiles.set('dist/main.js', Buffer.from('console.log("host upgraded");', 'utf8'));
    buildSyntheticAsar(targetAsar, upgradedFiles);
    assert.throws(
      () => restore({ targetAsar, stateDir }),
      /host may have updated/
    );

    // 3. --force overrides host-upgrade guard and restores original verified backup
    const forced = restore({ targetAsar, stateDir, force: true });
    assert.equal(forced.ok, true);
    assert.equal(forced.sha256, origSha);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('install & restore: patches dist/remote/sshBridge.js when present and restores losslessly', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-vario-ssh-asar-'));
  try {
    const targetAsar = path.join(tmpRoot, 'app.asar');
    const stateDir = path.join(tmpRoot, 'state');

    const officialFiles = makeOfficialFiles();
    officialFiles.set(
      'dist/remote/sshBridge.js',
      Buffer.from(
        [
          '"use strict";',
          'function registerSshBridgeIpc(backend) {',
          '    return backend;',
          '}',
          'exports.registerSshBridgeIpc = registerSshBridgeIpc;'
        ].join('\n'),
        'utf8'
      )
    );
    buildSyntheticAsar(targetAsar, officialFiles);
    const origSha = asarLib.sha256File(targetAsar);

    const { isCleanOfficialAsar } = require('../scripts/install');
    assert.equal(isCleanOfficialAsar(targetAsar).clean, true);

    const inst = install({ targetAsar, stateDir });
    assert.equal(inst.ok, true);
    assert.ok(inst.modifiedFiles.includes('dist/remote/sshBridge.js'));

    const patchedBridge = asarLib.extractAsarFile(targetAsar, 'dist/remote/sshBridge.js').toString('utf8');
    assert.ok(patchedBridge.includes('attachRemoteManager(backend)'));
    assert.equal(isCleanOfficialAsar(targetAsar).clean, false);

    const rest = restore({ targetAsar, stateDir });
    assert.equal(rest.ok, true);
    assert.equal(rest.sha256, origSha);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('install: validates every patch before writing the backup, reports a skipped SSH hook, and verifies replaced bytes', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-vario-ssh-order-'));
  try {
    const { verifyPackedAgainstSource, collectAgVarioPayload } = require('../scripts/install');

    // 1. Broken utils anchor → install throws and NO backup is written.
    const brokenTarget = path.join(tmpRoot, 'broken', 'app.asar');
    const brokenState = path.join(tmpRoot, 'broken-state');
    const brokenFiles = makeOfficialFiles();
    brokenFiles.set('dist/utils.js', Buffer.from('"use strict";\nfunction createWindow() {}\n', 'utf8'));
    buildSyntheticAsar(brokenTarget, brokenFiles);
    assert.throws(() => install({ targetAsar: brokenTarget, stateDir: brokenState }), /window load anchor/);
    assert.equal(fs.existsSync(path.join(brokenState, 'backups')), false);

    // 2. sshBridge present but anchor changed → HUD installs, SSH hook explicitly reported as skipped.
    const targetAsar = path.join(tmpRoot, 'app.asar');
    const stateDir = path.join(tmpRoot, 'state');
    const files = makeOfficialFiles();
    files.set('dist/remote/sshBridge.js', Buffer.from('"use strict";\nfunction registerBridgeV2(api) {}\n', 'utf8'));
    buildSyntheticAsar(targetAsar, files);
    const inst = install({ targetAsar, stateDir });
    assert.equal(inst.ok, true);
    assert.equal(inst.sshBridge.patched, false);
    assert.match(inst.sshBridge.reason, /found 0/);
    assert.ok(!inst.modifiedFiles.includes('dist/remote/sshBridge.js'));

    // 3. Replaced-file verification catches bytes that differ from the expected patch.
    const { additions } = collectAgVarioPayload(path.resolve(__dirname, '..'), { hostVersion: '2.34.0' });
    const packed = path.join(tmpRoot, 'packed.asar');
    const expected = new Map([['dist/utils.js', Buffer.from('expected', 'utf8')]]);
    asarLib.repackAsarWithOverlay(inst.backupPath, packed, {
      replacements: new Map([['dist/utils.js', Buffer.from('tampered', 'utf8')]]),
      additions
    });
    assert.throws(
      () => verifyPackedAgainstSource(inst.backupPath, packed, additions, expected),
      /Checksum mismatch on replaced file dist\/utils\.js/
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('install: same-version archives are isolated and a failed audit never creates a backup', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-vario-identity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, 'state');
  const first = path.join(root, 'A.asar');
  const second = path.join(root, 'B.asar');
  buildSyntheticAsar(first, makeOfficialFiles());
  const a = install({ targetAsar: first, stateDir });
  fs.copyFileSync(first, second);
  assert.throws(() => install({ targetAsar: second, stateDir }), /No clean official/);

  const other = makeOfficialFiles();
  other.set('dist/main.js', Buffer.from('console.log("another build")'));
  buildSyntheticAsar(second, other);
  const original = asarLib.sha256File(second);
  const repack = asarLib.repackAsarWithOverlay;
  const mock = t.mock.method(asarLib, 'repackAsarWithOverlay', (source, dest, opts) => {
    const replacements = new Map(opts.replacements);
    replacements.set('dist/utils.js', Buffer.from('corrupt'));
    return repack(source, dest, { ...opts, replacements });
  });
  assert.throws(() => install({ targetAsar: second, stateDir }), /Size mismatch on replaced file/);
  mock.mock.restore();
  assert.deepEqual(fs.readdirSync(path.dirname(a.backupPath)), [path.basename(a.backupPath)]);
  assert.equal(asarLib.sha256File(second), original);
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'installation.json'))).backupPath, a.backupPath);

  const b = install({ targetAsar: second, stateDir });
  assert.equal(b.originalSha256, original);
  assert.equal(path.basename(b.backupPath), `app-2.34.0-${original.slice(0, 12)}-original.asar`);
  assert.notEqual(b.backupPath, a.backupPath);
  assert.equal(asarLib.sha256File(a.backupPath), a.originalSha256);
  assert.equal(restore({ targetAsar: second, stateDir }).sha256, original);
});
