const test = require('node:test');
const assert = require('node:assert');

const { createTopmostWatchdog } = require('./topmost-watchdog');

function makeFakeWindow({ destroyed = false } = {}) {
  return {
    isDestroyed: () => destroyed,
    topmostCalls: 0,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('start 立即 tick 一次并持续运行', async () => {
  const win = makeFakeWindow();
  let calls = 0;
  const dog = createTopmostWatchdog({
    getWindow: () => win,
    applyTopMost: () => { calls += 1; },
    intervalMs: 20,
  });
  assert.strictEqual(dog.isRunning(), false);
  dog.start();
  assert.strictEqual(dog.isRunning(), true);
  assert.strictEqual(calls, 1, 'start 必须立刻应用一次置顶');
  await sleep(60);
  dog.stop();
  assert.ok(calls >= 2, '可见期间应周期性重申置顶');
  assert.strictEqual(dog.isRunning(), false);
});

test('stop 后不再 tick', async () => {
  const win = makeFakeWindow();
  let calls = 0;
  const dog = createTopmostWatchdog({
    getWindow: () => win,
    applyTopMost: () => { calls += 1; },
    intervalMs: 15,
  });
  dog.start();
  dog.stop();
  const after = calls;
  await sleep(50);
  assert.strictEqual(calls, after, 'stop 后不能再有 tick');
  assert.strictEqual(dog.isRunning(), false);
});

test('窗口销毁时自动停表', async () => {
  const win = makeFakeWindow();
  const dog = createTopmostWatchdog({
    getWindow: () => win,
    applyTopMost: () => {},
    intervalMs: 15,
  });
  dog.start();
  assert.strictEqual(dog.isRunning(), true);
  win.isDestroyed = () => true; // 模拟 closed
  await sleep(50);
  assert.strictEqual(dog.isRunning(), false, 'getWindow 返回已销毁窗口应自动 stop');
});

test('getWindow 返回 null/undefined 时 start 不起表', () => {
  const dog = createTopmostWatchdog({
    getWindow: () => null,
    applyTopMost: () => {},
    intervalMs: 15,
  });
  dog.start();
  assert.strictEqual(dog.isRunning(), false);
});

test('tickOnce: 活窗口返回 true 且调用 applyTopMost，坏窗口返回 false', () => {
  const win = makeFakeWindow();
  let calls = 0;
  const dog = createTopmostWatchdog({
    getWindow: () => win,
    applyTopMost: (w) => { assert.strictEqual(w, win); calls += 1; },
    intervalMs: 15,
  });
  assert.strictEqual(dog.tickOnce(), true);
  assert.strictEqual(calls, 1);
  win.isDestroyed = () => true;
  assert.strictEqual(dog.tickOnce(), false);
  assert.strictEqual(calls, 1, '销毁后不再调用 applyTopMost');
});

test('重复 start 幂等，不叠加 timer', async () => {
  const win = makeFakeWindow();
  let calls = 0;
  const dog = createTopmostWatchdog({
    getWindow: () => win,
    applyTopMost: () => { calls += 1; },
    intervalMs: 15,
  });
  dog.start();
  dog.start();
  dog.start();
  await sleep(60);
  dog.stop();
  // 60ms / 15ms ≈ 4 ticks（含首个）；若叠加了 3 个 timer 会远超此数
  assert.ok(calls <= 6, `tick 次数异常：${calls}`);
  assert.strictEqual(dog.isRunning(), false);
});

test('stop 在未 start 时是安全 no-op', () => {
  const dog = createTopmostWatchdog({ getWindow: () => null, applyTopMost: () => {} });
  dog.stop();
  assert.strictEqual(dog.isRunning(), false);
});
