const test = require('node:test');
const assert = require('node:assert');
const {
  isCenterOnAnyDisplay,
  findNearestDisplay,
  clampBoundsIntoDisplay,
  clampBoundsIntoNearestDisplay,
  registerDisplayRecovery,
} = require('./screen-recovery');

function display(id, x, y, w, h) {
  return { id, workArea: { x, y, width: w, height: h } };
}

const displays = [display(1, 0, 0, 1920, 1040), display(2, 1920, 0, 2560, 1400)];

test('isCenterOnAnyDisplay: 中心在屏内', () => {
  const bounds = { x: 100, y: 100, width: 800, height: 600 };
  assert.strictEqual(isCenterOnAnyDisplay(bounds, displays), true);
});

test('isCenterOnAnyDisplay: 中心落在已拔出显示器区域', () => {
  const bounds = { x: 4600, y: 200, width: 800, height: 600 };
  assert.strictEqual(isCenterOnAnyDisplay(bounds, displays), false);
});

test('isCenterOnAnyDisplay: 空 displays 视为在屏内（不动窗口）', () => {
  const bounds = { x: 4600, y: 200, width: 800, height: 600 };
  assert.strictEqual(isCenterOnAnyDisplay(bounds, []), true);
  assert.strictEqual(isCenterOnAnyDisplay(null, displays), true);
});

test('findNearestDisplay: 选距离窗口中心最近的屏', () => {
  const bounds = { x: 2400, y: 100, width: 800, height: 600 }; // 中心 2800,400 → 屏2
  assert.strictEqual(findNearestDisplay(bounds, displays).id, 2);
});

test('clampBoundsIntoDisplay: 位置被夹回工作区，尺寸保留', () => {
  const result = clampBoundsIntoDisplay(
    { x: 4600, y: 200, width: 800, height: 600 },
    displays[1],
  );
  assert.strictEqual(result.width, 800);
  assert.strictEqual(result.height, 600);
  // workArea x:1920..4480 → x 最大 4480-800=3680
  assert.strictEqual(result.x, 3680);
  assert.strictEqual(result.y, 200);
});

test('clampBoundsIntoDisplay: 尺寸超出工作区时贴边且不超屏', () => {
  const result = clampBoundsIntoDisplay(
    { x: 100, y: 0, width: 3000, height: 2000 },
    display(1, 0, 0, 1920, 1040),
  );
  assert.strictEqual(result.width, 1920);
  assert.strictEqual(result.height, 1040);
  assert.strictEqual(result.x, 0);
  assert.strictEqual(result.y, 0);
});

test('clampBoundsIntoNearestDisplay: 拔屏后窗口被拉回最近的现存屏', () => {
  const result = clampBoundsIntoNearestDisplay(
    { x: 4600, y: 200, width: 800, height: 600 },
    [displays[0]],
  );
  assert.ok(result.x >= 0 && result.x <= 1920 - 800);
  assert.ok(result.y >= 0 && result.y <= 1040 - 600);
});

function fakeScreen() {
  const listeners = new Map();
  return {
    on: (event, handler) => {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(handler);
    },
    removeListener: (event, handler) => {
      const list = listeners.get(event) || [];
      const idx = list.indexOf(handler);
      if (idx >= 0) list.splice(idx, 1);
    },
    emit: (event, payload) => {
      for (const handler of listeners.get(event) || []) handler(payload);
    },
    listenerCount: (event) => (listeners.get(event) || []).length,
  };
}

test('registerDisplayRecovery: display-removed 触发恢复并可用反注册', async () => {
  const screen = fakeScreen();
  const recovered = [];
  const changed = [];
  const unregister = registerDisplayRecovery({
    screen,
    getWindows: () => [{ isDestroyed: () => false }],
    recover: (win) => recovered.push(win),
    onChanged: (info) => changed.push(info.event),
    debounceMs: 10,
  });
  screen.emit('display-removed', { id: 2 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.strictEqual(recovered.length, 1);
  assert.deepStrictEqual(changed, ['display-removed']);

  unregister();
  assert.strictEqual(screen.listenerCount('display-removed'), 0);
  screen.emit('display-added', { id: 3 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.strictEqual(recovered.length, 1); // 反注册后不再触发
});

test('registerDisplayRecovery: 连续多个事件只触发一次恢复', async () => {
  const screen = fakeScreen();
  const recovered = [];
  const changed = [];
  const unregister = registerDisplayRecovery({
    screen,
    getWindows: () => [{ isDestroyed: () => false }],
    recover: (win) => recovered.push(win),
    onChanged: (info) => changed.push(info.event),
    debounceMs: 10,
  });
  screen.emit('display-added', { id: 1 });
  screen.emit('display-metrics-changed', { id: 1 });
  screen.emit('display-removed', { id: 2 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.strictEqual(recovered.length, 1);
  assert.deepStrictEqual(changed, ['display-removed']);
  unregister();
});

test('registerDisplayRecovery: 已销毁窗口被跳过，单窗异常不影响其它窗口', async () => {
  const screen = fakeScreen();
  const recovered = [];
  const unregister = registerDisplayRecovery({
    screen,
    getWindows: () => [
      { isDestroyed: () => true },
      { isDestroyed: () => false, throwIt: true },
      { isDestroyed: () => false },
    ],
    recover: (win) => {
      if (win.throwIt) throw new Error('boom');
      recovered.push(win);
    },
    debounceMs: 10,
  });
  screen.emit('display-metrics-changed', { id: 1 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.strictEqual(recovered.length, 1);
  unregister();
});
