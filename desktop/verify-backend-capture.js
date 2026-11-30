'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

// The packaged backend has no standalone python.exe and ships no .py worker
// script, so a screenshot must re-launch backend.exe itself in worker mode.
// If the flag is not dispatched, the child starts the server instead and never
// exits -> the gate fails on the timeout.
const WORKER_FLAG = '--screen-capture-worker';
const DEFAULT_TIMEOUT_MS = 20000;

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms, 'timeout');
    timer.unref();
  });
}

function runWorker(exe, args, timeoutMs) {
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
        reject(new Error(`capture worker did not exit within ${timeoutMs}ms`));
        return;
      }
      resolve({ ...result, stdout, stderr });
    });
  });
}

async function verifyBackendCapture({ backendDir, command, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const exe = command ? command[0] : path.join(backendDir, 'backend.exe');
  const baseArgs = command ? command.slice(1) : [];
  if (!command && !fs.existsSync(exe)) throw new Error(`packaged backend is missing: ${exe}`);

  const { code, stderr, stdout } = await runWorker(exe, [...baseArgs, WORKER_FLAG, 'full', '0'], timeoutMs);

  if (code === 3 && /no monitor/i.test(stderr)) {
    // Headless CI runner: dispatch is proven, the actual grab is not.
    return { mode: 'headless' };
  }
  if (code === 2) throw new Error('mss is not bundled into the packaged backend (exit 2)');
  if (code !== 0) {
    throw new Error(`capture worker failed (exit ${code}): ${(stderr || stdout).trim() || 'no output'}`);
  }

  let payload;
  try {
    payload = JSON.parse(stdout);
  } catch {
    throw new Error(`capture worker printed invalid JSON: ${stdout.slice(0, 200)}`);
  }
  const data = String(payload?.data || '');
  if (!data) throw new Error('capture worker returned an empty image payload');
  return { mode: 'captured', bytes: data.length, mime: payload?.mime || '' };
}

module.exports = { verifyBackendCapture, WORKER_FLAG };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const option = (name, fallback) => {
    const index = argv.indexOf(name);
    return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
  };
  const backendDir = option('--backend', 'build/backend');
  const timeoutMs = Number(option('--timeout', DEFAULT_TIMEOUT_MS));
  verifyBackendCapture({ backendDir, timeoutMs })
    .then((result) => {
      if (result.mode === 'headless') {
        console.log('Packaged capture worker OK: no monitor on this runner; worker mode dispatched without starting the server');
      } else {
        console.log(`Packaged capture worker OK: ${result.bytes} base64 characters (${result.mime})`);
      }
    })
    .catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
}
