// 悬浮窗置顶看门狗：悬浮窗可见期间周期性重申 alwaysOnTop + moveTop，
// 防止腾讯会议等全屏/置顶的面试软件把悬浮窗压到下面。
//
// 与一次性爆发式 reassert（显示后 5 秒）不同，看门狗在窗口整个可见生命周期内持续生效；
// 窗口销毁/不可用时自动停表，避免泄漏 timer。
//
// 纯逻辑与 Electron 解耦（getWindow / applyTopMost 注入），可在 node --test 下直接验证。

function createTopmostWatchdog({ getWindow, applyTopMost, intervalMs = 2000 } = {}) {
  let timer = null;

  const tickOnce = () => {
    const win = typeof getWindow === 'function' ? getWindow() : null;
    if (!win || win.isDestroyed()) return false;
    if (typeof applyTopMost === 'function') applyTopMost(win);
    return true;
  };

  const stop = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const start = () => {
    if (timer) return;
    // 立即 tick 一次：覆盖显示后的第一帧，等价于原先的爆发式 reassert。
    if (!tickOnce()) return;
    timer = setInterval(() => {
      if (!tickOnce()) stop();
    }, intervalMs);
    if (timer.unref) timer.unref();
  };

  return { start, stop, isRunning: () => timer !== null, tickOnce };
}

module.exports = { createTopmostWatchdog };
