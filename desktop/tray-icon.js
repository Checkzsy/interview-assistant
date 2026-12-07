// 托盘图标显示模式：三态。
//   hidden   隐身（全透明 16x16）
//   disguise 伪装（从内置无害图标包 assets/tray/*.png 随机轮换一个）
//   visible  显示真实应用图标（icon.png，默认）
// 状态持久化到 userData/tray-icon.json：
//   { mode: 'hidden' | 'disguise' | 'visible' }
// 兼容旧版 { visible: true/false } —— 读取时迁移为对应 mode。
//
// 纯函数与 Electron 解耦（nativeImage / fs 通过参数注入），可在 node --test 下直接验证。

const fs = require('fs');
const path = require('path');

const TRAY_ICON_FILE = 'tray-icon.json';
const TRAY_ICON_SIZE = 16;
const TRAY_ICON_MODES = ['hidden', 'disguise', 'visible'];
const DEFAULT_TRAY_ICON_MODE = 'visible';

function normalizeTrayIconMode(mode) {
  return TRAY_ICON_MODES.includes(mode) ? mode : DEFAULT_TRAY_ICON_MODE;
}

function loadTrayIconMode(userDataDir) {
  try {
    const raw = fs.readFileSync(path.join(userDataDir, TRAY_ICON_FILE), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.mode === 'string') return normalizeTrayIconMode(parsed.mode);
    // 旧版布尔配置迁移：显式 false 保持隐身，其余（含非布尔脏值）回落默认
    if (parsed && typeof parsed.visible === 'boolean') {
      return parsed.visible ? 'visible' : 'hidden';
    }
    return DEFAULT_TRAY_ICON_MODE;
  } catch {
    // 缺文件 / 坏 JSON → 默认显示
    return DEFAULT_TRAY_ICON_MODE;
  }
}

function saveTrayIconMode(userDataDir, mode) {
  try {
    fs.writeFileSync(
      path.join(userDataDir, TRAY_ICON_FILE),
      JSON.stringify({ mode: normalizeTrayIconMode(mode) }),
      'utf8',
    );
    return true;
  } catch {
    return false;
  }
}

// 列出伪装图标包里的候选（.png），缺目录 / 读失败 → 空数组
function listDisguiseIcons(disguiseDir) {
  try {
    return fs
      .readdirSync(disguiseDir)
      .filter((name) => name.toLowerCase().endsWith('.png'))
      .sort();
  } catch {
    return [];
  }
}

function createBlankIcon(nativeImage) {
  return nativeImage.createFromBuffer(
    Buffer.alloc(TRAY_ICON_SIZE * TRAY_ICON_SIZE * 4, 0),
    { width: TRAY_ICON_SIZE, height: TRAY_ICON_SIZE },
  );
}

function loadIconOrBlank(nativeImage, filePath) {
  try {
    const image = nativeImage
      .createFromPath(filePath)
      .resize({ width: TRAY_ICON_SIZE, height: TRAY_ICON_SIZE });
    if (image && !image.isEmpty()) return image;
  } catch {
    /* fall through to blank */
  }
  return createBlankIcon(nativeImage);
}

// pick 从候选文件名里选一个；默认随机，测试可注入固定选择
function createTrayIconImage(nativeImage, { mode, iconPath, disguiseDir, pick } = {}) {
  const resolvedMode = normalizeTrayIconMode(mode);
  if (resolvedMode === 'hidden') return createBlankIcon(nativeImage);
  if (resolvedMode === 'visible') {
    return iconPath ? loadIconOrBlank(nativeImage, iconPath) : createBlankIcon(nativeImage);
  }
  // disguise：包里有候选就随机（或注入 pick）选一个，包缺失回退隐身
  const candidates = disguiseDir ? listDisguiseIcons(disguiseDir) : [];
  if (candidates.length === 0) return createBlankIcon(nativeImage);
  const chooser = typeof pick === 'function' ? pick : (list) => list[Math.floor(Math.random() * list.length)];
  const chosen = chooser(candidates);
  return loadIconOrBlank(nativeImage, path.join(disguiseDir, chosen));
}

module.exports = {
  TRAY_ICON_FILE,
  TRAY_ICON_SIZE,
  TRAY_ICON_MODES,
  DEFAULT_TRAY_ICON_MODE,
  normalizeTrayIconMode,
  loadTrayIconMode,
  saveTrayIconMode,
  listDisguiseIcons,
  createBlankIcon,
  createTrayIconImage,
};
