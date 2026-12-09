'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cleanupUpdateArtifacts, resolveSdkCacheDir } = require('./update-cleanup');

const tempDirs = new Set();

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ia-cleanup-'));
  tempDirs.add(dir);
  return dir;
}

test.afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

function writeFile(dir, name, contents = 'artifact') {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return file;
}

test('removes old and current installer packages with blockmaps, keeps newer and unparseable candidates', async () => {
  const downloadsDir = makeTempDir();
  const older = writeFile(downloadsDir, 'Peanuts.DS.Setup.1.4.12.exe', 'old');
  const olderMap = writeFile(downloadsDir, 'Peanuts.DS.Setup.1.4.12.exe.blockmap');
  const current = writeFile(downloadsDir, 'Peanuts.DS.Setup.1.4.13.exe', 'current');
  const currentMap = writeFile(downloadsDir, 'Peanuts.DS.Setup.1.4.13.exe.blockmap');
  const newer = writeFile(downloadsDir, 'Peanuts.DS.Setup.1.5.0.exe', 'new');
  const malformed = writeFile(downloadsDir, 'Peanuts.DS.Setup.latest.exe');

  const result = await cleanupUpdateArtifacts({ downloadsDir, currentVersion: '1.4.13' });

  assert.deepStrictEqual(result.removed.map((item) => item.path).sort(), [older, olderMap, current, currentMap].sort());
  assert.strictEqual(result.removed.find((item) => item.path === older).bytes, 3);
  assert.ok(result.kept.includes(newer));
  assert.ok(result.kept.includes(malformed));
  assert.ok(fs.existsSync(newer));
  assert.ok(fs.existsSync(malformed));
});

test('keeps notified-version.json untouched', async () => {
  const downloadsDir = makeTempDir();
  const notice = writeFile(downloadsDir, 'notified-version.json', '{"version":"1.4.0"}');

  const result = await cleanupUpdateArtifacts({ downloadsDir, currentVersion: '9.0.0' });

  assert.deepStrictEqual(result.removed, []);
  assert.ok(fs.existsSync(notice));
  assert.ok(!result.kept.includes(notice));
});

test('cleans consumed pending package metadata and current.blockmap', async () => {
  const sdkCacheDir = makeTempDir();
  const pendingDir = path.join(sdkCacheDir, 'pending');
  const consumed = writeFile(pendingDir, 'Peanuts.DS.Setup.1.4.13.exe');
  const consumedInfo = writeFile(pendingDir, 'update-info.json', '{"fileName":"Peanuts.DS.Setup.1.4.13.exe"}');
  const currentMap = writeFile(pendingDir, 'current.blockmap');

  const result = await cleanupUpdateArtifacts({ sdkCacheDir, currentVersion: '1.4.13' });

  assert.deepStrictEqual(result.removed.map((item) => item.path).sort(), [consumed, consumedInfo, currentMap].sort());
});

test('keeps current.blockmap while a newer pending installer is retained', async () => {
  const sdkCacheDir = makeTempDir();
  const pendingDir = path.join(sdkCacheDir, 'pending');
  const pendingPackage = writeFile(pendingDir, 'Peanuts.DS.Setup.1.5.0.exe');
  const pendingInfo = writeFile(pendingDir, 'update-info.json', '{"fileName":"Peanuts.DS.Setup.1.5.0.exe"}');
  const currentMap = writeFile(pendingDir, 'current.blockmap');

  const result = await cleanupUpdateArtifacts({ sdkCacheDir, currentVersion: '1.4.13' });

  assert.deepStrictEqual(result.removed, []);
  assert.ok(fs.existsSync(pendingPackage));
  assert.ok(fs.existsSync(pendingInfo));
  assert.ok(fs.existsSync(currentMap));
  assert.ok(result.kept.includes(pendingPackage));
});

test('keeps newer pending packages and their update-info.json', async () => {
  const sdkCacheDir = makeTempDir();
  const pendingDir = path.join(sdkCacheDir, 'pending');
  const future = writeFile(pendingDir, 'Peanuts.DS.Setup.1.5.0.exe');
  const futureInfo = writeFile(pendingDir, 'update-info.json', '{"fileName":"Peanuts.DS.Setup.1.5.0.exe"}');

  const result = await cleanupUpdateArtifacts({ sdkCacheDir, currentVersion: '1.4.13' });

  assert.ok(result.kept.includes(future));
  assert.ok(result.kept.includes(futureInfo));
  assert.ok(fs.existsSync(future));
  assert.ok(fs.existsSync(futureInfo));
});

test('removes stale temporary files and retains recent temporary files', async () => {
  const downloadsDir = makeTempDir();
  const sdkCacheDir = makeTempDir();
  const stale = writeFile(downloadsDir, 'temp-download.tmp');
  const recent = writeFile(downloadsDir, 'transfer.partial');
  const staleCacheTemp = writeFile(sdkCacheDir, 'temp-sdk-package.exe');
  const stalePendingTemp = writeFile(path.join(sdkCacheDir, 'pending'), 'chunk.download');
  const now = Date.now();
  fs.utimesSync(stale, new Date(now - 60000), new Date(now - 60000));
  fs.utimesSync(recent, new Date(now - 1000), new Date(now - 1000));
  fs.utimesSync(staleCacheTemp, new Date(now - 60000), new Date(now - 60000));
  fs.utimesSync(stalePendingTemp, new Date(now - 60000), new Date(now - 60000));

  const result = await cleanupUpdateArtifacts({ downloadsDir, sdkCacheDir, currentVersion: '1.0.0', now, staleTempMs: 30000 });

  assert.ok(result.removed.some((item) => item.path === stale));
  assert.ok(result.removed.some((item) => item.path === staleCacheTemp));
  assert.ok(result.removed.some((item) => item.path === stalePendingTemp));
  assert.ok(result.kept.includes(recent));
  assert.ok(!fs.existsSync(stale));
  assert.ok(!fs.existsSync(staleCacheTemp));
  assert.ok(!fs.existsSync(stalePendingTemp));
  assert.ok(fs.existsSync(recent));
});

test('missing directories produce an empty result without throwing', async () => {
  const root = makeTempDir();
  const result = await cleanupUpdateArtifacts({
    downloadsDir: path.join(root, 'missing-downloads'),
    sdkCacheDir: path.join(root, 'missing-cache'),
    currentVersion: '1.0.0',
  });

  assert.deepStrictEqual(result, { removed: [], kept: [], errors: [] });
});

test('records a file deletion error and continues with other files', async () => {
  const downloadsDir = makeTempDir();
  const blocked = writeFile(downloadsDir, 'Setup.1.0.0.exe');
  const removable = writeFile(downloadsDir, 'Setup.1.0.1.exe');
  const fsImpl = {
    readdir: (...args) => fs.promises.readdir(...args),
    stat: (...args) => fs.promises.stat(...args),
    unlink: async (file) => {
      if (file === blocked) {
        const error = new Error('access denied');
        error.code = 'EACCES';
        throw error;
      }
      return fs.promises.unlink(file);
    },
  };

  const result = await cleanupUpdateArtifacts({ downloadsDir, currentVersion: '1.0.1', fsImpl });

  assert.ok(result.errors.some((error) => error.includes(blocked)));
  assert.ok(fs.existsSync(blocked));
  assert.ok(result.removed.some((item) => item.path === removable));
  assert.ok(!fs.existsSync(removable));
});

test('resolves SDK cache name from yml and falls back when absent or unreadable', () => {
  const resourcesPath = makeTempDir();
  fs.writeFileSync(path.join(resourcesPath, 'app-update.yml'), 'provider: github\nupdaterCacheDirName: "custom-cache" # generated\n');
  assert.strictEqual(resolveSdkCacheDir({ resourcesPath, appName: 'Peanuts DS', localAppData: 'C:/Users/test/AppData/Local' }), path.join('C:/Users/test/AppData/Local', 'custom-cache'));

  fs.writeFileSync(path.join(resourcesPath, 'app-update.yml'), 'provider: github\n');
  assert.strictEqual(resolveSdkCacheDir({ resourcesPath, appName: 'Peanuts DS', localAppData: 'local' }), path.join('local', 'Peanuts DS-updater'));
  assert.strictEqual(resolveSdkCacheDir({ resourcesPath: path.join(resourcesPath, 'missing'), appName: 'Peanuts DS', localAppData: 'local' }), path.join('local', 'Peanuts DS-updater'));
  assert.strictEqual(resolveSdkCacheDir({ resourcesPath, appName: 'Peanuts DS', localAppData: '' }), null);
  assert.strictEqual(resolveSdkCacheDir({ resourcesPath, appName: '', localAppData: 'local' }), null);
});

test('resolveSdkCacheDir reads configuration through injected fsImpl', () => {
  const fsImpl = { readFileSync: () => 'updaterCacheDirName: injected\n' };
  assert.strictEqual(resolveSdkCacheDir({ resourcesPath: 'resources', appName: 'App', localAppData: 'local', fsImpl }), path.join('local', 'injected'));
});

test('unreadable directories never make cleanup throw', async () => {
  const error = new Error('denied');
  error.code = 'EACCES';
  const fsImpl = {
    readdir: async () => { throw error; },
    stat: (...args) => fs.promises.stat(...args),
    unlink: (...args) => fs.promises.unlink(...args),
  };

  const result = await cleanupUpdateArtifacts({ downloadsDir: 'unreadable-random-dir', currentVersion: '1.0.0', fsImpl });

  assert.deepStrictEqual(result.removed, []);
  assert.ok(Array.isArray(result.errors));
});
