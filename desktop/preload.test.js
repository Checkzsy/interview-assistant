const test = require('node:test');
const assert = require('node:assert/strict');

const invoked = [];
const fakeIpcRenderer = {
  invoke(channel, ...args) {
    invoked.push(channel);
    return Promise.resolve();
  },
  send() {},
  sendSync() { return undefined; },
  on() {},
  removeListener() {},
};

const fakeContextBridge = {
  exposed: null,
  exposeInMainWorld(name, api) {
    fakeContextBridge.exposed = { name, api };
  },
};

require.cache[require.resolve('electron')] = {
  id: 'electron',
  filename: 'electron',
  loaded: true,
  exports: {
    contextBridge: fakeContextBridge,
    ipcRenderer: fakeIpcRenderer,
  },
};

delete require.cache[require.resolve('./preload')];
require('./preload');

const api = fakeContextBridge.exposed.api;

test('preload exposes minimizeWindow that invokes minimize-window channel', async () => {
  invoked.length = 0;
  await api.minimizeWindow();
  assert.strictEqual(invoked[0], 'minimize-window');
});

test('preload exposes LAN access preference channels', async () => {
  invoked.length = 0;
  await api.getLanAccess();
  assert.strictEqual(invoked[0], 'get-lan-access');

  invoked.length = 0;
  await api.setLanAccess(0);
  assert.deepStrictEqual(invoked, ['set-lan-access']);
  assert.strictEqual(invoked.length, 1);
});

test('preload coerces setLanAccess values to booleans', async () => {
  const calls = [];
  const original = fakeIpcRenderer.invoke;
  fakeIpcRenderer.invoke = (channel, ...args) => {
    calls.push([channel, ...args]);
    return Promise.resolve();
  };
  try {
    await api.setLanAccess('yes');
    await api.setLanAccess(undefined);
  } finally {
    fakeIpcRenderer.invoke = original;
  }
  assert.deepStrictEqual(calls, [
    ['set-lan-access', true],
    ['set-lan-access', false],
  ]);
});

test('preload exposes quitApp that invokes quit-app channel', async () => {
  invoked.length = 0;
  await api.quitApp();
  assert.equal(invoked[0], 'quit-app');
});

test('preload exposes all required window control methods', () => {
  assert.equal(typeof api.hideWindow, 'function');
  assert.equal(typeof api.minimizeWindow, 'function');
  assert.equal(typeof api.quitApp, 'function');
  assert.equal(typeof api.showWindow, 'function');
});

test('preload exposes desktop toast and config update listeners', () => {
  assert.equal(typeof api.onDesktopToast, 'function');
  assert.equal(typeof api.onConfigUpdated, 'function');
});

test('preload forwards overlay scroll commands and removes the listener on cleanup', () => {
  const events = [];
  const originalOn = fakeIpcRenderer.on;
  const originalRemoveListener = fakeIpcRenderer.removeListener;
  fakeIpcRenderer.on = (channel, handler) => events.push({ type: 'on', channel, handler });
  fakeIpcRenderer.removeListener = (channel, handler) => events.push({ type: 'remove', channel, handler });
  try {
    assert.equal(typeof api.onOverlayScrollCommand, 'function');
    const received = [];
    const unsubscribe = api.onOverlayScrollCommand((payload) => received.push(payload));

    assert.equal(events[0].type, 'on');
    assert.equal(events[0].channel, 'overlay-scroll-command');
    events[0].handler({}, { target: 'answer', direction: 'down' });
    assert.deepEqual(received, [{ target: 'answer', direction: 'down' }]);

    unsubscribe();
    assert.equal(events[1].type, 'remove');
    assert.equal(events[1].channel, 'overlay-scroll-command');
    assert.equal(events[1].handler, events[0].handler);
  } finally {
    fakeIpcRenderer.on = originalOn;
    fakeIpcRenderer.removeListener = originalRemoveListener;
  }
});

test('preload toggles clipboard watch and forwards clipboard text with cleanup', () => {
  const events = [];
  const originalOn = fakeIpcRenderer.on;
  const originalRemoveListener = fakeIpcRenderer.removeListener;
  fakeIpcRenderer.on = (channel, handler) => events.push({ type: 'on', channel, handler });
  fakeIpcRenderer.removeListener = (channel, handler) => events.push({ type: 'remove', channel, handler });
  try {
    assert.equal(typeof api.setClipboardWatch, 'function');
    invoked.length = 0;
    api.setClipboardWatch(true);
    assert.equal(invoked[0], 'set-clipboard-watch');

    const received = [];
    const unsubscribe = api.onClipboardText((payload) => received.push(payload));
    assert.equal(events[0].type, 'on');
    assert.equal(events[0].channel, 'clipboard:text');
    events[0].handler({}, { text: 'copied question', hash: 'abc' });
    assert.deepEqual(received, [{ text: 'copied question', hash: 'abc' }]);

    unsubscribe();
    assert.equal(events[1].type, 'remove');
    assert.equal(events[1].channel, 'clipboard:text');
    assert.equal(events[1].handler, events[0].handler);
  } finally {
    fakeIpcRenderer.on = originalOn;
    fakeIpcRenderer.removeListener = originalRemoveListener;
  }
});

test('preload exposes explicit content protection setter and capture capability probe', async () => {
  assert.equal(typeof api.setContentProtection, 'function');
  assert.equal(typeof api.getCaptureCapability, 'function');

  invoked.length = 0;
  await api.setContentProtection(false);
  assert.equal(invoked[0], 'set-content-protection');

  invoked.length = 0;
  await api.getCaptureCapability();
  assert.equal(invoked[0], 'get-capture-capability');
});

test('preload installUpdate forwards the silent toggle to the main process', async () => {
  invoked.length = 0;
  const seen = [];
  const original = fakeIpcRenderer.invoke;
  fakeIpcRenderer.invoke = (channel, ...args) => {
    seen.push({ channel, args });
    return Promise.resolve({ ok: true });
  };
  try {
    await api.installUpdate({ silent: false });
    assert.strictEqual(seen[0].channel, 'updater:install');
    assert.deepStrictEqual(seen[0].args, [{ silent: false }]);
  } finally {
    fakeIpcRenderer.invoke = original;
  }
});
