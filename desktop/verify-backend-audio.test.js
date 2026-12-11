'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { verifyBackendAudio } = require('./verify-backend-audio');

// The real gate runs against the frozen backend.exe on the Windows release
// job; here the marker contract is covered with stand-in Node scripts.
function fakeBackend(t, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ia-backend-audio-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'stand-in-audio.js');
  fs.writeFileSync(script, body);
  return { backendDir: dir, command: [process.execPath, script] };
}

test('passes the probe flag and accepts an importable soundcard', async (t) => {
  const backend = fakeBackend(t, `
if (process.argv[2] !== '--audio-probe') process.exit(9);
console.log('IA_AUDIO_PROBE_OK speakers=9');
`);
  const result = await verifyBackendAudio({ ...backend, timeoutMs: 15000 });
  assert.equal(result.mode, 'ok');
  assert.equal(result.speakers, '9');
});

test('accepts a runner without speakers as long as soundcard imports', async (t) => {
  const backend = fakeBackend(t, `
console.log('IA_AUDIO_PROBE_OK speakers=error:SoundcardRuntimeError');
`);
  const result = await verifyBackendAudio({ ...backend, timeoutMs: 15000 });
  assert.equal(result.speakers, 'error:SoundcardRuntimeError');
});

test('fails the gate when the probe reports a missing dependency', async (t) => {
  const backend = fakeBackend(t, `
console.log('IA_AUDIO_PROBE_FAIL ModuleNotFoundError: No module named \\'cffi\\'');
process.exit(1);
`);
  await assert.rejects(
    () => verifyBackendAudio({ ...backend, timeoutMs: 15000 }),
    /ModuleNotFoundError: No module named 'cffi'/
  );
});

test('fails the gate when the probe never returns', async (t) => {
  const backend = fakeBackend(t, 'setInterval(() => {}, 1000);\n');
  await assert.rejects(
    () => verifyBackendAudio({ ...backend, timeoutMs: 1500 }),
    /did not exit within/
  );
});
