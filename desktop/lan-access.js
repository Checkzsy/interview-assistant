'use strict';

const fs = require('fs');
const path = require('path');

const LAN_ACCESS_FILE = 'lan-access.json';

function loadLanAccessEnabled(userDataPath, fsImpl = fs) {
  try {
    if (!userDataPath || typeof userDataPath !== 'string') return true;
    const raw = fsImpl.readFileSync(path.join(userDataPath, LAN_ACCESS_FILE), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && typeof parsed.enabled === 'boolean') {
      return parsed.enabled;
    }
    return true;
  } catch {
    /* 文件缺失或损坏按默认开启处理 */
    return true;
  }
}

function saveLanAccessEnabled(userDataPath, enabled, fsImpl = fs) {
  try {
    if (!userDataPath || typeof userDataPath !== 'string') return false;
    if (typeof fsImpl.mkdirSync === 'function') {
      fsImpl.mkdirSync(userDataPath, { recursive: true });
    }
    const payload = JSON.stringify({ enabled: Boolean(enabled) }, null, 2);
    fsImpl.writeFileSync(path.join(userDataPath, LAN_ACCESS_FILE), `${payload}\n`, 'utf8');
    return true;
  } catch {
    /* 写失败按“未保存”上报，调用方自行决定是否提示 */
    return false;
  }
}

module.exports = {
  LAN_ACCESS_FILE,
  loadLanAccessEnabled,
  saveLanAccessEnabled,
};
