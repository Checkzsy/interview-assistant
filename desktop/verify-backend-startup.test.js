'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { verifyBackendStartup } = require('./verify-backend-startup');

// The real gate runs on the Windows release job against the frozen backend.exe.
// Here the marker/EOF contract is checked with stand-in Node scripts so the
// logic is covered on every platform.
function fakeBackend(t, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ia-backend-startup-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'stand-in-backend.js');
  fs.writeFileSync(script, body);
  return { backendDir: dir, command: [process.execPath, script] };
}

test('reports success when the backend announces readiness and exits on stdin EOF', async (t) => {
  const backend = fakeBackend(t, `
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
setTimeout(() => console.log('IA_BACKEND_READY ' + process.env.IA_BACKEND_LAUNCH_ID), 100);
`);
  const result = await verifyBackendStartup({ ...backend, expectLan: false, timeoutMs: 15000, graceMs: 15000 });
  assert.equal(result.launchId, `startup-gate-${process.pid}`);
});

test('fails when the backend never announces readiness', async (t) => {
  const backend = fakeBackend(t, `
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
setTimeout(() => {}, 60000);
`);
  await assert.rejects(
    verifyBackendStartup({ ...backend, expectLan: false, timeoutMs: 1500, graceMs: 5000 }),
    /never announced readiness within 1500ms/,
  );
});

test('fails when readiness is announced with a stale launch id', async (t) => {
  const backend = fakeBackend(t, `
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
setTimeout(() => console.log('IA_BACKEND_READY some-other-launch'), 50);
`);
  await assert.rejects(
    verifyBackendStartup({ ...backend, expectLan: false, timeoutMs: 1500, graceMs: 5000 }),
    /never announced readiness within 1500ms/,
  );
});

test('fails when the backend ignores stdin EOF instead of shutting down', async (t) => {
  const backend = fakeBackend(t, `
process.stdin.resume();
process.stdin.on('end', () => {});
setTimeout(() => console.log('IA_BACKEND_READY ' + process.env.IA_BACKEND_LAUNCH_ID), 50);
setInterval(() => {}, 1000);
`);
  await assert.rejects(
    verifyBackendStartup({ ...backend, expectLan: false, timeoutMs: 15000, graceMs: 1500 }),
    /did not exit within 1500ms of stdin EOF/,
  );
});

// Electron only forwards the child's stdout to the readiness check, so a marker
// that the desktop shell would never see must not pass the gate.
test('ignores a readiness marker written only to stderr', async (t) => {
  const backend = fakeBackend(t, `
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
setTimeout(() => console.error('IA_BACKEND_READY ' + process.env.IA_BACKEND_LAUNCH_ID), 50);
`);
  await assert.rejects(
    verifyBackendStartup({ ...backend, expectLan: false, timeoutMs: 1500, graceMs: 5000 }),
    /never announced readiness within 1500ms/,
  );
});

// A backend that announces readiness and then dies is broken; a zero exit after
// that must not be credited to the stdin EOF path.
test('fails when the backend exits right after announcing readiness', async (t) => {
  const backend = fakeBackend(t, `
process.stdin.resume();
console.log('IA_BACKEND_READY ' + process.env.IA_BACKEND_LAUNCH_ID);
process.exit(0);
`);
  await assert.rejects(
    verifyBackendStartup({ ...backend, expectLan: false, timeoutMs: 15000, settleMs: 1000, graceMs: 5000 }),
    /exited right after announcing readiness/,
  );
});

// A non-loopback address assigned to this machine, i.e. one a phone on the same
// network could dial. VPN/TUN ranges are skipped so the fixture models a real
// LAN adapter rather than a Clash/Tailscale interface.
function lanIpv4(interfaces = os.networkInterfaces()) {
  for (const list of Object.values(interfaces)) {
    for (const entry of list || []) {
      if (entry.family !== 'IPv4' && entry.family !== 4) continue;
      if (entry.internal) continue;
      if (/^(198\.1[89]\.|100\.|169\.254\.)/.test(entry.address)) continue;
      return entry.address;
    }
  }
  return '';
}

test('lanIpv4 skips APIPA and tunnel addresses in favor of a LAN address', () => {
  const interfaces = {
    'VMware Network Adapter VMnet1': [
      { family: 'IPv4', internal: false, address: '169.254.231.199' },
    ],
    'Clash Tunnel': [
      { family: 'IPv4', internal: false, address: '198.18.0.1' },
      { family: 'IPv4', internal: false, address: '100.64.0.1' },
    ],
    'Loopback Pseudo-Interface': [
      { family: 'IPv4', internal: true, address: '127.0.0.1' },
    ],
    WLAN: [
      { family: 'IPv4', internal: false, address: '192.168.31.98' },
    ],
  };

  assert.equal(lanIpv4(interfaces), '192.168.31.98');
});

function lanBackend(t, { listenHost, reportedIp, alwaysOpen = false }) {
  const backend = fakeBackend(t, `
const http = require('node:http');
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
const server = http.createServer((req, res) => {
  if (!${alwaysOpen} && req.socket.localAddress !== '127.0.0.1') {
    res.writeHead(401);
    res.end('{}');
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ip: ${JSON.stringify(reportedIp)}, auth_required: true }));
});
server.listen(Number(process.env.PORT), '${listenHost}', () => {
  console.log('IA_BACKEND_READY ' + process.env.IA_BACKEND_LAUNCH_ID);
});
`);
  return backend;
}

test('accepts a wildcard bind with a LAN address and token enforcement', async (t) => {
  const ip = lanIpv4();
  if (!ip) { t.skip('no non-loopback IPv4 address on this machine'); return; }
  const backend = lanBackend(t, { listenHost: '0.0.0.0', reportedIp: ip });
  const result = await verifyBackendStartup({ ...backend, timeoutMs: 15000, graceMs: 15000 });
  assert.equal(result.launchId, `startup-gate-${process.pid}`);
});

test('rejects a backend that only listens on loopback', async (t) => {
  const ip = lanIpv4();
  if (!ip) { t.skip('no non-loopback IPv4 address on this machine'); return; }
  const backend = lanBackend(t, { listenHost: '127.0.0.1', reportedIp: ip });
  await assert.rejects(
    verifyBackendStartup({ ...backend, timeoutMs: 15000, graceMs: 5000 }),
    /not reachable on .*; it must bind the LAN interface/,
  );
});

test('rejects a backend that serves token-less LAN requests', async (t) => {
  const ip = lanIpv4();
  if (!ip) { t.skip('no non-loopback IPv4 address on this machine'); return; }
  const backend = lanBackend(t, { listenHost: '0.0.0.0', reportedIp: ip, alwaysOpen: true });
  await assert.rejects(
    verifyBackendStartup({ ...backend, timeoutMs: 15000, graceMs: 5000 }),
    /must reject token-less LAN requests/,
  );
});

test('rejects a network-info address no phone can reach', async (t) => {
  const backend = lanBackend(t, { listenHost: '0.0.0.0', reportedIp: '198.18.0.1' });
  await assert.rejects(
    verifyBackendStartup({ ...backend, timeoutMs: 15000, graceMs: 5000 }),
    /no phone-reachable LAN address: 198\.18\.0\.1/,
  );
});
