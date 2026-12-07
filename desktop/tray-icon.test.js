const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  TRAY_ICON_FILE,
  TRAY_ICON_MODES,
  DEFAULT_TRAY_ICON_MODE,
  normalizeTrayIconMode,
  loadTrayIconMode,
  saveTrayIconMode,
  listDisguiseIcons,
  createBlankIcon,
  createTrayIconImage,
} = require('./tray-icon');

// nativeImage 不可用，用可注入的最小替身
const fakeNativeImage = {
  createFromBuffer: (buffer, opts) => ({ kind: 'blank', size: opts.width, buffer }),
  createFromPath: (p) => ({
    kind: 'image',
    path: p,
    isEmpty: () => !fs.existsSync(p),
    resize: () => ({ kind: 'image', path: p, resized: true, isEmpty: () => !fs.existsSync(p) }),
  }),
};

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tray-icon-test-'));
}

test('normalizeTrayIconMode: 非法/缺省归为默认值', () => {
  assert.strictEqual(normalizeTrayIconMode('hidden'), 'hidden');
  assert.strictEqual(normalizeTrayIconMode('disguise'), 'disguise');
  assert.strictEqual(normalizeTrayIconMode('visible'), 'visible');
  assert.strictEqual(normalizeTrayIconMode('bogus'), DEFAULT_TRAY_ICON_MODE);
  assert.strictEqual(normalizeTrayIconMode(undefined), DEFAULT_TRAY_ICON_MODE);
  assert.deepStrictEqual(TRAY_ICON_MODES, ['hidden', 'disguise', 'visible']);
});

test('loadTrayIconMode: 缺文件/坏 JSON 默认显示', () => {
  const dir = tempDir();
  assert.strictEqual(loadTrayIconMode(dir), 'visible');
  fs.writeFileSync(path.join(dir, TRAY_ICON_FILE), '{broken json');
  assert.strictEqual(loadTrayIconMode(dir), 'visible');
});

test('loadTrayIconMode: 旧版 {visible:true} 迁移为 visible', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, TRAY_ICON_FILE), JSON.stringify({ visible: true }));
  assert.strictEqual(loadTrayIconMode(dir), 'visible');
  fs.writeFileSync(path.join(dir, TRAY_ICON_FILE), JSON.stringify({ visible: false }));
  assert.strictEqual(loadTrayIconMode(dir), 'hidden');
  fs.writeFileSync(path.join(dir, TRAY_ICON_FILE), JSON.stringify({ visible: 'yes' }));
  assert.strictEqual(loadTrayIconMode(dir), 'visible');
});

test('save/load roundtrip: 三种模式都能落盘还原', () => {
  const dir = tempDir();
  for (const mode of TRAY_ICON_MODES) {
    assert.strictEqual(saveTrayIconMode(dir, mode), true);
    assert.strictEqual(loadTrayIconMode(dir), mode);
  }
  // 非法值落盘时被归一化
  assert.strictEqual(saveTrayIconMode(dir, 'bogus'), true);
  assert.strictEqual(loadTrayIconMode(dir), 'visible');
});

test('saveTrayIconMode: 写入失败返回 false 而不抛出', () => {
  const bogus = path.join(tempDir(), 'not-a-dir', 'deeper');
  assert.strictEqual(saveTrayIconMode(bogus, 'visible'), false);
});

test('listDisguiseIcons: 只列 .png 且排序；缺目录返回空数组', () => {
  const dir = tempDir();
  const pack = path.join(dir, 'tray');
  fs.mkdirSync(pack);
  for (const name of ['wifi.png', 'globe.png', 'music.png', 'README.md']) {
    fs.writeFileSync(path.join(pack, name), 'x');
  }
  assert.deepStrictEqual(listDisguiseIcons(pack), ['globe.png', 'music.png', 'wifi.png']);
  assert.deepStrictEqual(listDisguiseIcons(path.join(dir, 'missing')), []);
});

test('createBlankIcon: 全透明 16x16', () => {
  const icon = createBlankIcon(fakeNativeImage);
  assert.strictEqual(icon.kind, 'blank');
  assert.strictEqual(icon.size, 16);
  assert.ok(icon.buffer.every((byte) => byte === 0));
});

test('createTrayIconImage: 隐身模式返回空白图标', () => {
  const icon = createTrayIconImage(fakeNativeImage, { mode: 'hidden', iconPath: '/any/icon.png' });
  assert.strictEqual(icon.kind, 'blank');
});

test('createTrayIconImage: 显示模式读取真实图标', () => {
  const icon = createTrayIconImage(fakeNativeImage, {
    mode: 'visible',
    iconPath: path.join(__dirname, 'icon.png'),
  });
  assert.strictEqual(icon.kind, 'image');
  assert.strictEqual(icon.resized, true);
});

test('createTrayIconImage: 显示模式图标缺失时回退空白（不抛出）', () => {
  const icon = createTrayIconImage(fakeNativeImage, {
    mode: 'visible',
    iconPath: path.join(tempDir(), 'missing.png'),
  });
  assert.strictEqual(icon.kind, 'blank');
});

test('createTrayIconImage: 伪装模式经注入 pick 选中候选', () => {
  const pack = path.join(tempDir(), 'tray');
  fs.mkdirSync(pack);
  fs.writeFileSync(path.join(pack, 'music.png'), 'x');
  fs.writeFileSync(path.join(pack, 'wifi.png'), 'x');
  const icon = createTrayIconImage(fakeNativeImage, {
    mode: 'disguise',
    disguiseDir: pack,
    pick: (list) => list[1],
  });
  assert.strictEqual(icon.kind, 'image');
  assert.ok(icon.path.endsWith('wifi.png'));
});

test('createTrayIconImage: 伪装模式缺省随机选中仍是合法候选', () => {
  const pack = path.join(tempDir(), 'tray');
  fs.mkdirSync(pack);
  fs.writeFileSync(path.join(pack, 'globe.png'), 'x');
  const icon = createTrayIconImage(fakeNativeImage, { mode: 'disguise', disguiseDir: pack });
  assert.strictEqual(icon.kind, 'image');
  assert.ok(icon.path.endsWith('globe.png'));
});

test('createTrayIconImage: 伪装模式包缺失回退空白（不抛出）', () => {
  const icon = createTrayIconImage(fakeNativeImage, {
    mode: 'disguise',
    disguiseDir: path.join(tempDir(), 'missing'),
  });
  assert.strictEqual(icon.kind, 'blank');
  assert.strictEqual(createTrayIconImage(fakeNativeImage, { mode: 'disguise' }).kind, 'blank');
});
