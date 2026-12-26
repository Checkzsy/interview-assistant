'use strict';

// 生命周期接线回归（纯文本读取，不 require electron）：
//  - 端口全占用时安全退出，不返回假端口也不杀占用者
//  - 后端只认本次 spawn 的自有 child 与 launchId 标记
//  - 正常/更新退出先关 stdin 等真实退出，不再 POST /api/stop
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const {
  createStartupReveal,
  createOverlayPrewarmRelease,
  OVERLAY_PREWARM_IDLE_MS,
  STARTUP_REVEAL_TIMEOUT_MS,
  WINDOWS_REVEAL_DELAY_MS,
  MAIN_WINDOW_UNAVAILABLE_REASON,
} = require('./startupWindow');

const MAIN_SOURCE = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const BOOTSTRAP_SOURCE = fs.readFileSync(path.join(__dirname, 'bootstrap.js'), 'utf8');

// 注释里提到旧实现不算保留：只对代码文本做断言。
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function extractBracedBody(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start !== -1, `未找到 ${marker}`);
  const open = source.indexOf('{', start);
  assert.ok(open !== -1, `${marker} 缺少函数体`);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error(`${marker} 函数体括号不匹配`);
}

// Wiring guards below stay source-based: Electron's main module is not loadable in
// node:test without changing production seams. Keep each guard focused on ordering,
// ownership, and call-site wiring; helper state behavior is exercised below.

test('all occupied candidate ports fails startup instead of guessing a free port', () => {
  const body = extractBracedBody(MAIN_SOURCE, 'app.whenReady().then(async () => {');
  const portIndex = body.indexOf('PORT = await resolveServerPort(');
  const nullCheck = body.indexOf('PORT === null');
  const startIndex = body.indexOf('startPythonBackend()');
  const lanPrefIndex = body.indexOf('lanAccessEnabled = loadLanAccessEnabled(');

  assert.ok(portIndex !== -1, '启动路径必须解析端口');
  assert.ok(nullCheck !== -1 && nullCheck > portIndex, '端口解析后必须显式处理 null');
  assert.ok(startIndex > nullCheck, 'null 端口不得继续启动后端');
  assert.ok(lanPrefIndex !== -1 && lanPrefIndex < portIndex, '局域网开关必须在端口探测前读取');
  assert.match(body.slice(nullCheck, startIndex), /failStartup|return;/, 'null 端口应走失败退出');
  assert.match(
    body,
    /probeHost: RUNTIME_PATHS\.isPackaged && lanAccessEnabled \? '0\.0\.0\.0' : '127\.0\.0\.1'/,
    '端口探测必须与后端实际监听地址一致（局域网模式 0.0.0.0，仅本机 127.0.0.1）',
  );
});

test('readiness accepts only the captured child stdout marker, not /api/options', () => {
  const body = extractBracedBody(MAIN_SOURCE, 'function startPythonBackend() {');

  assert.match(body, /backend\.attach\(child, \{ launchId \}\)/, '必须捕获并绑定本次 child');
  assert.match(body, /onLine: \(line\) => \{ backend\.acceptMarker\(child, line\); \}/, '就绪只读自有 child 的 stdout');
  assert.match(body, /waitForReady\(\)/, '启动等待应使用标记就绪');
  const codeOnly = stripComments(body);
  assert.ok(!/waitForServer|api\/options/.test(codeOnly), '不能再以端口应答代替自有 child 就绪');
  assert.match(body, /buildSpawnOptions\(/, 'spawn 选项必须来自生命周期模块（stdin=pipe）');
});

test('stop path closes our stdin and waits for the real exit, never POSTs /api/stop', () => {
  const body = extractBracedBody(MAIN_SOURCE, 'function gracefulStopPython()');

  assert.match(body, /backend\.shutdown\(\)/, '正常退出必须走生命周期 shutdown');
  assert.ok(!/requestAssistStop|api\/stop/.test(stripComments(MAIN_SOURCE)), '不得再向端口 POST /api/stop');
});

test('will-quit only touches the captured child as a fallback', () => {
  const body = extractBracedBody(MAIN_SOURCE, "app.on('will-quit', () => {");

  assert.match(body, /backend\.forceStop\(\)/, '异常路径兜底只终止捕获的 child');
  assert.ok(!/taskkill|kill_port|netstat/.test(stripComments(MAIN_SOURCE)), '不得按名字/端口杀进程');
});

test('reveal restores a minimized window before showing it', () => {
  const start = MAIN_SOURCE.indexOf('function revealMainWindowNow(');
  const end = MAIN_SOURCE.indexOf('function revealMainWindow(', start);
  assert.ok(start !== -1 && end > start, 'reveal body boundaries missing');
  const body = stripComments(MAIN_SOURCE.slice(start, end));

  const restore = body.indexOf('mainWindow.isMinimized()');
  const show = body.indexOf('mainWindow.show()');
  assert.ok(restore !== -1, 'minimized windows need an explicit restore');
  assert.ok(show !== -1 && restore < show, 'restore must run before show');
  assert.match(body.slice(restore, show), /mainWindow\.restore\(\)/);
});

test('startup failure shows a fixed error box even before a main window exists', () => {
  const body = stripComments(extractBracedBody(MAIN_SOURCE, 'function failStartup(reason)'));

  assert.match(body, /dialog\.showErrorBox\(/, '启动失败必须给用户可见提示');
  assert.ok(!/if \(mainWindow/.test(body), '主窗尚未创建时也不能吞掉提示');
  assert.match(body, /后台服务没能正常启动/, '提示文案固定且可执行');
  const afterBox = body.slice(body.indexOf('dialog.showErrorBox'));
  assert.ok(!afterBox.includes('reason'), '原始错误只进日志，不拼进用户提示');
});

test('port, spawn and readiness failures all route through failStartup', () => {
  const whenReady = extractBracedBody(MAIN_SOURCE, 'app.whenReady().then(async () => {');

  assert.match(whenReady, /failStartup\('all candidate ports are occupied'\)/);
  assert.match(whenReady, /await startPythonBackend\(\)/);
  assert.match(whenReady, /failStartup\(err\?\.message \|\| String\(err\)\)/, '启动异常统一走失败路径');
});

test('startup shows a lightweight window before port probing and backend spawn', () => {
  const whenReady = extractBracedBody(MAIN_SOURCE, 'app.whenReady().then(async () => {');
  const splashIndex = whenReady.indexOf('createStartupWindow()');
  const portIndex = whenReady.indexOf('resolveServerPort(');
  const backendIndex = whenReady.indexOf('startPythonBackend()');

  assert.ok(splashIndex !== -1, '启动必须先创建轻量占位窗口');
  assert.ok(portIndex > splashIndex, '占位窗口必须早于端口探测');
  assert.ok(backendIndex > splashIndex, '占位窗口必须早于后端启动');
  assert.match(MAIN_SOURCE, /function createStartupWindow\(/, '必须存在占位窗口创建函数');
  assert.match(MAIN_SOURCE, /data:text\/html;charset=utf-8/, '占位窗口不得依赖未打包的外部资源');
});

test('startup window closes on main-window readiness and startup failure', () => {
  const readyToShow = extractBracedBody(MAIN_SOURCE, "mainWindow.once('ready-to-show', () => {");
  const failure = extractBracedBody(MAIN_SOURCE, 'function failStartup(reason)');

  assert.match(readyToShow, /startupReveal\.onReadyToShow\(\)/, '主窗首帧就绪后必须进入兜底状态机');
  assert.match(failure, /startupReveal\.cancel\(\)/, '启动失败必须取消启动兜底定时器');
  assert.match(failure, /closeStartupWindow\(\)/, '启动失败必须关闭占位窗口');
  assert.match(failure, /startupInProgress = false/, '启动失败必须复位启动状态');
  assert.match(MAIN_SOURCE, /backend\.waitForReady\(\)/, '必须继续复用后端就绪超时链路');
});

function createRevealHarness({ isWindows = true } = {}) {
  const timers = new Map();
  const events = [];
  const state = {
    startupInProgress: false,
    failureReason: null,
    splashCloses: 0,
    gateOpens: 0,
    revealed: 0,
    mainWindow: { isDestroyed: () => false },
    quitting: false,
  };
  let nextTimerId = 1;
  const controller = createStartupReveal({
    timeoutMs: STARTUP_REVEAL_TIMEOUT_MS,
    windowsRevealDelayMs: WINDOWS_REVEAL_DELAY_MS,
    isWindows: () => isWindows,
    isQuitting: () => state.quitting,
    getMainWindow: () => state.mainWindow,
    closeSplash: () => { events.push('closeSplash'); state.splashCloses++; },
    revealMain: () => { events.push('revealMain'); state.revealed++; },
    openRevealGate: () => { events.push('openRevealGate'); state.gateOpens++; },
    failStartup: (reason) => { events.push('failStartup'); state.failureReason = reason; },
    prepareWindowsReveal: () => { events.push('prepareWindowsReveal'); },
    setStartupInProgress: (value) => { state.startupInProgress = value; },
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (id) => { timers.delete(id); },
  });
  return {
    controller,
    state,
    events,
    timers,
    fireTimer(ms) {
      const entry = [...timers.entries()].find(([, timer]) => timer.ms === ms);
      assert.ok(entry, `未找到 ${ms}ms 定时器`);
      timers.delete(entry[0]);
      entry[1].fn();
    },
  };
}

test('startup reveal timeout dismisses splash and resets state if ready-to-show never fires', () => {
  for (const isWindows of [true, false]) {
    const harness = createRevealHarness({ isWindows });
    harness.controller.arm();
    assert.equal(harness.state.startupInProgress, true);

    harness.fireTimer(STARTUP_REVEAL_TIMEOUT_MS);

    assert.equal(harness.state.splashCloses, 1, '超时必须关闭占位窗口');
    assert.equal(harness.state.startupInProgress, false, '超时必须复位启动状态');
    assert.equal(harness.state.revealed, 1, '超时必须显示主窗');
    assert.equal(harness.state.gateOpens, 1, '超时必须放行首帧闸门');
    assert.equal(harness.state.failureReason, null, '主窗可用时不得误报启动失败');
    assert.equal(harness.timers.size, 0, '超时后不得残留定时器');
  }
});

function createPrewarmHarness() {
  const timers = new Map();
  let nextTimerId = 1;
  let currentWindow = null;
  const makeWindow = () => {
    const state = { destroyed: false, visible: false, destroyCalls: 0 };
    const win = new EventEmitter();
    win.webContents = new EventEmitter();
    win.state = state;
    win.isDestroyed = () => state.destroyed;
    win.isVisible = () => state.visible;
    win.destroy = () => {
      state.destroyed = true;
      state.destroyCalls++;
      win.emit('closed');
    };
    return win;
  };
  const release = createOverlayPrewarmRelease({
    getWindow: () => currentWindow,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    onDestroy: (target) => {
      if (currentWindow === target) currentWindow = null;
    },
  });
  const fireTimer = () => {
    const entry = [...timers.entries()][0];
    assert.ok(entry, 'expected a prewarm idle timer');
    timers.delete(entry[0]);
    entry[1].fn();
  };
  return {
    timers,
    makeWindow,
    release,
    fireTimer,
    get current() { return currentWindow; },
    set current(win) { currentWindow = win; },
  };
}

test('overlay prewarm release destroys only the hidden current window at idle expiry', () => {
  const h = createPrewarmHarness();
  const win = h.makeWindow();
  const lease = h.release.createLease();
  h.current = win;

  assert.equal(h.release.attach(win, lease), true);
  assert.equal(h.release.schedule(win, lease), true);
  assert.equal(h.timers.size, 1);
  const timer = [...h.timers.values()][0];
  assert.equal(timer.ms, OVERLAY_PREWARM_IDLE_MS);
  h.fireTimer();

  assert.equal(win.state.destroyCalls, 1);
  assert.equal(win.state.destroyed, true);
  assert.equal(h.current, null);
  assert.equal(h.release.isActive(lease), false);
});

test('overlay prewarm ready/load/show event sequence cancels lease and late load cannot rearm', () => {
  const h = createPrewarmHarness();
  const win = h.makeWindow();
  const lease = h.release.createLease();
  h.current = win;

  assert.equal(h.release.attach(win, lease), true);
  win.emit('ready-to-show');
  assert.equal(h.timers.size, 1);
  const firstTimerId = [...h.timers.keys()][0];
  win.webContents.emit('did-finish-load');
  assert.equal(h.timers.size, 1);
  const secondTimerId = [...h.timers.keys()][0];
  assert.notEqual(secondTimerId, firstTimerId, 'did-finish-load must reset the hidden prewarm idle timer');

  win.state.visible = true;
  win.emit('show');
  assert.equal(h.timers.size, 0);
  assert.equal(h.release.isActive(lease), false);
  win.webContents.emit('did-finish-load');
  win.emit('show');
  assert.equal(h.timers.size, 0);
  assert.equal(win.state.destroyCalls, 0);
});

test('overlay prewarm cancellation before ready blocks late ready and load rearm', () => {
  const h = createPrewarmHarness();
  const win = h.makeWindow();
  const lease = h.release.createLease();
  h.current = win;

  assert.equal(h.release.attach(win, lease), true);
  win.emit('ready-to-show');
  assert.equal(h.timers.size, 1);
  h.release.cancel();
  assert.equal(h.timers.size, 0);
  win.webContents.emit('did-finish-load');
  assert.equal(h.timers.size, 0);
  assert.equal(h.release.isActive(lease), false);
  assert.equal(win.state.destroyCalls, 0);
});

test('ordinary hidden overlay is never scheduled for prewarm release', () => {
  const h = createPrewarmHarness();
  const userWindow = h.makeWindow();
  h.current = userWindow;

  userWindow.emit('ready-to-show');
  userWindow.webContents.emit('did-finish-load');
  userWindow.emit('show');
  assert.equal(h.timers.size, 0);
  assert.equal(userWindow.state.destroyCalls, 0);
  assert.equal(h.release.schedule(userWindow, h.release.createLease()), false, 'an unattached lease must not adopt a user window');
  assert.equal(h.timers.size, 0);

  const createStart = MAIN_SOURCE.indexOf('function createOverlayWindow(');
  const createEnd = MAIN_SOURCE.indexOf('\nfunction sendOverlayState', createStart);
  assert.ok(createStart !== -1 && createEnd > createStart);
  const createBody = MAIN_SOURCE.slice(createStart, createEnd);
  assert.ok(createBody.includes('if (prewarmLease) overlayPrewarmRelease.attach(win, prewarmLease)'));
  assert.ok(!createBody.includes('overlayPrewarmRelease.schedule('), 'createOverlayWindow must not schedule non-prewarm windows');
});

test('overlay prewarm lease is single owner and cannot adopt a user window', () => {
  const h = createPrewarmHarness();
  const prewarmed = h.makeWindow();
  const userWindow = h.makeWindow();
  const lease = h.release.createLease();
  h.current = prewarmed;

  assert.equal(h.release.attach(prewarmed, lease), true);
  assert.equal(h.release.schedule(prewarmed, lease), true);
  assert.equal(h.timers.size, 1);
  assert.equal(h.release.schedule(userWindow, lease), false);
  assert.equal(h.release.attach(userWindow, lease), false);
  h.release.cancel(lease);
  assert.equal(h.timers.size, 0);
  assert.equal(h.release.schedule(userWindow, lease), false);

  h.current = userWindow;
  userWindow.emit('ready-to-show');
  userWindow.webContents.emit('did-finish-load');
  assert.equal(h.timers.size, 0);
  assert.equal(userWindow.state.destroyCalls, 0);
});

test('stale prewarm window events cannot cancel or rearm a replacement timer', () => {
  const h = createPrewarmHarness();
  const oldWindow = h.makeWindow();
  const oldLease = h.release.createLease();
  h.current = oldWindow;
  assert.equal(h.release.attach(oldWindow, oldLease), true);
  oldWindow.emit('ready-to-show');
  assert.equal(h.timers.size, 1);
  const oldTimer = [...h.timers.values()][0];

  const freshWindow = h.makeWindow();
  const freshLease = h.release.createLease();
  assert.equal(h.release.isActive(oldLease), false, 'creating a new lease must revoke older leases');
  h.current = freshWindow;
  assert.equal(h.release.attach(freshWindow, freshLease), true);
  freshWindow.emit('ready-to-show');
  assert.equal(h.timers.size, 1);

  oldWindow.webContents.emit('did-finish-load');
  oldWindow.emit('show');
  oldWindow.emit('closed');
  oldTimer.fn();
  assert.equal(h.current, freshWindow);
  assert.equal(h.timers.size, 1);
  assert.equal(freshWindow.state.destroyCalls, 0);
  h.fireTimer();
  assert.equal(freshWindow.state.destroyCalls, 1);
  assert.equal(oldWindow.state.destroyCalls, 0);
});

test('overlay prewarm release dispose clears app-exit timer and revokes leases', () => {
  const h = createPrewarmHarness();
  const win = h.makeWindow();
  const lease = h.release.createLease();
  h.current = win;

  assert.equal(h.release.attach(win, lease), true);
  assert.equal(h.release.schedule(win, lease), true);
  assert.equal(h.timers.size, 1);
  h.release.dispose();
  assert.equal(h.timers.size, 0);
  assert.equal(h.release.schedule(win, lease), false);
});

test('overlay prewarm release leaves a later on-demand window unscheduled', () => {
  const h = createPrewarmHarness();
  const prewarmed = h.makeWindow();
  const lease = h.release.createLease();
  h.current = prewarmed;
  assert.equal(h.release.attach(prewarmed, lease), true);
  assert.equal(h.release.schedule(prewarmed, lease), true);
  h.fireTimer();
  assert.equal(prewarmed.state.destroyed, true);
  assert.equal(h.current, null);
  assert.equal(h.timers.size, 0);

  const userWindow = h.makeWindow();
  h.current = userWindow;
  userWindow.emit('ready-to-show');
  userWindow.webContents.emit('did-finish-load');
  userWindow.emit('show');
  assert.equal(h.timers.size, 0);
  assert.equal(userWindow.state.destroyCalls, 0);

  const nextPrewarm = h.makeWindow();
  h.current = nextPrewarm;
  const nextLease = h.release.createLease();
  assert.equal(h.release.attach(nextPrewarm, nextLease), true);
  assert.equal(h.release.schedule(nextPrewarm, nextLease), true);
  assert.equal(h.timers.size, 1);
});

test('startup reveal completes on first paint for non-Windows and delayed Windows paths', () => {
  const nonWindows = createRevealHarness({ isWindows: false });
  nonWindows.controller.arm();
  nonWindows.controller.onReadyToShow();
  assert.equal(nonWindows.state.splashCloses, 1);
  assert.equal(nonWindows.state.revealed, 1);
  assert.equal(nonWindows.state.gateOpens, 1);
  assert.equal(nonWindows.state.startupInProgress, false);
  assert.deepEqual(nonWindows.events, ['revealMain', 'closeSplash', 'openRevealGate']);
  assert.equal(nonWindows.timers.size, 0);

  const windows = createRevealHarness({ isWindows: true });
  windows.controller.arm();
  windows.controller.onReadyToShow();
  assert.deepEqual(windows.events, ['prepareWindowsReveal']);
  assert.equal(windows.state.startupInProgress, true);
  assert.equal(windows.state.splashCloses, 0);

  windows.fireTimer(WINDOWS_REVEAL_DELAY_MS);
  assert.equal(windows.state.splashCloses, 1);
  assert.equal(windows.state.revealed, 1);
  assert.equal(windows.state.gateOpens, 1);
  assert.equal(windows.state.startupInProgress, false);
  assert.equal(windows.timers.size, 0, '完成路径必须清掉 15 秒兜底定时器');
});

test('startup reveal routes missing main window and load failures to startup failure', () => {
  const missingMain = createRevealHarness();
  missingMain.controller.arm();
  missingMain.state.mainWindow = null;
  missingMain.controller.onReadyToShow();
  assert.equal(missingMain.state.splashCloses, 1);
  assert.equal(missingMain.state.startupInProgress, false);
  assert.equal(missingMain.state.failureReason, MAIN_WINDOW_UNAVAILABLE_REASON);
  assert.equal(missingMain.state.gateOpens, 0);
  assert.equal(missingMain.timers.size, 0);

  const loadFailure = createRevealHarness();
  loadFailure.controller.arm();
  loadFailure.controller.fail('load failed');
  assert.equal(loadFailure.state.splashCloses, 1);
  assert.equal(loadFailure.state.startupInProgress, false);
  assert.equal(loadFailure.state.failureReason, 'load failed');
  assert.equal(loadFailure.state.revealed, 0);
  assert.equal(loadFailure.state.gateOpens, 0);
  assert.equal(loadFailure.timers.size, 0);
});

test('cancelling startup reveal on close clears timers and suppresses startup errors while quitting', () => {
  const cancelled = createRevealHarness();
  cancelled.controller.arm();
  cancelled.controller.cancel();
  assert.equal(cancelled.timers.size, 0);
  assert.equal(cancelled.state.startupInProgress, false);
  assert.equal(cancelled.state.failureReason, null);
  cancelled.controller.onReadyToShow();
  assert.equal(cancelled.state.revealed, 0);

  const quitting = createRevealHarness();
  quitting.controller.arm();
  quitting.state.quitting = true;
  quitting.controller.fail('load failed during quit');
  assert.equal(quitting.state.splashCloses, 1);
  assert.equal(quitting.state.startupInProgress, false);
  assert.equal(quitting.state.failureReason, null, '主动退出时不得弹出启动失败');
  assert.equal(quitting.timers.size, 0);

  const willQuit = extractBracedBody(MAIN_SOURCE, "app.on('will-quit', () => {");
  assert.match(willQuit, /startupReveal\.cancel\(\)/, '退出时必须取消启动兜底定时器');
  assert.match(willQuit, /closeStartupWindow\(\)/, '退出时必须关闭占位窗口');
  assert.match(willQuit, /startupInProgress = false/, '退出时必须复位启动状态');
});

test('startup window lifecycle does not quit while main window is pending', () => {
  const body = extractBracedBody(MAIN_SOURCE, "app.on('window-all-closed', () => {");

  assert.match(body, /startupWindow/, '窗口关闭处理必须识别启动占位窗口');
  assert.match(body, /!mainWindow/, '主窗尚未创建时不能退出');
  assert.match(body, /app\.quit\(\)/, '主窗关闭后仍须保留正常退出行为');
  assert.match(MAIN_SOURCE, /splash\._closing = true/, '关闭占位窗口必须防止 close 事件重复拦截');

  // 真实源码的 close 拦截必须同时看 startupInProgress / isQuitting / _closing：
  // 启动中拦误触，托盘退出（isQuitting）与主动关闭（_closing）必须放行。
  const closeHandler = extractBracedBody(MAIN_SOURCE, "splash.on('close', (event) => {");
  assert.match(closeHandler, /startupInProgress/, '拦截条件必须检查启动状态');
  assert.match(closeHandler, /!isQuitting/, '主动退出时不得拦截占位窗口关闭');
  assert.match(closeHandler, /!splash\._closing/, '主动关闭占位窗口时不得拦截');
  assert.match(closeHandler, /preventDefault\(\)/, '拦截必须通过 preventDefault 实现');
});

test('actual startup window handlers enforce close, quit, and destroyed-window guards', () => {
  const vm = require('node:vm');
  const created = [];
  const events = [];
  class FakeBrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.destroyed = false;
      this.webContents = new EventEmitter();
      created.push(this);
    }

    isDestroyed() { return this.destroyed; }
    show() { events.push('show'); }
    loadURL(url) { this.url = url; return Promise.resolve(); }
    close() {
      let prevented = false;
      this.emit('close', { preventDefault: () => { prevented = true; events.push('preventDefault'); } });
      if (!prevented) {
        this.destroyed = true;
        events.push('closed');
        this.emit('closed');
      }
    }
  }
  const startupBodies = [
    extractBracedBody(MAIN_SOURCE, 'function createStartupWindow()'),
    extractBracedBody(MAIN_SOURCE, 'function closeStartupWindow()'),
  ];
  const context = vm.createContext({
    APP_DISPLAY_NAME: 'Peanuts DS',
    BrowserWindow: FakeBrowserWindow,
    encodeURIComponent,
  });
  const { createStartupWindow, closeStartupWindow, getStartupWindow, setStartupState } = vm.runInContext(
    `(() => {\nlet startupWindow = null; let startupInProgress = true; let isQuitting = false;\nfunction createStartupWindow() ${startupBodies[0]}\nfunction closeStartupWindow() ${startupBodies[1]}\nreturn { createStartupWindow, closeStartupWindow, getStartupWindow: () => startupWindow, setStartupState: (next) => { startupInProgress = next.startupInProgress; isQuitting = next.isQuitting; } };\n})()`,
    context,
  );

  const startupWindow = createStartupWindow();
  assert.equal(createStartupWindow(), startupWindow, '已有未销毁启动窗口时必须复用');
  assert.equal(created.length, 1, '启动窗口不得重复创建');
  assert.equal(startupWindow.options.show, false, '启动窗口必须先以隐藏状态创建');
  assert.equal(startupWindow.options.webPreferences.nodeIntegration, false, '启动窗口必须关闭 node 集成');
  assert.equal(startupWindow.options.webPreferences.contextIsolation, true);
  assert.match(startupWindow.url, /^data:text\/html;charset=utf-8,/);
  startupWindow.emit('ready-to-show');
  startupWindow.emit('ready-to-show');
  assert.deepEqual(events, ['show'], '首帧就绪后只显示一次启动窗口');

  startupWindow.close();
  assert.deepEqual(events, ['show', 'preventDefault'], '启动中必须拦截用户关闭');
  closeStartupWindow();
  closeStartupWindow();
  assert.deepEqual(events, ['show', 'preventDefault', 'closed'], '主动关闭必须放行 close 且重复关闭安全');
  assert.equal(getStartupWindow(), null, 'closed 后必须清理启动窗口引用');

  setStartupState({ startupInProgress: true, isQuitting: true });
  const quitWindow = createStartupWindow();
  quitWindow.close();
  assert.equal(getStartupWindow(), null, '主动退出时必须放行启动窗口关闭');

  setStartupState({ startupInProgress: false, isQuitting: false });
  const readyWindow = createStartupWindow();
  readyWindow.close();
  assert.equal(getStartupWindow(), null, '启动完成后必须允许用户关闭窗口');

  setStartupState({ startupInProgress: true, isQuitting: false });
  const destroyedWindow = createStartupWindow();
  destroyedWindow.destroyed = true;
  const eventCount = events.length;
  closeStartupWindow();
  assert.equal(events.length, eventCount, '已销毁但仍被引用的启动窗口不得再次 close');
  assert.equal(getStartupWindow(), null, '销毁路径必须清理启动窗口引用');
  assert.notEqual(createStartupWindow(), destroyedWindow, '已销毁的启动窗口必须允许重建');
});

test('bootstrap installs redaction and fatal logging before requiring main', () => {
  const redactIndex = BOOTSTRAP_SOURCE.indexOf('createConsoleRedactor({ target: console })');
  const bootstrapIndex = BOOTSTRAP_SOURCE.indexOf('installBootstrap({');
  const mainIndex = BOOTSTRAP_SOURCE.indexOf("loadMain: () => require('./main')");

  assert.ok(redactIndex !== -1 && bootstrapIndex !== -1 && mainIndex !== -1);
  assert.ok(redactIndex < mainIndex, '持锁后先安装 console 脱敏，再加载 main');
  // installFatal 早于 loadMain 的执行顺序由 singleInstance 单测保证（对象字面量顺序不可见）。
  assert.ok(bootstrapIndex < mainIndex, '主进程必须由 installBootstrap 统一加载');
  assert.ok(
    BOOTSTRAP_SOURCE.indexOf('requestSingleInstanceLock(') === -1,
    '锁请求应由 singleInstance 的可注入实现持有',
  );
});

test('clipboard watch starts only through the explicit IPC toggle and posts to the main window', () => {
  const handler = extractBracedBody(MAIN_SOURCE, "ipcMain.handle('set-clipboard-watch'");
  assert.match(handler, /const watcher = getClipboardWatcher\(\)/, '必须复用同一个 watcher 实例');
  assert.match(handler, /if \(enabled\) watcher\.start\(\)/, '开启时启动轮询');
  assert.match(handler, /else watcher\.stop\(\)/, '关闭时停止轮询');
  assert.match(MAIN_SOURCE, /readText: \(\) => clipboard\.readText\(\)/);
  assert.match(
    MAIN_SOURCE,
    /mainWindow\.webContents\.send\('clipboard:text', payload\)/,
    '剪切板文本只能投递给主窗口渲染进程',
  );
});

test('set-lan-access preserves in-memory state and reports saved=false when persistence fails', () => {
  const vm = require('node:vm');
  const getHandlerLine = MAIN_SOURCE.match(/ipcMain\.handle\('get-lan-access'[^\n]+/);
  assert.ok(getHandlerLine, '必须注册 get-lan-access 处理器');
  const setHandlerBody = extractBracedBody(MAIN_SOURCE, "ipcMain.handle('set-lan-access'");

  let saveResult = false;
  const handlers = new Map();
  const context = vm.createContext({
    lanAccessEnabled: true,
    app: { getPath: () => '/fake/userData' },
    saveLanAccessEnabled: () => saveResult,
    ipcMain: {
      handle(channel, fn) {
        handlers.set(channel, fn);
      },
    },
  });
  vm.runInContext(
    `${getHandlerLine[0]}\nipcMain.handle('set-lan-access', (_event, enabled) => ${setHandlerBody});`,
    context,
  );

  const failed = handlers.get('set-lan-access')(null, false);
  // vm 上下文创建的对象原型与当前 realm 不同，deepStrictEqual 会因此报错，这里按字段比较。
  assert.strictEqual(JSON.stringify(failed), JSON.stringify({ enabled: true, restartRequired: false, saved: false }));
  assert.strictEqual(JSON.stringify(handlers.get('get-lan-access')()), JSON.stringify({ enabled: true }));

  saveResult = true;
  const succeeded = handlers.get('set-lan-access')(null, false);
  assert.strictEqual(JSON.stringify(succeeded), JSON.stringify({ enabled: false, restartRequired: true, saved: true }));
  assert.strictEqual(JSON.stringify(handlers.get('get-lan-access')()), JSON.stringify({ enabled: false }));
});

test('web cache is cleared only when version or build fingerprint changes', () => {
  const os = require('node:os');
  const { computeBuildFingerprint, shouldClearWebCache, recordWebCacheStamp } = require('./web-cache');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ia-web-cache-'));
  const statePath = path.join(dir, 'web-cache.json');
  const dist = path.join(dir, 'dist');
  fs.mkdirSync(dist);
  fs.writeFileSync(path.join(dist, 'index.html'), '<html>v1</html>');
  const fingerprint = computeBuildFingerprint(dist);
  assert.ok(fingerprint, '构建指纹必须可计算');
  assert.strictEqual(computeBuildFingerprint(path.join(dir, 'missing')), null, '缺 dist 时返回 null 触发清理');

  assert.strictEqual(shouldClearWebCache({ version: '1.0.0', fingerprint, statePath }), true, '首次启动必须清理一次');
  assert.strictEqual(recordWebCacheStamp({ version: '1.0.0', fingerprint, statePath }), true);
  assert.strictEqual(shouldClearWebCache({ version: '1.0.0', fingerprint, statePath }), false, '同版本同指纹不清理');
  assert.strictEqual(shouldClearWebCache({ version: '1.0.1', fingerprint, statePath }), true, '版本变化必须清理');

  fs.writeFileSync(path.join(dist, 'index.html'), '<html>version-2</html>');
  const changed = computeBuildFingerprint(dist);
  assert.notStrictEqual(changed, fingerprint, '构建内容变化后指纹必须变化');
  assert.strictEqual(shouldClearWebCache({ version: '1.0.0', fingerprint: changed, statePath }), true, '指纹变化必须清理');

  fs.writeFileSync(statePath, '{not json');
  assert.strictEqual(shouldClearWebCache({ version: '1.0.0', fingerprint: changed, statePath }), true, '损坏的戳记按需清理');
});

test('web cache clear is gated and main window always loads', () => {
  const code = stripComments(MAIN_SOURCE);
  assert.match(code, /if \(shouldClearWebCache\(\{ version: app\.getVersion\(\), fingerprint: cacheFingerprint, statePath: cacheStatePath \}\)\)/);
  assert.match(code, /recordWebCacheStamp\(/);
  assert.strictEqual((code.match(/\.clearCache\(\)/g) || []).length, 1, 'clearCache 只允许出现在指纹判定分支里');
  assert.match(code, /\} else \{\s*loadMainWindow\(\);\s*\}/, '不清理时也必须加载窗口');
});

test('overlay prewarm and update cleanup are deferred until after first paint', () => {
  const code = stripComments(MAIN_SOURCE);
  assert.ok(!code.includes('setImmediate('), '启动路径不得用 setImmediate 立即预热/清理');
  const loadStart = code.indexOf("mainWindow.webContents.on('did-finish-load'");
  const loadEnd = code.indexOf("mainWindow.once('ready-to-show'", loadStart);
  assert.ok(loadStart !== -1 && loadEnd > loadStart, '必须存在主窗 did-finish-load 处理器');
  const handler = code.slice(loadStart, loadEnd);
  assert.match(handler, /scheduleOverlayPrewarm\(\)/, '悬浮窗预热必须在首屏之后调度');
  assert.match(handler, /scheduleUpdateCleanup\(\)/, '更新清理必须在首屏之后调度');
  assert.match(code, /function scheduleOverlayPrewarm\(\)[\s\S]*?setTimeout\(/);
  assert.match(code, /function scheduleUpdateCleanup\(\)[\s\S]*?if \(!app\.isPackaged \|\| updateCleanupTimer\) return;/);

  // 按需创建路径仍然存在（托盘/快捷键/恢复不应依赖预热是否完成）。
  const onDemand = code.match(/createOverlayWindow\(\);/g) || [];
  assert.ok(onDemand.length >= 2, '除预热外必须保留按需创建入口');
});
