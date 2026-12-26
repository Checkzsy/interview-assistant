'use strict';

const STARTUP_REVEAL_TIMEOUT_MS = 15000;
const WINDOWS_REVEAL_DELAY_MS = 80;
const OVERLAY_PREWARM_IDLE_MS = 60000;
const MAIN_WINDOW_UNAVAILABLE_REASON = 'main window unavailable before first paint';

function createOverlayPrewarmRelease({
  idleMs = OVERLAY_PREWARM_IDLE_MS,
  getWindow = () => null,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onDestroy = () => {},
} = {}) {
  let timer = null;
  let targetSchedule = null;
  let leaseEpoch = 0;
  let disposed = false;

  function clearSchedule() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    targetSchedule = null;
  }

  function createLease() {
    if (disposed) return { epoch: leaseEpoch, active: false, window: null };
    leaseEpoch += 1;
    return { epoch: leaseEpoch, active: true, window: null };
  }

  function isActive(lease) {
    return Boolean(!disposed && lease && lease.active && lease.epoch === leaseEpoch);
  }

  function cancel(lease) {
    if (lease) {
      lease.active = false;
      if (targetSchedule && targetSchedule.lease === lease) clearSchedule();
      return;
    }
    leaseEpoch += 1;
    clearSchedule();
  }

  function schedule(window, lease) {
    if (!window || !isActive(lease)) return false;
    if (lease.window !== window) return false;
    if (getWindow() !== window || window.isDestroyed() || window.isVisible()) return false;
    clearSchedule();
    const scheduleToken = { window, lease };
    targetSchedule = scheduleToken;
    timer = setTimer(() => {
      if (targetSchedule !== scheduleToken) return;
      timer = null;
      targetSchedule = null;
      if (!isActive(lease)) return;
      const target = scheduleToken.window;
      if (getWindow() !== target || target.isDestroyed() || target.isVisible()) {
        lease.active = false;
        return;
      }
      lease.active = false;
      target.destroy();
      onDestroy(target);
    }, idleMs);
    return true;
  }

  function attach(window, lease) {
    if (!window || !isActive(lease) || window.isDestroyed()) return false;
    if (lease.window && lease.window !== window) return false;
    lease.window = window;
    const scheduleIfHidden = () => {
      if (!isActive(lease)) return;
      if (getWindow() !== window || window.isDestroyed()) return;
      if (window.isVisible()) {
        cancel(lease);
        return;
      }
      schedule(window, lease);
    };
    window.once('ready-to-show', scheduleIfHidden);
    const loadTarget = window.webContents && typeof window.webContents.on === 'function'
      ? window.webContents
      : window;
    loadTarget.on('did-finish-load', scheduleIfHidden);
    window.on('show', () => {
      if (!isActive(lease) || getWindow() !== window) return;
      cancel(lease);
    });
    window.on('closed', () => {
      if (!isActive(lease) || getWindow() !== window) return;
      cancel(lease);
    });
    return true;
  }

  function dispose() {
    disposed = true;
    cancel();
  }

  return { attach, createLease, schedule, cancel, dispose, isActive };
}

// 任何退出/失败路径都取消定时器并复位启动状态。
function createStartupReveal({
  timeoutMs = STARTUP_REVEAL_TIMEOUT_MS,
  windowsRevealDelayMs = WINDOWS_REVEAL_DELAY_MS,
  isWindows = () => process.platform === 'win32',
  isQuitting = () => false,
  getMainWindow = () => null,
  closeSplash = () => {},
  revealMain = () => {},
  openRevealGate = () => {},
  failStartup = () => {},
  prepareWindowsReveal = () => {},
  setStartupInProgress = () => {},
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  let active = false;
  let fallbackTimer = null;
  let revealTimer = null;

  function clearTimers() {
    if (fallbackTimer !== null) {
      clearTimer(fallbackTimer);
      fallbackTimer = null;
    }
    if (revealTimer !== null) {
      clearTimer(revealTimer);
      revealTimer = null;
    }
  }

  function stop() {
    active = false;
    clearTimers();
    setStartupInProgress(false);
  }

  function complete() {
    if (!active) return false;
    const main = getMainWindow();
    stop();
    if (!main || main.isDestroyed()) {
      closeSplash();
      if (!isQuitting()) failStartup(MAIN_WINDOW_UNAVAILABLE_REASON);
      return false;
    }
    let revealError = null;
    try {
      revealMain(main);
    } catch (error) {
      revealError = error;
    }
    closeSplash();
    if (revealError) {
      if (!isQuitting()) {
        failStartup(revealError.message || String(revealError));
      }
      return false;
    }
    openRevealGate();
    return true;
  }

  function fail(reason) {
    if (!active) return false;
    stop();
    closeSplash();
    if (!isQuitting()) failStartup(reason || MAIN_WINDOW_UNAVAILABLE_REASON);
    return false;
  }

  function arm() {
    if (active) return;
    active = true;
    setStartupInProgress(true);
    fallbackTimer = setTimer(() => {
      fallbackTimer = null;
      complete();
    }, timeoutMs);
  }

  function cancel() {
    stop();
  }

  function onReadyToShow() {
    if (!active) return;
    const main = getMainWindow();
    if (!main || main.isDestroyed()) {
      fail(MAIN_WINDOW_UNAVAILABLE_REASON);
      return;
    }
    if (!isWindows()) {
      complete();
      return;
    }
    if (revealTimer !== null) return;
    try {
      prepareWindowsReveal(main);
    } catch (error) {
      fail(error && error.message ? error.message : String(error));
      return;
    }
    revealTimer = setTimer(() => {
      revealTimer = null;
      complete();
    }, windowsRevealDelayMs);
  }

  return { arm, cancel, complete, fail, onReadyToShow };
}

module.exports = {
  STARTUP_REVEAL_TIMEOUT_MS,
  WINDOWS_REVEAL_DELAY_MS,
  OVERLAY_PREWARM_IDLE_MS,
  MAIN_WINDOW_UNAVAILABLE_REASON,
  createOverlayPrewarmRelease,
  createStartupReveal,
};
