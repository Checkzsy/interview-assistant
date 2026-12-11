'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

// The packaged backend must be able to import soundcard (Windows loopback =
// system audio). PyInstaller once shipped _cffi_backend without the cffi /
// pycparser modules, so soundcard raised ImportError at runtime and the device
// list silently degraded to microphones only. This gate exercises the real
// frozen binary's `--audio-probe` dispatch.
const PROBE_FLAG = '--audio-probe';
const OK_MARKER = 'IA_AUDIO_PROBE_OK';
const FAIL_MARKER = 'IA_AUDIO_PROBE_FAIL';
const DEFAULT_TIMEOUT_MS = 60000;

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms, 'timeout');
    timer.unref();
  });
}

function runProbe(exe, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    const exited = new Promise((done) => child.on('exit', (code, signal) => done({ code, signal })));
    Promise.race([exited, delay(timeoutMs).then(() => 'timeout')]).then((result) => {
      if (result === 'timeout') {
        child.kill();
        reject(new Error(`audio probe did not exit within ${timeoutMs}ms`));
        return;
      }
      resolve({ ...result, stdout, stderr });
    });
  });
}

async function verifyBackendAudio({ backendDir, command, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const exe = command ? command[0] : path.join(backendDir, 'backend.exe');
  const baseArgs = command ? command.slice(1) : [];
  if (!command && !fs.existsSync(exe)) throw new Error(`packaged backend is missing: ${exe}`);

  const { code, stderr, stdout } = await runProbe(exe, [...baseArgs, PROBE_FLAG], timeoutMs);
  const okLine = stdout.split(/\r?\n/).find((line) => line.startsWith(OK_MARKER));
  if (code === 0 && okLine) {
    const speakers = /speakers=(\S+)/.exec(okLine);
    return { mode: 'ok', speakers: speakers ? speakers[1] : null, stdout: stdout.trim() };
  }
  const failLine = stdout.split(/\r?\n/).find((line) => line.startsWith(FAIL_MARKER));
  const detail = failLine || stderr.trim() || stdout.trim() || `exit code ${code}`;
  throw new Error(`audio probe failed: ${detail}`);
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const option = (name, fallback) => {
    const index = argv.indexOf(name);
    return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
  };
  const backendDir = option('--backend', path.join(__dirname, 'build', 'backend'));
  const timeoutMs = Number(option('--timeout', DEFAULT_TIMEOUT_MS));
  verifyBackendAudio({ backendDir, timeoutMs })
    .then((result) => {
      console.log(`Packaged audio probe OK: ${result.speakers ? `speakers=${result.speakers}` : 'soundcard importable'}`);
    })
    .catch((err) => {
      console.error(`Packaged audio probe FAILED: ${err.message}`);
      process.exitCode = 1;
    });
}

module.exports = { verifyBackendAudio };
