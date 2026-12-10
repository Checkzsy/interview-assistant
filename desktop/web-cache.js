'use strict';

// 主窗 Web 缓存策略：只有在版本或前端构建指纹变化时才清理缓存。
// 每次启动都 clearCache 会丢掉 V8 code cache 与 HTTP 缓存，拖慢首屏。
const fs = require('node:fs');
const path = require('node:path');

const WEB_CACHE_STAMP = 'web-cache.json';

function computeBuildFingerprint(distDir, fsImpl = fs) {
  try {
    const stat = fsImpl.statSync(path.join(distDir, 'index.html'));
    return `${stat.size}:${Math.floor(stat.mtimeMs)}`;
  } catch {
    return null;
  }
}

function shouldClearWebCache({ version, fingerprint, statePath, fsImpl = fs } = {}) {
  if (!fingerprint) return true;
  try {
    const saved = JSON.parse(fsImpl.readFileSync(statePath, 'utf8'));
    return saved?.version !== version || saved?.fingerprint !== fingerprint;
  } catch {
    return true;
  }
}

function recordWebCacheStamp({ version, fingerprint, statePath, fsImpl = fs } = {}) {
  try {
    fsImpl.mkdirSync(path.dirname(statePath), { recursive: true });
    fsImpl.writeFileSync(statePath, JSON.stringify({ version, fingerprint }));
    return true;
  } catch {
    return false;
  }
}

module.exports = { WEB_CACHE_STAMP, computeBuildFingerprint, shouldClearWebCache, recordWebCacheStamp };
