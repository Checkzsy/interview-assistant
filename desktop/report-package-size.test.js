const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, 'scripts', 'report-package-size.js');
const megabyte = 1024 * 1024;

function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ia-package-size-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeFile(root, relative, bytes) {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, Buffer.alloc(bytes));
}

function populatedFixture(context) {
  const root = fixture(context);
  writeFile(root, '_internal/av.libs/codec.dll', megabyte);
  writeFile(root, '_internal/av.libs/deep/other.dll', 2 * megabyte);
  writeFile(root, '_internal/assets/whisper-base/model.bin', 2 * megabyte);
  writeFile(root, '_internal/runtime.dll', megabyte / 2);
  writeFile(root, 'backend.exe', megabyte);
  writeFile(root, 'resources/app.asar', megabyte);
  return root;
}

test('summarize totals each file once and sorts both aggregation levels', (context) => {
  const root = populatedFixture(context);
  const { summarize } = require('./scripts/report-package-size');
  assert.deepEqual(summarize(root), {
    totalBytes: 7.5 * megabyte,
    topLevel: [
      { path: '_internal', bytes: 5.5 * megabyte },
      { path: 'backend.exe', bytes: megabyte },
      { path: 'resources', bytes: megabyte },
    ],
    twoLevel: [
      { path: '_internal/av.libs', bytes: 3 * megabyte },
      { path: '_internal/assets', bytes: 2 * megabyte },
    ],
  });
});

test('CLI prints one decimal MB and globally sorted aggregate rows', (context) => {
  const result = spawnSync(process.execPath, [script, populatedFixture(context)], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, [
    'total 7.5 MB',
    '5.5  _internal',
    '3.0  _internal/av.libs',
    '2.0  _internal/assets',
    '1.0  backend.exe',
    '1.0  resources',
    '',
  ].join('\n'));
});

test('empty directories report zero without aggregate rows', (context) => {
  const root = fixture(context);
  fs.mkdirSync(path.join(root, 'empty', 'nested'), { recursive: true });
  const { summarize } = require('./scripts/report-package-size');
  assert.deepEqual(summarize(root), { totalBytes: 0, topLevel: [], twoLevel: [] });
  const result = spawnSync(process.execPath, [script, root], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'total 0.0 MB\n');
});

test('CLI rejects a missing directory argument with exit 2', () => {
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /usage:.*<dir>.*--top/i);
});

test('CLI rejects a nonexistent directory with exit 2', (context) => {
  const missingDir = path.join(fixture(context), 'missing');
  const result = spawnSync(process.execPath, [script, missingDir], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /missing/);
});

test('--top limits breakdown rows while preserving the full total', (context) => {
  const result = spawnSync(process.execPath, [script, populatedFixture(context), '--top', '2'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'total 7.5 MB\n5.5  _internal\n3.0  _internal/av.libs\n');
});

test('CLI defaults to fifteen breakdown rows', (context) => {
  const root = fixture(context);
  for (let index = 0; index < 18; index += 1) {
    writeFile(root, `file-${index}.bin`, index + 1);
  }
  const result = spawnSync(process.execPath, [script, root], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines.length, 16);
  assert.equal(lines[1], '0.0  file-17.bin');
  assert.equal(lines[15], '0.0  file-3.bin');
});

test('--top zero prints only the total', (context) => {
  const result = spawnSync(process.execPath, [script, populatedFixture(context), '--top', '0'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'total 7.5 MB\n');
});

test('CLI rejects invalid top limits', (context) => {
  const root = fixture(context);
  for (const args of [['--top'], ['--top', '-1'], ['--top', '1.5'], ['--top', 'abc']]) {
    const result = spawnSync(process.execPath, [script, root, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /--top/);
  }
});
