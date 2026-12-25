const { app, BrowserWindow, globalShortcut, Tray, Menu, nativeImage, ipcMain, screen, clipboard, shell } = require('electron');
const { spawn } = require('child_process');
const { createClipboardWatcher } = require('./clipboard-watch');
const { createStartupReveal, createOverlayPrewarmRelease } = require('./startupWindow');
const os = require('os');
const path = require('path');
const http = require('http');
const fs = require('fs');

// Windows: 透明 BrowserWindow 需要 DWM 硬件加速。
// 历史遗留 disableHardwareAcceleration() 已移除 ——
// 它会让 setContentProtection 退化成「窗口被捕获时显示黑色」(WDA_MONITOR)，
// 而非 Win10 2004+ 才支持的「直接从屏幕捕获中排除」(WDA_EXCLUDEFROMCAPTURE)，
// 后者才是真正的屏幕共享隐身。
// 如个别老 Win7/Win8 设备透明窗口出现渲染异常，可设环境变量 ELECTRON_DISABLE_HW_ACCEL=1 回退。
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('enable-transparent-visuals');
  if (process.env.ELECTRON_DISABLE_HW_ACCEL === '1') {
    app.disableHardwareAcceleration();
  }
}

// 跨平台：阻止系统 occlusion / window list 计算把 overlay 暴露给屏幕共享 / 录屏 API。
// 与 BrowserWindow 的 setContentProtection(true) (+ macOS type:'panel') 形成多重防御。
//
// macOS 真正生效的方案 (Electron PR #34362, refs issue #19880):
// 1. enable ScreenCaptureKitMac —— 切换到 macOS 12.3+ 的 ScreenCaptureKit 实现，
//    PR #34362 在这个 capturer 路径里 *硬编码* 跳过 setContentProtection(true) 的窗口，
//    是目前唯一让 overlay 在「always-on-top + transparent」配置下真正隐身的方案。
// 2. disable IOSurfaceCapturer / DesktopCaptureMacV2 —— 关掉旧 capturer 防回退,
//    它们绕过 NSWindowSharingNone 让 setContentProtection 失效 (这正是 overlay 截图可见的根因)。
// 3. disable CalculateNativeWinOcclusion —— 防 OS 把 overlay 列入 window list,
//    被 CGWindowListCreateImage 类老 API 抓到。
//
// 三件齐备后, ScreenCaptureKit / CGWindowListCreateImage / Lark/钉钉/Zoom 屏幕共享、
// macOS 系统截图 (Cmd+Shift+5) 都不再录到 overlay。
app.commandLine.appendSwitch('enable-features', 'ScreenCaptureKitMac');
app.commandLine.appendSwitch(
  'disable-features',
  'CalculateNativeWinOcclusion,IOSurfaceCapturer,DesktopCaptureMacV2',
);
const {
  LEGACY_SHORTCUT_ACTIONS,
  ShortcutStatus,
  createShortcutState,
  loadShortcutConfig,
  saveShortcutConfig,
  validateShortcutMap,
} = require('./shortcuts');
const {
  PROMPT_OVERLAY_DEFAULT_WIDTH,
  PROMPT_OVERLAY_MAX_WIDTH,
  consumePendingOverlayShow,
  createOverlayChromeOptions,
  getFrostedOverlayBounds,
  getPromptOverlayInitialWidth,
  relayChildOutput,
} = require('./windowOptions');
const { createMultiScreenBatch } = require('./multiScreenBatch');
const {
  isCenterOnAnyDisplay,
  clampBoundsIntoNearestDisplay,
  registerDisplayRecovery,
} = require('./screen-recovery');
const {
  isBoundsOnAnyDisplay: isBoundsOnAnyDisplayIn,
  getDefaultOverlayBounds: getDefaultOverlayBoundsFor,
} = require('./displayGeometry');
const {
  loadTrayIconMode,
  saveTrayIconMode,
  createTrayIconImage,
} = require('./tray-icon');
const { loadLanAccessEnabled, saveLanAccessEnabled } = require('./lan-access');
const { buildBackendEnvironment, resolveRuntimePaths, resolveServerPort } = require('./runtimePaths');
const { createBackendLifecycle } = require('./backend-lifecycle');
const { bootstrapGate, setRevealTarget } = require('./singleInstance');
const { createUpdateController } = require('./updater-ipc');
const { createNotifyTracker } = require('./updater-notify');
const { cleanupUpdateArtifacts, resolveSdkCacheDir } = require('./update-cleanup');
const { WEB_CACHE_STAMP, computeBuildFingerprint, shouldClearWebCache, recordWebCacheStamp } = require('./web-cache');
const { createOverlayCommandSender, createOverlayPassthroughController } = require('./overlayInput');
const { createShortcutRegistry } = require('./shortcutRegistry');

const pkg = require('./package.json');

/** 应用显示名：环境变量 ELECTRON_APP_DISPLAY_NAME > desktop/app-title.json > package.json appDisplayName > 默认 */
function loadAppDisplayName() {
  const env = process.env.ELECTRON_APP_DISPLAY_NAME;
  if (env && String(env).trim()) return String(env).trim();
  const titlePath = path.join(__dirname, 'app-title.json');
  try {
    const raw = fs.readFileSync(titlePath, 'utf8');
    const j = JSON.parse(raw);
    if (j && typeof j.appDisplayName === 'string' && j.appDisplayName.trim()) {
      return j.appDisplayName.trim();
    }
  } catch {
    /* 无文件或解析失败 */
  }
  if (pkg.appDisplayName && String(pkg.appDisplayName).trim()) {
    return String(pkg.appDisplayName).trim();
  }
  return 'Peanuts DS';
}

const APP_DISPLAY_NAME = loadAppDisplayName();

const RUNTIME_PATHS = resolveRuntimePaths({
  isPackaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
  appDataPath: app.getPath('userData'),
});
const ROOT = RUNTIME_PATHS.root;
const BACKEND_DIR = RUNTIME_PATHS.backendDir;
// 端口在启动时异步解析：优先用户显式 PORT，否则从 18080 起探测空闲端口，
// 保留段/占用端口自动跳过并回退到可用端口（见 whenReady）。
let PORT = null;
let SERVER_URL = null;

let mainWindow = null;
let startupWindow = null;
let startupInProgress = false;
let startupReveal = null;
let overlayWindow = null;
let tray = null;
// 托管后端生命线：唯一有效的 child 引用、就绪标记、退出收敛都在这个控制器里。
const backend = createBackendLifecycle();
let lanAccessEnabled = true;
let isQuitting = false;
let shortcuts = {};
let _overlayDragging = false;
let _blurTimer = null;
let overlayAutoResizeUntil = 0;
let overlayPositionSaveTimer = null;
let overlayPrewarmTimer = null;
let updateCleanupTimer = null;
let overlayToggleBlockedUntil = 0;
let overlayOpacityBlockedUntil = 0;
let lastOverlayState = {
  initialized: false,
  enabled: false,
  visible: false,
  opacity: 0.88,
  fontSize: 14,
  fontColor: '#e2e8f0',
  showBg: true,
  mode: 'glass',
  focusWidthPct: 96,
  focusHeightPct: 90,
  promptMaxWidth: PROMPT_OVERLAY_DEFAULT_WIDTH,
  promptAutoFollow: false,
  maxLines: 0,
};

const OVERLAY_PRESET = { width: 480, height: 320, minWidth: 300, minHeight: 100, resizable: true };
const PROMPT_OVERLAY_MIN_SIZE = { width: 180, height: 72 };
const PROMPT_OVERLAY_MAX_SIZE = { heightRatio: 0.48 };
const FOCUS_OVERLAY_MARGIN = 14;

const FRONT_REASSERT_LEVEL = 1;
const { createTopmostWatchdog } = require('./topmost-watchdog');
const OVERLAY_TOPMOST_INTERVAL_MS = 2000;
const FOCUS_OVERLAY_SHORTCUT_ACTIONS = new Set(['focusPrevTab', 'focusNextTab', 'overlayScrollPrevQuestion', 'overlayScrollNextQuestion']);
const VISIBLE_OVERLAY_SHORTCUT_ACTIONS = new Set(['cancelAnswer', 'overlayPrevQuestion', 'overlayNextQuestion', 'overlayScrollPrevAnswer', 'overlayScrollNextAnswer', 'cycleOverlayOpacity', 'toggleOverlayPassthrough']);

function applyTopMost(win) {
  if (!win || win.isDestroyed()) return;
  win.setAlwaysOnTop(true, 'screen-saver', FRONT_REASSERT_LEVEL);
  win.setContentProtection(true);
  win.moveTop();
}

// 悬浮窗可见期间的持续置顶看门狗：显示时 start，隐藏/销毁时 stop（窗口丢失也会自动停表）。
const overlayTopmostWatchdog = createTopmostWatchdog({
  getWindow: () => overlayWindow,
  applyTopMost,
  intervalMs: OVERLAY_TOPMOST_INTERVAL_MS,
});

const overlayPrewarmRelease = createOverlayPrewarmRelease({
  getWindow: () => overlayWindow,
  onDestroy: (win) => {
    if (overlayWindow === win) overlayWindow = null;
  },
});

function syncOverlayTopmostWatchdog() {
  if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible()) {
    overlayTopmostWatchdog.start();
  } else {
    overlayTopmostWatchdog.stop();
  }
}

// Overlay 窗口的视觉不变量：content protection + 透明背景。
// 各事件时机重复调用是幂等的，统一从这里走，新增不变量只改这一处。
function applyOverlayVisuals(win) {
  if (!win || win.isDestroyed()) return;
  win.setContentProtection(true);
  win.setBackgroundColor('#00000000');
}

// ── 屏幕捕获能力探测 ────────────────────────────────────────────
// 判断逻辑在 captureCapability.js（纯函数，可单测），这里只绑定运行时。
const { detectCaptureCapability: detectCaptureCapabilityFor } = require('./captureCapability');

function detectCaptureCapability() {
  return detectCaptureCapabilityFor(process.platform, os.release());
}

// 主窗保护：屏幕共享隐身的总开关，所有入口都从这里走。
// _contentProtection === false 表示用户主动关闭，任何时机都不该被强行改回开启。
function applyMainWindowProtection(win) {
  if (!win || win.isDestroyed()) return;
  if (win._contentProtection === false) return;
  win.setContentProtection(true);
}

let trayProtectionItem = null;
let trayPassthroughItem = null;
let trayIconMode = 'hidden';
let shortcutRegistry = null;
let overlayPassthroughController = null;
let overlayCommands = null;

function setMainWindowContentProtection(enabled) {
  const next = Boolean(enabled);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow._contentProtection = next;
    mainWindow.setContentProtection(next);
  }
  if (trayProtectionItem) trayProtectionItem.checked = next;
  return next;
}

// 窗口是否落在任一显示器上（留 40px 容差，允许部分出屏）。
function isBoundsOnAnyDisplay(bounds) {
  return isBoundsOnAnyDisplayIn(bounds, screen.getAllDisplays());
}

// 预热位置在屏外，任何「用户想看窗口」的路径都要保证它能回到屏内。
function recenterWindowIfOffscreen(win) {
  if (!win || win.isDestroyed()) return;
  if (isBoundsOnAnyDisplay(win.getBounds())) return;
  const area = screen.getPrimaryDisplay().workArea;
  const [w, h] = win.getSize();
  win.setPosition(
    Math.round(area.x + (area.width - w) / 2),
    Math.round(area.y + (area.height - h) / 2),
  );
}

// 显示器热插拔后的单窗口恢复策略：
// - 主窗沿用既有的「屏外则回主屏居中」逻辑（40px 容差）；
// - 悬浮窗（glass/prompt）只把越界窗口夹回最近显示器的工作区，尽量保住原位置；
// - focus 模式位置由显示器推导，直接重算重设。
function recoverWindowOnDisplayChange(win) {
  if (!win || win.isDestroyed()) return;
  if (win === overlayWindow) {
    if (currentOverlayMode() === 'focus') {
      applyOverlayModeBounds();
      return;
    }
    const displays = screen.getAllDisplays();
    const bounds = win.getBounds();
    if (isCenterOnAnyDisplay(bounds, displays)) return;
    win.setBounds(clampBoundsIntoNearestDisplay(bounds, displays), false);
    schedulePersistOverlayPosition(true);
    return;
  }
  if (win === mainWindow) recenterWindowIfOffscreen(win);
}

// 所有「把主窗显示给用户」的入口统一走这里：
// 结束预热态 + 保证窗口在屏内 + 补保护位 + 抢焦点。
// 分散调用 mainWindow.show() 的写法在屏外预热方案下会漏掉 recenter，窗口就永久看不见了。
function revealMainWindowNow({ focus = true, restoreOverlayInput = true } = {}) {
  if (restoreOverlayInput && overlayPassthroughController?.isEnabled()) {
    overlayPassthroughController.restoreBeforeReveal();
  }
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // 非 Windows 下隐藏/最小化过的窗口直接 show() 不会恢复；先 restore 再走统一显示路径。
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow._preheatPending = false;
  applyMainWindowProtection(mainWindow);
  recenterWindowIfOffscreen(mainWindow);
  mainWindow.show();
  if (focus) mainWindow.focus();
}

// 第二实例/托盘等「显示窗口」请求可能早于首帧安全：先由闸门暂存，预热完成后再消费一次。
function revealMainWindow(options) {
  return bootstrapGate.reveal(() => revealMainWindowNow(options));
}

// 穿透是用户偏好：默认开启；只有托盘/Ctrl+1 显式切换才落盘，自动路径不得覆盖。
function getOverlayPassthroughPreference() {
  const saved = loadOverlayWindowState();
  return typeof saved?.overlayPassthroughEnabled === 'boolean' ? saved.overlayPassthroughEnabled : true;
}

function saveOverlayPassthroughPreference(enabled) {
  const saved = loadOverlayWindowState();
  if (saved.overlayPassthroughEnabled === enabled) return;
  saved.overlayPassthroughEnabled = Boolean(enabled);
  saveOverlayWindowState(saved);
}

// 在首帧/重新显示/加载完成后恢复偏好；被控制器守卫拦下时静默等待下一次机会。
function applyOverlayPassthroughPreference() {
  if (!getOverlayPassthroughPreference()) return;
  if (overlayPassthroughController.isEnabled()) return;
  overlayPassthroughController.setEnabled(true);
}

// A6：开关前要求 overlay 可见且可用、恢复键真的由本进程注册成功；
// native 调用失败时不谎报开启；恢复失败则销毁窗口，避免“界面说关了、实际仍穿透”。
overlayPassthroughController = createOverlayPassthroughController({
  getOverlayWindow: () => overlayWindow,
  isOverlayVisible: () => Boolean(lastOverlayState?.visible) && Boolean(overlayWindow?._overlayReady),
  isRecoveryShortcutOwned: () => shortcutRegistry?.owns('toggleOverlayPassthrough'),
  onChange: (enabled, { persist = false } = {}) => {
    if (persist) saveOverlayPassthroughPreference(enabled);
    syncOverlayPassthroughMenu();
    if (enabled && persist) {
      notifyDesktopToast('悬浮窗已鼠标穿透，再次按下恢复键或显示窗口可恢复', 'info');
    }
  },
  onUnavailable: (message) => notifyDesktopToast(message, 'error'),
});

// A5：滚动命令与既有导航共用同一发送出口，作用域在 overlayInput 集中判断。
overlayCommands = createOverlayCommandSender({
  getOverlayWindow: () => overlayWindow,
  isOverlayVisible: () => Boolean(lastOverlayState?.visible),
  isFocusOverlayActive: () => isFocusOverlayActive(),
});

// 托盘原生复选项：不依赖 renderer，状态始终回读 controller 的真实 native 结果。
// renderer 掉线时仍可在这里关闭穿透。
function syncOverlayPassthroughMenu() {
  if (!trayPassthroughItem) return;
  const enabled = Boolean(overlayPassthroughController?.isEnabled());
  const win = overlayWindow && !overlayWindow.isDestroyed() ? overlayWindow : null;
  const canEnable = Boolean(
    win
    && !win._overlayInputFaulted
    && win._overlayReady
    && lastOverlayState?.visible
    && shortcutRegistry?.owns('toggleOverlayPassthrough'),
  );
  trayPassthroughItem.checked = enabled;
  trayPassthroughItem.enabled = enabled || canEnable;
}

setRevealTarget(() => revealMainWindow());

// 启动预热：窗口先在所有显示器之外完成首帧合成。
// SetWindowDisplayAffinity 是同步调用，但窗口从隐藏到可见的第一次 DWM 合成
// 存在一个属性同步窗口；在屏幕外 show 一次可以让 affinity 在“上屏”之前就位，
// 录屏里就不会出现启动瞬间的那一帧框。
function getMainWindowPreheatPosition(width, height) {
  const displays = screen.getAllDisplays();
  let minX = Infinity;
  let minY = Infinity;
  for (const display of displays) {
    minX = Math.min(minX, display.bounds.x);
    minY = Math.min(minY, display.bounds.y);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return { x: -10000, y: -10000 };
  }
  return {
    x: Math.round(minX - width - 200),
    y: Math.round(minY - height - 200),
  };
}

function getOverlayStateFilePath() {
  return path.join(app.getPath('userData'), 'overlay-window.json');
}

// overlay-window.json 只会被本进程读写：载入一次驻内存，写盘时同步失效，避免每次 resize/move 重复同步 I/O。
let _overlayStateCache = null;

function loadOverlayWindowState() {
  if (_overlayStateCache) return _overlayStateCache;
  try {
    const raw = fs.readFileSync(getOverlayStateFilePath(), 'utf8');
    const data = JSON.parse(raw);
    _overlayStateCache = (data && typeof data === 'object') ? data : { positions: {} };
  } catch {
    _overlayStateCache = { positions: {} };
  }
  return _overlayStateCache;
}

function saveOverlayWindowState(data) {
  try {
    fs.writeFileSync(getOverlayStateFilePath(), JSON.stringify(data, null, 2), 'utf8');
    _overlayStateCache = data;
  } catch (error) {
    console.warn('saveOverlayWindowState failed:', error);
  }
}

function getStoredOverlayPosition() {
  const saved = loadOverlayWindowState();
  const pos = saved?.position;
  if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return null;
  const displays = screen.getAllDisplays();
  const fitsSomeDisplay = displays.some((display) => {
    const area = display.workArea;
    return (
      pos.x >= area.x - 40
      && pos.x <= area.x + area.width - 80
      && pos.y >= area.y - 40
      && pos.y <= area.y + area.height - 60
    );
  });
  if (fitsSomeDisplay) return { x: pos.x, y: pos.y };
  const primary = screen.getPrimaryDisplay().workArea;
  return {
    x: primary.x + Math.max(16, Math.round((primary.width - OVERLAY_PRESET.width) / 2)),
    y: primary.y + Math.max(16, Math.round((primary.height - OVERLAY_PRESET.height) * 0.18)),
  };
}

function getDefaultOverlayBounds() {
  return getDefaultOverlayBoundsFor(screen.getPrimaryDisplay().workArea, OVERLAY_PRESET);
}

function getFocusOverlayBounds() {
  const canUseOverlayBounds = overlayWindow
    && !overlayWindow.isDestroyed()
    && (typeof overlayWindow.isVisible !== 'function' || overlayWindow.isVisible());
  const point = canUseOverlayBounds
    ? {
        x: overlayWindow.getBounds().x + Math.round(overlayWindow.getBounds().width / 2),
        y: overlayWindow.getBounds().y + Math.round(overlayWindow.getBounds().height / 2),
      }
    : screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(point);
  const area = display.workArea;
  const margin = FOCUS_OVERLAY_MARGIN;
  const widthPct = Math.max(50, Math.min(100, Number(lastOverlayState?.focusWidthPct) || 96));
  const heightPct = Math.max(35, Math.min(100, Number(lastOverlayState?.focusHeightPct) || 90));
  const width = Math.round((area.width - margin * 2) * (widthPct / 100));
  const height = Math.round((area.height - margin * 2) * (heightPct / 100));
  return {
    x: area.x + margin + Math.max(0, Math.round(((area.width - margin * 2) - width) / 2)),
    y: area.y + margin + Math.max(0, Math.round(((area.height - margin * 2) - height) / 2)),
    width: Math.max(OVERLAY_PRESET.minWidth, width),
    height: Math.max(OVERLAY_PRESET.minHeight, height),
  };
}

function getNormalOverlayBounds(mode) {
  if (mode === 'glass') {
    // 磨砂模式独立保存位置，避免与 prompt 自适应宽度互相污染；默认 640x440 并夹在工作区内。
    const savedGlass = loadOverlayWindowState()?.glassPosition;
    const hasStoredGlass = Boolean(
      savedGlass && Number.isFinite(savedGlass.x) && Number.isFinite(savedGlass.y),
    );
    const area = (hasStoredGlass
      ? screen.getDisplayNearestPoint({ x: savedGlass.x, y: savedGlass.y })
      : screen.getPrimaryDisplay()).workArea;
    return getFrostedOverlayBounds(area, hasStoredGlass ? savedGlass : null, {
      width: OVERLAY_PRESET.minWidth,
      height: OVERLAY_PRESET.minHeight,
    });
  }
  // getStoredOverlayPosition 内部已载入状态，这里复用同一份缓存
  const saved = loadOverlayWindowState();
  const storedPos = getStoredOverlayPosition();
  const storedSize = saved?.position;
  const minOverlayWidth = OVERLAY_PRESET.minWidth || OVERLAY_PRESET.width;
  const minOverlayHeight = OVERLAY_PRESET.minHeight || OVERLAY_PRESET.height;
  // prompt 模式宽度由内容自适应驱动 (受 promptMaxWidth 约束), 旧物理 position.w 无意义;
  // 直接用 promptMaxWidth 作初始宽, 避免重开时先显示旧值再被前端收窄/撑开。
  let width;
  let height;
  if (mode === 'prompt') {
    width = getPromptOverlayInitialWidth(lastOverlayState?.promptMaxWidth);
    height = Math.max((storedSize?.h > 0) ? storedSize.h : OVERLAY_PRESET.height, minOverlayHeight);
  } else {
    width = Math.max((storedSize?.w > 0) ? storedSize.w : OVERLAY_PRESET.width, minOverlayWidth);
    height = Math.max((storedSize?.h > 0) ? storedSize.h : OVERLAY_PRESET.height, minOverlayHeight);
  }
  return {
    ...(storedPos ? storedPos : getDefaultOverlayBounds()),
    width,
    height,
  };
}

function applyOverlayModeBounds() {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  const mode = currentOverlayMode();
  overlayWindow.setMinimumSize(
    mode === 'prompt' ? PROMPT_OVERLAY_MIN_SIZE.width : OVERLAY_PRESET.minWidth,
    mode === 'prompt' ? PROMPT_OVERLAY_MIN_SIZE.height : OVERLAY_PRESET.minHeight,
  );
  const bounds = mode === 'focus' ? getFocusOverlayBounds() : getNormalOverlayBounds(mode);
  overlayWindow.setBounds(bounds, false);
}

function currentOverlayMode() {
  return lastOverlayState?.mode || (lastOverlayState?.showBg === false ? 'prompt' : 'glass');
}

function persistOverlayPosition(force = false, modeAtSchedule = null) {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  const mode = currentOverlayMode();
  if (mode === 'focus') return;
  // 180ms 延迟期间若已切换显示方式，旧事件不能再写到新模式的槽位。
  if (modeAtSchedule && mode !== modeAtSchedule) return;
  // fuse 屏蔽窗口 resize/moved 事件在程序化 setBounds 后 500ms 内的频繁写盘;
  // force=true 用于程序化设尺寸后的显式落盘 (来自 resize-overlay-window IPC), 绕过 fuse。
  if (!force && Date.now() < overlayAutoResizeUntil) return;
  const bounds = overlayWindow.getBounds();
  const saved = loadOverlayWindowState();
  const record = { x: bounds.x, y: bounds.y, w: bounds.width, h: bounds.height };
  if (mode === 'glass') {
    saved.glassPosition = record;
  } else {
    saved.position = record;
  }
  saveOverlayWindowState(saved);
}

function schedulePersistOverlayPosition(force = false) {
  if (overlayPositionSaveTimer) clearTimeout(overlayPositionSaveTimer);
  const scheduledForce = force;
  const scheduledMode = currentOverlayMode();
  overlayPositionSaveTimer = setTimeout(() => {
    overlayPositionSaveTimer = null;
    persistOverlayPosition(scheduledForce, scheduledMode);
  }, 180);
}

function createTrayIcon() {
  const size = 16;
  const canvas = nativeImage.createFromBuffer(
    Buffer.alloc(size * size * 4, 0),
    { width: size, height: size }
  );
  return canvas;
}

function createStartupWindow() {
  if (startupWindow && !startupWindow.isDestroyed()) return startupWindow;
  const splash = new BrowserWindow({
    width: 420,
    height: 220,
    frame: false,
    resizable: false,
    movable: false,
    show: false,
    center: true,
    skipTaskbar: false,
    backgroundColor: '#0f1115',
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  startupWindow = splash;
  splash.once('ready-to-show', () => {
    if (!splash.isDestroyed()) splash.show();
  });
  splash.on('closed', () => {
    if (startupWindow === splash) startupWindow = null;
  });
  splash.on('close', (event) => {
    if (startupInProgress && !isQuitting && !splash._closing) event.preventDefault();
  });
  splash.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`
    <!doctype html><meta charset="utf-8"><style>
      html,body{margin:0;width:100%;height:100%;background:#0f1115;color:#e2e8f0;font:16px system-ui,sans-serif}
      body{display:grid;place-items:center;text-align:center}
      p{margin:0}small{display:block;margin-top:10px;color:#94a3b8;font-size:12px}
    </style><main><p>${APP_DISPLAY_NAME}</p><small>正在启动后台服务…</small></main>
  `)}`).catch(() => {});
  return splash;
}

function closeStartupWindow() {
  const splash = startupWindow;
  startupWindow = null;
  if (!splash || splash.isDestroyed()) return;
  splash._closing = true;
  try {
    splash.close();
  } catch {
    if (!splash.isDestroyed()) splash.destroy();
  }
}

// 启动失败统一走这里：给用户一句可执行的提示，然后安全退出。
function failStartup(reason) {
  console.error('Failed to start backend:', reason);
  if (startupReveal) {
    startupReveal.cancel();
    startupReveal = null;
  }
  closeStartupWindow();
  startupInProgress = false;
  // 启动失败可能发生在主窗创建之前；此时也必须让用户看到可理解的提示。
  // 固定文案，不拼接原始错误，避免泄露路径/令牌等细节。
  const { dialog } = require('electron');
  dialog.showErrorBox(
    '应用无法启动',
    '后台服务没能正常启动。\n\n' +
      '请退出应用后重新打开；若问题持续，可能是端口被占用或安全软件拦截，' +
      '请关闭占用端口的程序或重启电脑后再试。',
  );
  isQuitting = true;
  backend.beginShutdown();
  backend.shutdown().finally(() => app.quit());
}

function startPythonBackend() {
  const packagedExecutable =
    RUNTIME_PATHS.backendExecutable && fs.existsSync(RUNTIME_PATHS.backendExecutable);
  const command = packagedExecutable
    ? RUNTIME_PATHS.backendExecutable
    : process.platform === 'win32' ? 'python' : 'python3';
  const args = packagedExecutable
    ? []
    : backend.buildDevArgs({ startScript: RUNTIME_PATHS.startScript, port: PORT });
  const launchId = backend.newLaunchId();

  const child = spawn(command, args, backend.buildSpawnOptions({
    cwd: ROOT,
    env: buildBackendEnvironment(RUNTIME_PATHS, {
      ...process.env,
      PORT: String(PORT),
      IA_BACKEND_LAUNCH_ID: launchId,
    }, { lanAccessEnabled }),
  }));
  backend.attach(child, { launchId });

  // 就绪只认这个 child 自己 stdout 上的 launchId 标记；
  // 端口上另有程序应答 /api/options 不能说明是我们的后端。
  relayChildOutput(child.stdout, process.stdout, '[py] ', {
    onLine: (line) => { backend.acceptMarker(child, line); },
  });
  relayChildOutput(child.stderr, process.stderr, '[py] ');

  backend.onUnexpectedExit(() => {
    if (!isQuitting) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        const { dialog } = require('electron');
        dialog.showErrorBox(
          '后台服务已停止',
          '应用的后台服务意外停止，界面可能无法正常使用。\n\n' +
            '建议：退出应用后重新打开。若问题持续，请检查安全软件是否拦截了本程序，或重启电脑后再试。',
        );
      }
      app.quit();
    }
  });

  return backend.waitForReady();
}

function createWindow() {
  const isWindows = process.platform === 'win32';
  const preheat = isWindows ? getMainWindowPreheatPosition(1200, 800) : null;
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    // Windows: 首帧先在屏幕外合成, 避免启动瞬间那一帧框被录屏抓到
    ...(preheat ? { x: preheat.x, y: preheat.y } : {}),
    minWidth: 800,
    minHeight: 500,
    title: APP_DISPLAY_NAME,
    icon: path.join(__dirname, 'icon.png'),
    frame: false,
    show: false,
    backgroundColor: '#0f1115',
    // Windows 下不在任务栏显示，只在托盘
    skipTaskbar: isWindows,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow._contentProtection = true;
  mainWindow._preheatPending = Boolean(preheat);
  applyMainWindowProtection(mainWindow);

  // show 之后多补几次保护位：覆盖 DWM 从隐藏到可见的属性同步窗口。
  // 幂等，且尊重用户手动关闭（applyMainWindowProtection 内部判断）。
  mainWindow.on('show', () => {
    applyMainWindowProtection(mainWindow);
    // 预热阶段窗口故意在屏外，别急着拉回来；其余任何 show 都要保证可见。
    if (!mainWindow._preheatPending) recenterWindowIfOffscreen(mainWindow);
    setTimeout(() => applyMainWindowProtection(mainWindow), 50);
    setTimeout(() => applyMainWindowProtection(mainWindow), 300);
  });

  // 首帧闸门：启动完成前暂存的显示请求，待主窗安全可见后一次性放行。
  const openRevealGate = () => {
    bootstrapGate.open();
    bootstrapGate.requestPending();
  };

  const loadMainWindow = () => {
    const loading = mainWindow.loadURL(SERVER_URL);
    if (!loading || typeof loading.catch !== 'function') return loading;
    return loading.catch((error) => {
      if (startupReveal) startupReveal.fail(error && error.message ? error.message : String(error));
    });
  };

  startupReveal = createStartupReveal({
    isWindows: () => isWindows,
    isQuitting: () => isQuitting,
    getMainWindow: () => mainWindow,
    closeSplash: closeStartupWindow,
    revealMain: () => revealMainWindowNow(),
    openRevealGate,
    failStartup,
    prepareWindowsReveal: (win) => {
      // 屏外预热：先在不可见区域 showInactive，让 DWM 在受保护状态下建立首帧合成层
      applyMainWindowProtection(win);
      win.showInactive();
    },
    setStartupInProgress: (value) => {
      startupInProgress = value;
    },
  });
  startupReveal.arm();

  // 仅当版本或前端构建指纹变化时清缓存：每次启动都清会丢掉
  // V8 code cache 与 HTTP 缓存，明显拖慢首屏。
  const cacheStatePath = path.join(app.getPath('userData'), WEB_CACHE_STAMP);
  const cacheFingerprint = computeBuildFingerprint(RUNTIME_PATHS.frontendDist);
  if (shouldClearWebCache({ version: app.getVersion(), fingerprint: cacheFingerprint, statePath: cacheStatePath })) {
    mainWindow.webContents.session.clearCache()
      .then(() => recordWebCacheStamp({ version: app.getVersion(), fingerprint: cacheFingerprint, statePath: cacheStatePath }))
      .catch(() => {})
      .then(loadMainWindow);
  } else {
    loadMainWindow();
  }

  mainWindow.webContents.on('did-finish-load', () => {
    const t = JSON.stringify(APP_DISPLAY_NAME);
    mainWindow.webContents.executeJavaScript(`document.title = ${t}`).catch(() => {});
    mainWindow.setTitle(APP_DISPLAY_NAME);
    // 首屏之后再预热悬浮窗、清理更新残留，避免和主窗加载抢资源。
    scheduleOverlayPrewarm();
    scheduleUpdateCleanup();
  });

  mainWindow.once('ready-to-show', () => {
    if (startupReveal) startupReveal.onReadyToShow();
  });

  // Windows 下最小化 = 隐藏到托盘
  mainWindow.on('minimize', (e) => {
    if (process.platform === 'win32') {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  // 关闭按钮 = 真正退出
  mainWindow.on('close', () => {
    isQuitting = true;
    // WM_CLOSE/Alt+F4 只销毁主窗口时 overlay 窗口仍在, window-all-closed 不会触发;
    // 显式走完整退出链（before-quit -> graceful stop -> quit），避免无窗口僵尸进程
    app.quit();
  });
}

function cancelOverlayPrewarm() {
  if (overlayPrewarmTimer) {
    clearTimeout(overlayPrewarmTimer);
    overlayPrewarmTimer = null;
  }
  overlayPrewarmRelease.cancel();
}

function scheduleOverlayPrewarm() {
  if (overlayPrewarmTimer) return;
  overlayPrewarmTimer = setTimeout(() => {
    overlayPrewarmTimer = null;
    if (overlayWindow && !overlayWindow.isDestroyed()) return;
    let lease = null;
    try {
      lease = overlayPrewarmRelease.createLease();
      const win = createOverlayWindow({ prewarmLease: lease });
      if (win && !win.isDestroyed() && !win.isVisible()
        && overlayPrewarmRelease.schedule(win, lease)) {
        return;
      }
      overlayPrewarmRelease.cancel(lease);
    } catch (error) {
      if (lease) overlayPrewarmRelease.cancel(lease);
      console.warn('overlay preheat failed:', error?.message || error);
    }
  }, 1500);
}

function scheduleUpdateCleanup() {
  if (!app.isPackaged || updateCleanupTimer) return;
  updateCleanupTimer = setTimeout(() => {
    updateCleanupTimer = null;
    try {
      const sdkCacheDir = resolveSdkCacheDir({
        resourcesPath: process.resourcesPath,
        appName: app.getName(),
        localAppData: process.env.LOCALAPPDATA,
      });
      cleanupUpdateArtifacts({
        downloadsDir: path.join(app.getPath('userData'), 'updates'),
        sdkCacheDir,
        currentVersion: app.getVersion(),
      })
        .then((result) => {
          if (result.removed.length > 0) {
            console.log(`update cleanup removed ${result.removed.length} stale file(s)`);
          }
        })
        .catch(() => {});
    } catch {
      /* 清理失败绝不影响启动 */
    }
  }, 5000);
}

function createOverlayWindow() {
  const { prewarmLease = null } = arguments[0] || {};
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    if (prewarmLease) overlayPrewarmRelease.cancel(prewarmLease);
    return overlayWindow;
  }

  const initialMode = lastOverlayState?.mode || (lastOverlayState?.showBg === false ? 'prompt' : 'glass');
  const initialBounds = initialMode === 'focus' ? getFocusOverlayBounds() : getNormalOverlayBounds(initialMode);

  // 透明浮窗: 视觉上能看到桌面, 需要 transparent: true + alpha=0 背景.
  // 注意: setContentProtection 在 macOS 的透明窗口上只是 best effort,
  // 对部分截图路径 (尤其是 ScreenCaptureKit) 可能无效; 这是 OS 级限制.
  const win = overlayWindow = new BrowserWindow({
    width: initialBounds.width,
    height: initialBounds.height,
    x: initialBounds.x,
    y: initialBounds.y,
    minWidth: OVERLAY_PRESET.minWidth,
    minHeight: OVERLAY_PRESET.minHeight,
    ...createOverlayChromeOptions(process.platform, OVERLAY_PRESET.resizable),
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hiddenInMissionControl: true,
    show: false,
    autoHideMenuBar: true,
    roundedCorners: true,
    // 标题栏对悬浮窗不可见，但窗口枚举（EnumWindows / GetWindowText）读得到：
    // 留空，不要写产品名。页面 <title> 的覆盖由下方 page-title-updated 阻断。
    title: '',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  // 悬浮窗加载的是 frontend/index.html（?overlay=1），页面 <title> 会经
  // page-title-updated 把窗口标题改回产品名 —— Electron 默认行为。必须在 loadURL
  // 之前阻断，否则 title: '' 只在首帧生效，枚举时仍是产品名。
  overlayWindow.on('page-title-updated', (event) => event.preventDefault());

  // Content protection 必须尽早调用 —— 等到 ready-to-show 时,
  // 窗口可能已经被 window server 登记过一次, 导致 NSWindowSharingNone 漏掉初始帧
  applyOverlayVisuals(overlayWindow);
  overlayWindow.setAlwaysOnTop(true, 'screen-saver', FRONT_REASSERT_LEVEL);
  overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  if (process.platform === 'darwin') {
    // macOS: NSWindowCollectionBehaviorCanJoinAllSpaces + Transient
    // 让窗口不进入 Cmd+Tab, Mission Control, Exposé, 以及 CGWindowList
    try {
      overlayWindow.setHiddenInMissionControl(true);
    } catch { /* older electron */ }
  }

  win._overlayReady = false;
  if (prewarmLease) overlayPrewarmRelease.attach(win, prewarmLease);

  overlayWindow.once('ready-to-show', () => {
    if (overlayWindow !== win || win.isDestroyed()) return;
    applyOverlayVisuals(win);
    win.setFocusable(false);
    win.setAlwaysOnTop(true, 'screen-saver', FRONT_REASSERT_LEVEL);
  });
  // reload / 重新导航是生命周期转换：先关闭穿透再让新 renderer 接管，避免旧状态残留。
  overlayWindow.webContents.on('did-start-loading', () => {
    if (overlayWindow !== win || win.isDestroyed()) return;
    win._overlayReady = false;
    overlayPassthroughController.setEnabled(false);
    syncOverlayPassthroughMenu();
  });
  overlayWindow.webContents.on('render-process-gone', () => {
    if (overlayWindow !== win || win.isDestroyed()) return;
    // 保留当前穿透状态，托盘复选项仍可恢复；但不能再从这个窗口开启。
    win._overlayReady = false;
    syncOverlayPassthroughMenu();
  });
  win.loadURL(`${SERVER_URL}?overlay=1`);
  overlayWindow.webContents.on('did-finish-load', () => {
    if (overlayWindow !== win || win.isDestroyed()) return;
    applyOverlayVisuals(win);
    win.setFocusable(false);
    if (lastOverlayState) {
      win.webContents.send('overlay-state', lastOverlayState);
    }
    setTimeout(() => {
      if (overlayWindow !== win || win.isDestroyed()) return;
      win._overlayReady = true;
      syncOverlayPassthroughMenu();
      // 重新加载/首次就绪后恢复用户的穿透偏好，且不写入偏好本身。
      applyOverlayPassthroughPreference();
      if (consumePendingOverlayShow(win, lastOverlayState?.visible)) {
        showOverlayWindow();
      }
    }, process.platform === 'win32' ? 120 : 0);
  });
  overlayWindow.on('show', () => {
    if (overlayWindow !== win || win.isDestroyed()) return;
    applyOverlayVisuals(win);
    win.setFocusable(false);
  });

  overlayWindow.on('closed', () => {
    // 窗口已销毁后不再碰 native；同时清理瞬态状态和恢复键所有权。
    if (overlayWindow !== win) return;
    overlayPrewarmRelease.cancel();
    shortcutRegistry.unregister('toggleOverlayPassthrough');
    overlayWindow = null;
    overlayPassthroughController.setEnabled(false);
    // 销毁属于明确生命周期转换：同步清 visible 与作用域，避免主窗继续以为悬浮窗可见。
    if (lastOverlayState?.visible) {
      sendOverlayState({ ...lastOverlayState, visible: false });
      syncFocusOverlayShortcuts();
    } else {
      syncOverlayPassthroughMenu();
    }
    _overlayDragging = false;
    if (_blurTimer) { clearTimeout(_blurTimer); _blurTimer = null; }
    overlayTopmostWatchdog.stop();
  });
  overlayWindow.on('moved', () => {
    if (overlayWindow === win) schedulePersistOverlayPosition();
  });
  win.on('resize', () => {
    if (overlayWindow === win) schedulePersistOverlayPosition();
  });
  win.on('focus', () => {
    if (overlayWindow !== win) return;
    if (_blurTimer) clearTimeout(_blurTimer);
    _blurTimer = setTimeout(() => {
      _blurTimer = null;
      if (!_overlayDragging && overlayWindow === win && !win.isDestroyed()) {
        win.blur();
      }
    }, 150);
  });

  return overlayWindow;
}

function sendOverlayState(payload) {
  // 从隐藏到可见或切换显示方式时重新落实穿透偏好；普通状态更新（宽度/文字）不重复触发。
  const previous = lastOverlayState;
  const becameVisible = Boolean(payload?.visible) && !previous?.visible;
  const modeChanged = Boolean(payload?.visible && previous?.visible
    && payload?.mode && previous?.mode && payload.mode !== previous.mode);
  lastOverlayState = payload;
  syncOverlayPassthroughMenu();
  if (becameVisible || modeChanged) applyOverlayPassthroughPreference();
  [mainWindow, overlayWindow].forEach((win) => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send('overlay-state', payload);
  });
}

function sendShortcutsState() {
  syncOverlayPassthroughMenu();
  [mainWindow, overlayWindow].forEach((win) => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send('shortcuts-state', shortcuts);
  });
}

function showOverlayWindow() {
  cancelOverlayPrewarm();
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  // 穿透恢复失败的窗口不可复用：仍在穿透时 show 出来只会吞掉用户点击。
  if (overlayWindow._overlayInputFaulted) {
    notifyDesktopToast('悬浮窗当前无法恢复鼠标交互，请重新打开悬浮窗。', 'error');
    return;
  }
  if (!lastOverlayState?.visible) {
    overlayWindow._pendingShow = false;
    overlayWindow.hide();
    syncOverlayTopmostWatchdog();
    return;
  }
  if (!overlayWindow._overlayReady) {
    overlayWindow._pendingShow = true;
    return;
  }
  applyOverlayModeBounds();
  overlayWindow.setFocusable(false);
  // 先落实保护位再 show，避免 show 那一帧处于未受保护状态
  applyOverlayVisuals(overlayWindow);
  // 先落实穿透再 show，避免第一帧抢到鼠标；showInactive 本身不抢焦点。
  applyOverlayPassthroughPreference();
  if (process.platform === 'darwin' || process.platform === 'win32') {
    overlayWindow.showInactive();
  } else {
    overlayWindow.show();
  }
  // show 之后再补一次，覆盖 DWM 首次合成的属性同步窗口
  applyOverlayVisuals(overlayWindow);
  syncOverlayTopmostWatchdog();
}

function toggleWindow() {
  if (!mainWindow) return;
  if (mainWindow.isVisible()) {
    mainWindow.hide();
  } else {
    revealMainWindow();
  }
}

function notifyMainWindow(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function notifyDesktopToast(message, level = 'info') {
  if (!message) return;
  notifyMainWindow('desktop-toast', { message: String(message), level });
}

function notifyConfigUpdated(config) {
  if (config && typeof config === 'object') {
    refreshMultiScreenIdleSecCache(config);
    notifyMainWindow('config-updated', config);
  }
}

function backendRequest(method, pathname, body) {
  return new Promise((resolve, reject) => {
    const options = { method };
    if (body !== undefined) {
      options.headers = {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      };
    }
    const req = http.request(`${SERVER_URL}${pathname}`, options, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
          if (!raw) { resolve(method === 'POST' ? { ok: true } : {}); return; }
          try { resolve(JSON.parse(raw)); } catch { resolve(method === 'POST' ? { ok: true } : {}); }
          return;
        }
        reject(new Error(raw || res.statusMessage || `HTTP ${res.statusCode}`));
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function postBackend(pathname, body = '{}') {
  return backendRequest('POST', pathname, body);
}

function getBackend(pathname) {
  return backendRequest('GET', pathname);
}

// multi_screen_capture_idle_sec 只在设置保存时变化：缓存标量，config-updated 时刷新，
// 避免每次多屏截图都发一次 /api/config 往返。
let _multiScreenIdleSecMs = null;

function refreshMultiScreenIdleSecCache(cfg) {
  const sec = Number(cfg?.multi_screen_capture_idle_sec ?? 10);
  _multiScreenIdleSecMs = Math.max(1, Math.min(60, Number.isFinite(sec) ? sec : 10)) * 1000;
}

async function getMultiScreenIdleMs() {
  if (_multiScreenIdleSecMs !== null) return _multiScreenIdleSecMs;
  try {
    const cfg = await getBackend('/api/config');
    refreshMultiScreenIdleSecCache(cfg);
  } catch {
    _multiScreenIdleSecMs = 10000;
  }
  return _multiScreenIdleSecMs;
}

const multiServerScreenBatch = createMultiScreenBatch({
  submitImages: (images) => (
    postBackend('/api/ask-from-server-screens', JSON.stringify({ images }))
  ),
  onError: (error) => {
    console.error('flushMultiServerScreenBatch failed:', error);
    notifyDesktopToast(error?.message || '多图截图提交失败', 'error');
  },
});

async function addMultiServerScreenShot() {
  try {
    const res = await postBackend('/api/capture-server-screen');
    if (!res?.image) throw new Error('capture response missing image');
    const idleMs = await getMultiScreenIdleMs();
    multiServerScreenBatch.add(res.image, idleMs);
  } catch (error) {
    console.error('addMultiServerScreenShot failed:', error);
    notifyDesktopToast(error?.message || '多图截图捕获失败', 'error');
  }
}

function applyTrayIconMode(mode) {
  trayIconMode = mode;
  saveTrayIconMode(app.getPath('userData'), trayIconMode);
  if (tray) {
    tray.setImage(createTrayIconImage(nativeImage, {
      mode: trayIconMode,
      iconPath: path.join(__dirname, 'tray-icon.png'),
      disguiseDir: path.join(__dirname, 'assets', 'tray'),
    }));
  }
}

function createTray() {
  const iconPath = path.join(__dirname, 'tray-icon.png');
  trayIconMode = loadTrayIconMode(app.getPath('userData'));
  const icon = createTrayIconImage(nativeImage, {
    mode: trayIconMode,
    iconPath,
    disguiseDir: path.join(__dirname, 'assets', 'tray'),
  });

  tray = new Tray(icon);
  tray.setToolTip(APP_DISPLAY_NAME);

  const contextMenu = Menu.buildFromTemplate([
    { label: '显示窗口', click: () => revealMainWindow() },
    { label: '隐藏到托盘', click: () => toggleWindow() },
    { type: 'separator' },
    {
      label: '窗口置顶',
      type: 'checkbox',
      checked: false,
      click: (menuItem) => {
        mainWindow?.setAlwaysOnTop(menuItem.checked, 'floating');
      },
    },
    {
      label: '屏幕共享隐身',
      type: 'checkbox',
      checked: mainWindow?._contentProtection !== false,
      click: (menuItem) => {
        setMainWindowContentProtection(menuItem.checked);
      },
    },
    {
      // 托盘图标三态：隐身（全透明）/ 伪装（内置无害图标随机）/ 显示真实图标，持久化到 tray-icon.json。
      label: '托盘图标',
      submenu: [
        {
          label: '隐身',
          type: 'radio',
          checked: trayIconMode === 'hidden',
          click: () => applyTrayIconMode('hidden'),
        },
        {
          label: '伪装',
          type: 'radio',
          checked: trayIconMode === 'disguise',
          click: () => applyTrayIconMode('disguise'),
        },
        {
          label: '显示',
          type: 'radio',
          checked: trayIconMode === 'visible',
          click: () => applyTrayIconMode('visible'),
        },
      ],
    },
    {
      label: '悬浮窗鼠标穿透',
      type: 'checkbox',
      checked: false,
      enabled: false,
      click: (menuItem) => {
        overlayPassthroughController.setEnabled(menuItem.checked, { persist: true });
        syncOverlayPassthroughMenu();
      },
    },
    { type: 'separator' },
    { label: '退出', click: () => { isQuitting = true; app.quit(); } },
  ]);

  trayProtectionItem = contextMenu.items.find((item) => item.label === '屏幕共享隐身') || null;
  if (trayProtectionItem) trayProtectionItem.checked = mainWindow?._contentProtection !== false;
  trayPassthroughItem = contextMenu.items.find((item) => item.label === '悬浮窗鼠标穿透') || null;
  syncOverlayPassthroughMenu();

  tray.setContextMenu(contextMenu);
  tray.on('click', () => revealMainWindow());
  // Windows 双击托盘图标也能显示
  tray.on('double-click', () => revealMainWindow());
}

function isFocusOverlayActive() {
  const mode = lastOverlayState?.mode || (lastOverlayState?.showBg === false ? 'prompt' : 'glass');
  return Boolean(lastOverlayState?.visible) && mode === 'focus';
}

function isOverlayShortcutActive(action) {
  if (FOCUS_OVERLAY_SHORTCUT_ACTIONS.has(action)) return isFocusOverlayActive();
  if (VISIBLE_OVERLAY_SHORTCUT_ACTIONS.has(action)) return Boolean(lastOverlayState?.visible);
  // Non-overlay shortcuts are intentionally global and should stay registered.
  return true;
}

// 快捷键注册的所有权唯一来源：只注销本动作真正注册成功的键，绝不按配置字符串 unregister。
shortcutRegistry = createShortcutRegistry(globalShortcut);

function registerManagedShortcut(shortcut, state = shortcuts) {
  const callback = shortcutCallbacks[shortcut.action];
  if (!callback) {
    shortcut.status = ShortcutStatus.Available;
    return false;
  }
  const conflicts = Object.values(state).filter((other) => (
    other.action !== shortcut.action && other.key === shortcut.key
  ));
  const prioritizedConflict = conflicts.find((other) => (
    LEGACY_SHORTCUT_ACTIONS.has(other.action) && !LEGACY_SHORTCUT_ACTIONS.has(shortcut.action)
  )) ?? conflicts.find((other) => (
    LEGACY_SHORTCUT_ACTIONS.has(other.action) === LEGACY_SHORTCUT_ACTIONS.has(shortcut.action)
    && Object.keys(state).indexOf(other.action) < Object.keys(state).indexOf(shortcut.action)
  ));
  if (prioritizedConflict) {
    shortcutRegistry.unregister(shortcut.action);
    shortcut.status = ShortcutStatus.Failed;
    shortcut.conflict = prioritizedConflict.action;
    return false;
  }
  delete shortcut.conflict;
  if (!isOverlayShortcutActive(shortcut.action)) {
    shortcutRegistry.unregister(shortcut.action);
    shortcut.status = ShortcutStatus.Available;
    return true;
  }
  if (shortcutRegistry.register(shortcut.action, shortcut.key, callback)) {
    shortcut.status = ShortcutStatus.Registered;
    return true;
  }
  shortcut.status = ShortcutStatus.Failed;
  return false;
}

function registerShortcuts() {
  shortcuts = loadShortcutConfig(app);
  Object.values(shortcuts).forEach((shortcut) => registerManagedShortcut(shortcut));
  syncFocusOverlayShortcuts();
  syncOverlayPassthroughMenu();
}

function unregisterShortcut(action) {
  const shortcut = shortcuts[action];
  if (!shortcut) return;
  shortcutRegistry.unregister(action);
  if (shortcut.conflict) {
    shortcut.status = ShortcutStatus.Failed;
  } else {
    shortcut.status = ShortcutStatus.Available;
  }
}

function unregisterAllManagedShortcuts() {
  const result = overlayPassthroughController.setEnabled(false);
  // native 恢复/销毁都失败时不能释放唯一恢复键。
  if (!result.ok && result.enabled) return false;
  shortcutRegistry.unregisterAll();
  return true;
}

function syncFocusOverlayShortcuts() {
  for (const action of [...FOCUS_OVERLAY_SHORTCUT_ACTIONS, ...VISIBLE_OVERLAY_SHORTCUT_ACTIONS]) {
    const shortcut = shortcuts[action];
    if (!shortcut) continue;
    if (action === 'toggleOverlayPassthrough' && overlayPassthroughController.isEnabled()) {
      // 不可恢复的窗口仍需保留唯一恢复键，禁止 scope 注销。
      continue;
    }
    registerManagedShortcut(shortcut);
  }
  sendShortcutsState();
}

function registerShortcutSet(nextShortcuts) {
  const validation = validateShortcutMap(nextShortcuts, shortcuts);
  if (!validation.ok) {
    return { ok: false, error: validation.error, shortcuts };
  }

  const prevShortcuts = shortcuts;
  if (!unregisterAllManagedShortcuts()) {
    return { ok: false, error: '悬浮窗鼠标恢复失败，无法更换恢复键', shortcuts };
  }

  const nextState = JSON.parse(JSON.stringify(nextShortcuts));
  let failedKey = null;
  for (const shortcut of Object.values(nextState)) {
    const registered = registerManagedShortcut(shortcut, nextState);
    if (!registered && !shortcut.conflict) {
      failedKey = shortcut.key;
      break;
    }
  }

  if (failedKey) {
    shortcutRegistry.unregisterAll();
    shortcuts = prevShortcuts;
    Object.values(shortcuts).forEach((shortcut) => {
      registerManagedShortcut(shortcut);
    });
    sendShortcutsState();
    return { ok: false, error: `快捷键注册失败：${failedKey}`, shortcuts };
  }

  shortcuts = nextState;
  syncFocusOverlayShortcuts();
  saveShortcutConfig(app, shortcuts);
  return { ok: true, shortcuts };
}

const shortcutCallbacks = {
  hideOrShowWindow: () => toggleWindow(),
  hardClearSession: async () => {
    try {
      await postBackend('/api/clear');
    } catch (error) {
      console.error('hardClearSession failed:', error);
    }
  },
  askFromServerScreen: async () => {
    try {
      await postBackend('/api/ask-from-server-screen');
      notifyDesktopToast('已提交服务端截图审题，请在答案区查看', 'success');
    } catch (error) {
      console.error('askFromServerScreen failed:', error);
      notifyDesktopToast(error?.message || '服务端截图审题失败', 'error');
    }
  },
  askScreenForceThink: async () => {
    try {
      await postBackend('/api/ask-from-server-screen', JSON.stringify({ override_think_mode: true }));
      notifyDesktopToast('已提交强制思考截图审题', 'success');
    } catch (error) {
      console.error('askScreenForceThink failed:', error);
      notifyDesktopToast(error?.message || '强制思考截图失败', 'error');
    }
  },
  askScreenForceNoThink: async () => {
    try {
      await postBackend('/api/ask-from-server-screen', JSON.stringify({ override_think_mode: false }));
      notifyDesktopToast('已提交强制非思考截图审题', 'success');
    } catch (error) {
      console.error('askScreenForceNoThink failed:', error);
      notifyDesktopToast(error?.message || '强制非思考截图失败', 'error');
    }
  },
  toggleThinkMode: async () => {
    try {
      const cfg = await getBackend('/api/config');
      let nextPayload;
      let toastMsg;
      if (cfg?.written_exam_mode) {
        const next = !Boolean(cfg.written_exam_think);
        nextPayload = await postBackend('/api/config', JSON.stringify({
          written_exam_think: next,
        }));
        toastMsg = next ? '笔试思考模式已开启' : '笔试思考模式已关闭';
      } else {
        const next = !Boolean(cfg?.think_mode);
        nextPayload = await postBackend('/api/config', JSON.stringify({
          think_mode: next,
          think_effort: next ? 'xhigh' : 'off',
        }));
        toastMsg = next ? '全局思考模式已开启' : '全局思考模式已关闭';
      }
      notifyConfigUpdated(nextPayload);
      notifyDesktopToast(toastMsg, 'success');
    } catch (error) {
      console.error('toggleThinkMode failed:', error);
      notifyDesktopToast(error?.message || '切换思考模式失败', 'error');
    }
  },
  cancelAnswer: async () => {
    try {
      await postBackend('/api/ask/cancel');
    } catch (error) {
      console.error('cancelAnswer failed:', error);
    }
  },
  cycleOverlayOpacity: () => {
    // Electron may repeat a global shortcut while the key is held; debounce
    // so one press advances the opacity cycle by one step.
    if (Date.now() < overlayOpacityBlockedUntil) return;
    overlayOpacityBlockedUntil = Date.now() + 250;
    notifyMainWindow('cycle-overlay-opacity');
  },
  addMultiServerScreenShot,
  toggleInterviewOverlay: () => {
    // Electron may repeat a global shortcut while the key is held. Debounce
    // the toggle so one physical press cannot hide and immediately re-show it.
    if (Date.now() < overlayToggleBlockedUntil) return;
    overlayToggleBlockedUntil = Date.now() + 350;
    const nextVisible = !Boolean(lastOverlayState.visible);
    if (!nextVisible) {
      const result = overlayPassthroughController.setEnabled(false);
      if (!result.ok && result.enabled) return;
      // 关闭恢复失败但已销毁窗口：必须把主窗还给用户，不能只留一条 toast。
      if (!result.ok && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow._hiddenByOverlay = false;
        revealMainWindow();
      }
    }
    const nextState = {
      ...lastOverlayState,
      initialized: true,
      enabled: nextVisible || lastOverlayState.enabled,
      visible: nextVisible,
    };
    sendOverlayState(nextState);
    syncFocusOverlayShortcuts();

    if (nextVisible) {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
        mainWindow._hiddenByOverlay = true;
        mainWindow.hide();
      }
      createOverlayWindow();
      showOverlayWindow();
    } else {
      // 快捷键仅切换 overlay 可见性, 主窗口保持原状 (用户可通过 Cmd+B 或托盘唤回).
      // 只有 ControlBar 的 "结束面试" 按钮会走 sync-overlay-window IPC 恢复主窗口.
      if (overlayWindow && !overlayWindow.isDestroyed()) {
        overlayWindow._pendingShow = false;
        overlayWindow.hide();
        syncOverlayTopmostWatchdog();
      }
    }
  },
  moveOverlayToMouse: () => {
    if (!overlayWindow || overlayWindow.isDestroyed()) return;
    const cursor = screen.getCursorScreenPoint();
    const offsetX = 20;
    const offsetY = 20;
    const nextX = Math.round(cursor.x - offsetX);
    const nextY = Math.round(cursor.y - offsetY);
    overlayWindow.setPosition(nextX, nextY);
    schedulePersistOverlayPosition();
  },
  focusPrevTab: () => overlayCommands.sendFocusTab('prev'),
  focusNextTab: () => overlayCommands.sendFocusTab('next'),
  overlayPrevQuestion: () => overlayCommands.sendQuestion('prev'),
  overlayNextQuestion: () => overlayCommands.sendQuestion('next'),
  overlayScrollPrevAnswer: () => overlayCommands.sendScroll('answer', 'up'),
  overlayScrollNextAnswer: () => overlayCommands.sendScroll('answer', 'down'),
  overlayScrollPrevQuestion: () => overlayCommands.sendScroll('question', 'up'),
  overlayScrollNextQuestion: () => overlayCommands.sendScroll('question', 'down'),
  toggleOverlayPassthrough: () => {
    overlayPassthroughController.setEnabled(!overlayPassthroughController.isEnabled(), { persist: true });
  },
};

ipcMain.handle('hide-window', () => mainWindow?.hide());
ipcMain.handle('minimize-window', () => mainWindow?.minimize());
ipcMain.handle('quit-app', () => { isQuitting = true; app.quit(); });

// 剪切板监听：仅在渲染进程显式开启时轮询，文本只发给主窗口，不落盘。
let clipboardWatcher = null;
function getClipboardWatcher() {
  if (!clipboardWatcher) {
    clipboardWatcher = createClipboardWatcher({
      readText: () => clipboard.readText(),
      onText: (payload) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('clipboard:text', payload);
        }
      },
    });
  }
  return clipboardWatcher;
}

ipcMain.handle('set-clipboard-watch', (_event, enabled) => {
  const watcher = getClipboardWatcher();
  if (enabled) watcher.start();
  else watcher.stop();
  return { enabled: watcher.isEnabled() };
});

ipcMain.handle('get-lan-access', () => ({ enabled: lanAccessEnabled }));

ipcMain.handle('set-lan-access', (_event, enabled) => {
  const next = Boolean(enabled);
  const saved = saveLanAccessEnabled(app.getPath('userData'), next);
  if (!saved) {
    return { enabled: lanAccessEnabled, restartRequired: false, saved: false };
  }
  lanAccessEnabled = next;
  return { enabled: lanAccessEnabled, restartRequired: true, saved: true };
});

// ── 更新模块（新增，旁路）───────────────────────────────────────
// 检查 GitHub Releases → 提示 → 下载 → 静默安装。纯增量，不影响启动/悬浮窗等原有逻辑。
const UPDATER_UPDATE_URL = 'https://api.github.com/repos/Checkzsy/interview-assistant/releases/latest';
let updateController = null;
function buildUpdateController() {
  if (updateController) return updateController;
  const downloadsDir = path.join(app.getPath('userData'), 'updates');
  // SDK 在未打包（npm run dev）或缺少 app-update.yml 时会拒绝检查，控制器随后
  // 退回 GitHub API + 摘要校验；安装入口始终是本文件里的 launchInstaller。
  let sdkUpdater = null;
  try {
    if (app.isPackaged) sdkUpdater = require('electron-updater').autoUpdater;
  } catch (error) {
    // bootstrap 已把 console 换成脱敏出口，SDK logger 与这里共用同一出口。
    console.warn('update SDK unavailable, falling back to release API', error && error.message);
  }
  const controller = createUpdateController({
    currentVersion: app.getVersion(),
    downloadsDir,
    apiUrl: UPDATER_UPDATE_URL,
    checkDelayMs: 0,
    timeoutMs: 60000,
    sdkUpdater,
  });
  controller.onEmit((channel, payload) => {
    const win = mainWindow || overlayWindow;
    if (win && !win.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  });
  controller.onApplyAndQuit(() => {
    // 必须在同步入口置位，不能放进 .then()：后端进程结束时 'close' 可能与本轮同步事件
    // 同批到达（此时 'exit' 已同步发出、resolve 了 gracefulStopPython 的 promise），
    // 而微任务要等当前同步栈退出才执行，'close' 处理器便会读到 isQuitting === false，
    // 误报「后台服务已停止」。置位提前后两种时序都安全。
    isQuitting = true;
    gracefulStopPython().finally(() => {
      app.quit();
    });
  });
  updateController = controller;
  return controller;
}
ipcMain.handle('updater:get-state', () => (buildUpdateController() ).serialize());
ipcMain.handle('updater:check', () => buildUpdateController().check());
ipcMain.handle('updater:download', () => buildUpdateController().download());
ipcMain.handle('updater:install', async (_event, options) => {
  const result = await buildUpdateController().install(options);
  return result;
});

// 只允许打开本仓库的发布页面，避免渲染进程把任意 URL 交给系统浏览器。
const EXTERNAL_URL_ALLOWLIST = [/^https:\/\/github\.com\/Checkzsy\/interview-assistant(\/|$)/];
ipcMain.handle('open-external', (_event, url) => {
  const target = typeof url === 'string' ? url : '';
  if (!EXTERNAL_URL_ALLOWLIST.some((pattern) => pattern.test(target))) {
    return { ok: false, error: 'blocked url' };
  }
  shell.openExternal(target);
  return { ok: true };
});

ipcMain.handle('show-window', () => revealMainWindow());
ipcMain.handle('get-shortcuts', () => shortcuts);
ipcMain.handle('update-shortcuts', (_event, updates) => {
  const next = JSON.parse(JSON.stringify(shortcuts));
  for (const update of updates || []) {
    if (!update || typeof update.action !== 'string' || typeof update.key !== 'string') continue;
    if (!next[update.action]) continue;
    next[update.action].key = update.key;
  }
  const result = registerShortcutSet(next);
  if (result.ok) sendShortcutsState();
  return result;
});
ipcMain.handle('reset-shortcuts', () => {
  const defaults = createShortcutState();
  const result = registerShortcutSet(defaults);
  if (result.ok) sendShortcutsState();
  return result;
});
ipcMain.handle('toggle-always-on-top', () => {
  if (!mainWindow) return false;
  const next = !mainWindow.isAlwaysOnTop();
  mainWindow.setAlwaysOnTop(next, 'floating');
  return next;
});
ipcMain.handle('toggle-content-protection', () => {
  if (!mainWindow) return true;
  const isProtected = mainWindow._contentProtection !== false;
  return setMainWindowContentProtection(!isProtected);
});
ipcMain.handle('set-content-protection', (_event, enabled) => {
  if (!mainWindow) return true;
  return setMainWindowContentProtection(enabled !== false);
});
ipcMain.handle('get-window-state', () => ({
  alwaysOnTop: mainWindow?.isAlwaysOnTop() ?? false,
  contentProtection: mainWindow?._contentProtection !== false,
  visible: mainWindow?.isVisible() ?? false,
  captureCapability: detectCaptureCapability(),
}));
ipcMain.handle('get-capture-capability', () => detectCaptureCapability());
ipcMain.handle('sync-overlay-window', (_event, payload = {}) => {
  const style = {};
  if ('opacity' in payload) {
    const opacity = Number(payload.opacity);
    if (Number.isFinite(opacity)) style.opacity = Math.max(0, Math.min(1, opacity));
  }
  if ('fontSize' in payload) {
    const fontSize = Number(payload.fontSize);
    if (Number.isFinite(fontSize)) style.fontSize = Math.max(10, Math.min(48, Math.round(fontSize)));
  }
  if ('fontColor' in payload && typeof payload.fontColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(payload.fontColor)) {
    style.fontColor = payload.fontColor;
  }
  if ('showBg' in payload && typeof payload.showBg === 'boolean') {
    style.showBg = payload.showBg;
  }
  if ('mode' in payload && ['glass', 'prompt', 'focus'].includes(payload.mode)) {
    style.mode = payload.mode;
    style.showBg = payload.mode !== 'prompt';
  } else if ('showBg' in style && !('mode' in payload)) {
    style.mode = style.showBg ? 'glass' : 'prompt';
  }
  if ('focusWidthPct' in payload) {
    const focusWidthPct = Number(payload.focusWidthPct);
    if (Number.isFinite(focusWidthPct)) style.focusWidthPct = Math.max(50, Math.min(100, Math.round(focusWidthPct)));
  }
  if ('focusHeightPct' in payload) {
    const focusHeightPct = Number(payload.focusHeightPct);
    if (Number.isFinite(focusHeightPct)) style.focusHeightPct = Math.max(35, Math.min(100, Math.round(focusHeightPct)));
  }
  if ('promptMaxWidth' in payload) {
    const promptMaxWidth = Number(payload.promptMaxWidth);
    if (Number.isFinite(promptMaxWidth)) style.promptMaxWidth = Math.max(200, Math.min(PROMPT_OVERLAY_MAX_WIDTH, Math.round(promptMaxWidth)));
  }
  if ('promptAutoFollow' in payload && typeof payload.promptAutoFollow === 'boolean') {
    style.promptAutoFollow = payload.promptAutoFollow;
  }
  if ('maxLines' in payload) {
    const maxLines = Number(payload.maxLines);
    if (Number.isFinite(maxLines)) style.maxLines = Math.max(0, Math.min(50, Math.round(maxLines)));
  }

  const nextEnabled = typeof payload.enabled === 'boolean' ? payload.enabled : Boolean(lastOverlayState.enabled);
  const nextVisible = typeof payload.visible === 'boolean' ? payload.visible : Boolean(lastOverlayState.visible);

  const state = { ...lastOverlayState, ...style, enabled: nextEnabled, visible: nextVisible };
  state.initialized = true;
  const visibleChanged = Boolean(lastOverlayState.visible) !== state.visible;

  // 普通 style/state echo 不重置穿透；只有显式隐藏这一生命周期转换才恢复鼠标。
  if (!state.visible) {
    const result = overlayPassthroughController.setEnabled(false);
    if (!result.ok && result.enabled) {
      return { ok: false, visible: Boolean(lastOverlayState.visible), error: '悬浮窗鼠标恢复失败' };
    }
  }

  // 不要在这里预先赋值 lastOverlayState：sendOverlayState 需要旧值判断
  // “隐藏→可见”和“切换显示方式”，再由它统一写入新状态。
  sendOverlayState(state);
  syncFocusOverlayShortcuts();

  if (visibleChanged) {
    if (state.visible) {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
        mainWindow._hiddenByOverlay = true;
        mainWindow.hide();
      }
    } else {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow._hiddenByOverlay) {
        mainWindow._hiddenByOverlay = false;
        revealMainWindow();
      }
    }
  }

  if (!state.visible) {
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow._pendingShow = false;
      overlayWindow.hide();
      syncOverlayTopmostWatchdog();
    }
    return { ok: true, visible: false };
  }

  if (!overlayWindow || overlayWindow.isDestroyed()) {
    createOverlayWindow();
  }

  showOverlayWindow();
  return { ok: true, visible: true };
});
ipcMain.handle('get-overlay-state', () => lastOverlayState);
ipcMain.handle('resize-overlay-window', (_event, payload = {}) => {
  if (!overlayWindow || overlayWindow.isDestroyed()) return { ok: false };
  const mode = lastOverlayState?.mode || (lastOverlayState?.showBg === false ? 'prompt' : 'glass');
  if (mode !== 'prompt') return { ok: true, skipped: true };

  const bounds = overlayWindow.getBounds();
  const center = {
    x: bounds.x + Math.round(bounds.width / 2),
    y: bounds.y + Math.round(bounds.height / 2),
  };
  const area = screen.getDisplayNearestPoint(center).workArea;
  const nextWidth = Number(payload.width);
  const nextHeight = Number(payload.height);
  const promptMaxWidth = Math.max(200, Math.min(PROMPT_OVERLAY_MAX_WIDTH, Number(lastOverlayState?.promptMaxWidth) || PROMPT_OVERLAY_DEFAULT_WIDTH));
  const width = Number.isFinite(nextWidth)
    ? Math.max(PROMPT_OVERLAY_MIN_SIZE.width, Math.min(promptMaxWidth, area.width - 16, Math.round(nextWidth)))
    : bounds.width;
  const height = Number.isFinite(nextHeight)
    ? Math.max(PROMPT_OVERLAY_MIN_SIZE.height, Math.min(Math.round(area.height * PROMPT_OVERLAY_MAX_SIZE.heightRatio), Math.round(nextHeight)))
    : bounds.height;
  const x = Math.max(area.x + 8, Math.min(bounds.x, area.x + area.width - width - 8));
  const y = Math.max(area.y + 8, Math.min(bounds.y, area.y + area.height - height - 8));

  overlayAutoResizeUntil = Date.now() + 500;
  overlayWindow.setBounds({ x, y, width, height }, false);
  // 程序化设的尺寸是 prompt 自适应的权威值, 显式落盘 (绕过 fuse), 使重开时生效。
  schedulePersistOverlayPosition(true);
  return { ok: true, width, height };
});
// M3: 添加 destroyOverlay 接口，支持显式销毁悬浮窗
ipcMain.handle('destroy-overlay', () => {
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.destroy();
    overlayWindow = null;
  }
  return { ok: true };
});
ipcMain.handle('move-overlay-window', (_event, dx, dy) => {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  const [x, y] = overlayWindow.getPosition();
  overlayWindow.setPosition(x + Math.round(dx), y + Math.round(dy));
});
ipcMain.on('overlay-drag-start', (event) => {
  _overlayDragging = true;
  if (_blurTimer) { clearTimeout(_blurTimer); _blurTimer = null; }
  event.returnValue = true;
});
ipcMain.on('overlay-drag-end', () => {
  _overlayDragging = false;
  if (_blurTimer) { clearTimeout(_blurTimer); _blurTimer = null; }
  if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.blur();
});

function createAppMenu() {
  if (process.platform !== 'darwin') return;
  const template = [
    {
      label: app.name,
      submenu: [
        { role: 'about', label: `关于 ${app.name}` },
        { type: 'separator' },
        { label: '隐藏/显示窗口', click: () => toggleWindow() },
        { type: 'separator' },
        { role: 'hide', label: '隐藏应用' },
        { role: 'unhide', label: '显示应用' },
        { type: 'separator' },
        { label: '退出', accelerator: 'CommandOrControl+Q', click: () => { isQuitting = true; app.quit(); } },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// 优雅停止托管后端：关闭该 child 的 stdin 触发 EOF，后端自行跑完 lifespan
// （含 stop_interview_loop 的复盘归档与 SQLite 刷盘）后退出。
// 不再向端口 POST /api/stop —— 那个端口未必还是我们的后端。
function gracefulStopPython() {
  backend.beginShutdown();
  return backend.shutdown();
}

app.on('before-quit', (event) => {
  isQuitting = true;
  overlayPassthroughController.setEnabled(false);
  if (!backend.getChild()) return;
  event.preventDefault();
  gracefulStopPython().finally(() => {
    app.quit();
  });
});

app.whenReady().then(async () => {
  startupInProgress = true;
  createStartupWindow();
  try {
    app.setName(APP_DISPLAY_NAME);
  } catch {
    /* 个别平台/版本可能不支持 */
  }
  createAppMenu();
  // 先读局域网开关，端口探测要按实际监听地址进行。
  lanAccessEnabled = loadLanAccessEnabled(app.getPath('userData'));
  // 解析可用端口后再启动后端，避免撞上被保留/占用的端口导致后端起不来。
  PORT = await resolveServerPort(18080, {
    envPort: process.env.PORT,
    probeHost: RUNTIME_PATHS.isPackaged && lanAccessEnabled ? '0.0.0.0' : '127.0.0.1',
  });
  if (PORT === null) {
    // 所有候选端口都被占用：不返回假空闲端口，也不去动占用者，直接安全退出。
    failStartup('all candidate ports are occupied');
    return;
  }
  SERVER_URL = `http://127.0.0.1:${PORT}`;
  console.log(`Starting Python backend on port ${PORT}...`);

  try {
    await startPythonBackend();
    console.log('Backend ready, creating window...');
  } catch (err) {
    failStartup(err?.message || String(err));
    return;
  }

  createWindow();
  createTray();
  registerShortcuts();

  // 显示器热插拔（拔外接屏 / 投影切换 / 分辨率变化）后，落在已消失显示器上的
  // 窗口会变成点不到的幽灵窗口，这里统一做恢复。
  registerDisplayRecovery({
    screen,
    getWindows: () => [mainWindow, overlayWindow],
    recover: recoverWindowOnDisplayChange,
  });

  // 启动后延迟检查更新；失败静默，绝不打断主流程。
  setTimeout(async () => {
    try {
      const controller = buildUpdateController();
      await controller.check();
      const state = controller.serialize();
      if (!state.hasUpdate || !state.latest) return;

      const tracker = createNotifyTracker({
        filePath: path.join(app.getPath('userData'), 'updates', 'notified-version.json'),
      });
      if (!tracker.shouldNotify(state.latest)) return;

      tracker.markNotified(state.latest);
      notifyDesktopToast(`发现新版本 ${state.latest}，请打开设置下载更新`, 'info');
    } catch {
      // 更新检查、通知记录失败都不能阻断应用启动。
    }
  }, 5000);
});

app.on('window-all-closed', () => {
  if (startupWindow && !startupWindow.isDestroyed() && !mainWindow) return;
  app.quit();
});

app.on('activate', () => {
  revealMainWindow();
});

app.on('will-quit', () => {
  if (startupReveal) {
    startupReveal.cancel();
    startupReveal = null;
  }
  closeStartupWindow();
  startupInProgress = false;
  overlayPassthroughController.setEnabled(false);
  shortcutRegistry.unregisterAll();
  if (overlayPositionSaveTimer) {
    clearTimeout(overlayPositionSaveTimer);
    overlayPositionSaveTimer = null;
  }
  if (overlayPrewarmTimer) {
    clearTimeout(overlayPrewarmTimer);
    overlayPrewarmTimer = null;
  }
  overlayPrewarmRelease.dispose();
  if (updateCleanupTimer) {
    clearTimeout(updateCleanupTimer);
    updateCleanupTimer = null;
  }
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.destroy();
    overlayWindow = null;
  }
  // 兜底:before-quit 通常已经走完 EOF 关闭链，
  // 这里 fallback 防止异常路径泄漏本进程 spawn 的子进程（只碰捕获的 child）。
  backend.forceStop();
});
