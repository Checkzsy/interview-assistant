'use strict';

const STARTUP_REVEAL_TIMEOUT_MS = 15000;
const WINDOWS_REVEAL_DELAY_MS = 80;
const MAIN_WINDOW_UNAVAILABLE_REASON = 'main window unavailable before first paint';

// 主窗首帧/预热路径的统一生命周期：超时必须关闭占位窗并放行主窗，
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
  MAIN_WINDOW_UNAVAILABLE_REASON,
  createStartupReveal,
};
