'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { verifyBackendCapture } = require('./verify-backend-capture');

// The real gate runs against the frozen backend.exe on the Windows release
// job; here the exit-code contract is covered with stand-in Node scripts.
function fakeCapture(t, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ia-backend-capture-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'stand-in-capture.js');
  fs.writeFileSync(script, body);
  return { backendDir: dir, command: [process.execPath, script] };
}

test('passes the worker flag and accepts a captured image payload', async (t) => {
  const backend = fakeCapture(t, `
if (process.argv[2] !== '--screen-capture-worker') process.exit(9);
console.log(JSON.stringify({ data: 'x'.repeat(120), mime: 'image/jpeg' }));
`);
  const result = await verifyBackendCapture({ ...backend, timeoutMs: 15000 });
  assert.equal(result.mode, 'captured');
  assert.equal(result.bytes, 120);
  assert.equal(result.mime, 'image/jpeg');
});

test('accepts a headless runner that reports no monitor', async (t) => {
  const backend = fakeCapture(t, `
console.error('no monitor');
process.exit(3);
`);
  const result = await verifyBackendCapture({ ...backend, timeoutMs: 15000 });
  assert.equal(result.mode, 'headless');
});

test('fails when mss is missing from the packaged backend', async (t) => {
  const backend = fakeCapture(t, `
console.error('mss missing');
process.exit(2);
`);
  await assert.rejects(verifyBackendCapture({ ...backend }), /mss is not bundled/);
});

test('fails when the backend starts the server instead of the worker', async (t) => {
  const backend = fakeCapture(t, `
setInterval(() => {}, 1000);
`);
  await assert.rejects(verifyBackendCapture({ ...backend, timeoutMs: 500 }), /did not exit within 500ms/);
});

test('fails when the worker crashes', async (t) => {
  const backend = fakeCapture(t, `
console.error('ModuleNotFoundError: No module named services');
process.exit(1);
`);
  await assert.rejects(verifyBackendCapture({ ...backend }), /exit 1.*ModuleNotFoundError/s);
});

test('fails when the worker prints invalid JSON', async (t) => {
  const backend = fakeCapture(t, `
console.log('not json');
`);
  await assert.rejects(verifyBackendCapture({ ...backend }), /invalid JSON/);
});

test('fails when the packaged backend is missing', async () => {
  await assert.rejects(
    verifyBackendCapture({ backendDir: path.join(os.tmpdir(), 'ia-capture-does-not-exist') }),
    /packaged backend is missing/,
  );
});
