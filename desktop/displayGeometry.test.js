const test = require('node:test');
const assert = require('node:assert');
const {
  isBoundsOnAnyDisplay,
  getDefaultOverlayBounds,
} = require('./displayGeometry');

function display(id, x, y, width, height) {
  return { id, workArea: { x, y, width, height } };
}

const displays = [
  display(1, 0, 0, 1920, 1040),
  display(2, 1920, 0, 2560, 1400),
];

test('isBoundsOnAnyDisplay: 窗口与任一显示器工作区相交', () => {
  assert.strictEqual(isBoundsOnAnyDisplay({ x: 100, y: 100, width: 800, height: 600 }, displays), true);
  assert.strictEqual(isBoundsOnAnyDisplay({ x: 2000, y: 200, width: 800, height: 600 }, displays), true);
});

test('isBoundsOnAnyDisplay: 屏外窗口和空显示器列表均为 false', () => {
  assert.strictEqual(isBoundsOnAnyDisplay({ x: 5000, y: 200, width: 800, height: 600 }, displays), false);
  assert.strictEqual(isBoundsOnAnyDisplay({ x: 100, y: 100, width: 800, height: 600 }, []), false);
});

test('isBoundsOnAnyDisplay: 保留 40px 交集容差的严格边界', () => {
  const area = [display(1, 0, 0, 1920, 1040)];
  assert.strictEqual(isBoundsOnAnyDisplay({ x: 0, y: 100, width: 41, height: 600 }, area), true);
  assert.strictEqual(isBoundsOnAnyDisplay({ x: 0, y: 100, width: 40, height: 600 }, area), false);
});

test('getDefaultOverlayBounds: 在主屏工作区内按预设尺寸居中偏上', () => {
  assert.deepStrictEqual(
    getDefaultOverlayBounds({ x: 0, y: 0, width: 1920, height: 1040 }, { width: 480, height: 320 }),
    { x: 720, y: 130, width: 480, height: 320 },
  );
});

test('getDefaultOverlayBounds: 小工作区仍保持 16px 边距并保留预设尺寸', () => {
  assert.deepStrictEqual(
    getDefaultOverlayBounds({ x: 100, y: 200, width: 400, height: 200 }, { width: 480, height: 320 }),
    { x: 116, y: 216, width: 480, height: 320 },
  );
});
