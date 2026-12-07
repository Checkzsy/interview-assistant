// 显示器热插拔恢复：
// 外接屏/投影被拔出或分辨率变化后，落在已消失显示器上的窗口会变成"幽灵窗口"
// （Electron 在 Windows 上通常保留旧坐标，窗口既不可见也无法点到）。
// 这里提供两个纯函数 + 一个事件注册器，main.js 只负责接线。
//
// 纯函数与 Electron 解耦，可在 node --test 下直接验证。

function rectContains(rect, x, y) {
  return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
}

// 窗口 bounds 的中心点是否落在任一显示器的可用区域内。
// 旧实现 isBoundsOnAnyDisplay 只要求四个角有交集，这里用中心点判定更贴合
// "用户看得见窗口主体" 的直觉；拔屏场景下两者结论一致（中心必然出屏）。
function isCenterOnAnyDisplay(bounds, displays) {
  if (!bounds || !Array.isArray(displays) || displays.length === 0) return true;
  const cx = bounds.x + Math.round(bounds.width / 2);
  const cy = bounds.y + Math.round(bounds.height / 2);
  return displays.some((display) => rectContains(display.workArea, cx, cy));
}

// 与每个显示器工作区中心的平方距离，取最近者。
function findNearestDisplay(bounds, displays) {
  if (!Array.isArray(displays) || displays.length === 0) return null;
  const cx = bounds.x + Math.round(bounds.width / 2);
  const cy = bounds.y + Math.round(bounds.height / 2);
  let best = null;
  let bestDist = Infinity;
  for (const display of displays) {
    const area = display.workArea;
    const dx = cx - (area.x + area.width / 2);
    const dy = cy - (area.y + area.height / 2);
    const dist = dx * dx + dy * dy;
    if (dist < bestDist) {
      bestDist = dist;
      best = display;
    }
  }
  return best;
}

// 把窗口拉回最近显示器的工作区：保持原尺寸，只夹位置。
// 尺寸超出工作区时贴边对齐而不是居中，避免窗口标题栏被挤到屏幕外。
function clampBoundsIntoDisplay(bounds, display) {
  if (!display) return bounds;
  const area = display.workArea;
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  const x = Math.max(area.x, Math.min(bounds.x, area.x + area.width - width));
  const y = Math.max(area.y, Math.min(bounds.y, area.y + area.height - height));
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

function clampBoundsIntoNearestDisplay(bounds, displays) {
  return clampBoundsIntoDisplay(bounds, findNearestDisplay(bounds, displays));
}

/**
 * 注册显示器变化事件并执行恢复。
 * @param {object} deps
 *   screen: Electron screen 模块
 *   getWindows: () => BrowserWindow[]（动态求值，避免闭包捕获已销毁实例）
 *   recover: (win) => void，单窗口恢复策略（main.js 提供 overlay/main 差异化逻辑）
 *   onChanged: (event, display) => void，恢复完成后的回调（持久化等），可选
 * @returns 去注册函数（测试用）
 */
function registerDisplayRecovery({ screen, getWindows, recover, onChanged, debounceMs = 300 }) {
  let pendingEvent = null;
  let timer = null;

  const runRecovery = () => {
    timer = null;
    const windows = (getWindows() || []).filter(Boolean);
    for (const win of windows) {
      if (typeof win.isDestroyed === 'function' && win.isDestroyed()) continue;
      try {
        recover(win);
      } catch (error) {
        console.warn('display recovery failed for window:', error);
      }
    }
    if (onChanged && pendingEvent) {
      try {
        onChanged(pendingEvent);
      } catch (error) {
        console.warn('display recovery onChanged failed:', error);
      }
    }
    pendingEvent = null;
  };

  const schedule = (eventName) => (display) => {
    pendingEvent = { event: eventName, display };
    // 显示器变化常成串到达（分辨率变化会连发多个事件）；折叠为一次恢复。
    if (timer) clearTimeout(timer);
    timer = setTimeout(runRecovery, debounceMs);
  };

  const events = ['display-added', 'display-removed', 'display-metrics-changed'];
  const handlers = events.map((event) => {
    const handler = schedule(event);
    screen.on(event, handler);
    return { event, handler };
  });

  return () => {
    for (const { event, handler } of handlers) {
      screen.removeListener(event, handler);
    }
    if (timer) clearTimeout(timer);
    timer = null;
  };
}

module.exports = {
  rectContains,
  isCenterOnAnyDisplay,
  findNearestDisplay,
  clampBoundsIntoDisplay,
  clampBoundsIntoNearestDisplay,
  registerDisplayRecovery,
};
