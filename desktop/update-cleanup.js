'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { compareVersions } = require('./updater');

const PACKAGE_PATTERN = /^(.*?)(\d+\.\d+\.\d+)\.(exe|zip)(\.blockmap)?$/i;
const TEMP_PATTERN = /\.tmp$|\.download$|\.partial$/i;

function resolveSdkCacheDir({ resourcesPath, appName, localAppData, fsImpl = fs } = {}) {
  try {
    if (!localAppData) return null;
    let cacheName = null;
    try {
      const config = fsImpl.readFileSync(path.join(resourcesPath, 'app-update.yml'), 'utf8');
      for (const line of config.split(/\r?\n/)) {
        const match = /^\s*updaterCacheDirName\s*:\s*(.*?)\s*$/.exec(line);
        if (!match) continue;
        const value = match[1].replace(/\s+#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
        if (value) cacheName = value;
        break;
      }
    } catch {}
    if (!cacheName) {
      if (typeof appName !== 'string' || !appName.trim()) return null;
      cacheName = `${appName}-updater`;
    }
    return path.join(localAppData, cacheName);
  } catch {
    return null;
  }
}

async function cleanupUpdateArtifacts({
  downloadsDir,
  sdkCacheDir,
  currentVersion,
  now = Date.now(),
  staleTempMs = 24 * 3600 * 1000,
  fsImpl = fs.promises,
  logger = console,
} = {}) {
  const result = { removed: [], kept: [], errors: [] };
  const log = (level, message) => {
    try { logger?.[level]?.(message); } catch {}
  };
  const recordError = (file, error) => {
    const message = `${file}: ${error?.message || String(error)}`;
    result.errors.push(message);
    log('warn', message);
  };
  const remove = async (file) => {
    let bytes = 0;
    try {
      const info = await fsImpl.stat(file);
      bytes = info.size;
    } catch {}
    try {
      await fsImpl.unlink(file);
      result.removed.push({ path: file, bytes });
      log('log', `removed update artifact ${file}`);
      return true;
    } catch (error) {
      recordError(file, error);
      return false;
    }
  };
  const scan = async (directory, mode) => {
    if (!directory) return;
    let names;
    try {
      names = await fsImpl.readdir(directory);
    } catch (error) {
      if (error?.code !== 'ENOENT') recordError(directory, error);
      return;
    }

    const files = [];
    for (const name of names) {
      const file = path.resolve(directory, name);
      try {
        const stat = await fsImpl.stat(file);
        if (stat.isFile()) files.push({ name, file, stat });
      } catch (error) {
        if (error?.code !== 'ENOENT') recordError(file, error);
      }
    }

    const packageFiles = new Map();
    const removedNames = new Set();
    let deferredBlockmap = null;
    let keptPendingPackage = false;
    for (const entry of files) {
      if (/^temp-/i.test(entry.name) || TEMP_PATTERN.test(entry.name)) {
        if (now - entry.stat.mtimeMs > staleTempMs) {
          if (await remove(entry.file)) removedNames.add(entry.name);
        } else result.kept.push(entry.file);
        continue;
      }
      if (mode === 'temp-only') continue;
      if (mode === 'pending' && /^current\.blockmap$/i.test(entry.name)) {
        deferredBlockmap = entry.file;
        continue;
      }
      const match = PACKAGE_PATTERN.exec(entry.name);
      if (match) {
        packageFiles.set(entry.name, { ...entry, version: match[2] });
        continue;
      }
      if (/\.(?:exe|zip)(?:\.blockmap)?$/i.test(entry.name)) result.kept.push(entry.file);
    }

    for (const [name, entry] of packageFiles) {
      let versionOrder;
      try { versionOrder = compareVersions(entry.version, currentVersion); } catch { versionOrder = 1; }
      if (versionOrder <= 0) {
        if (await remove(entry.file)) removedNames.add(name);
      } else {
        result.kept.push(entry.file);
        if (mode === 'pending') keptPendingPackage = true;
      }
    }

    if (mode === 'pending' && deferredBlockmap && !keptPendingPackage) {
      await remove(deferredBlockmap);
    }

    if (mode === 'pending') {
      const info = files.find((entry) => entry.name.toLowerCase() === 'update-info.json');
      if (info) {
        let fileName = null;
        try {
          const metadata = JSON.parse(await fsImpl.readFile(info.file, 'utf8'));
          if (typeof metadata?.fileName === 'string' && path.basename(metadata.fileName) === metadata.fileName) fileName = metadata.fileName;
        } catch {}
        if (fileName && removedNames.has(fileName)) await remove(info.file);
        else if (fileName && packageFiles.has(fileName)) result.kept.push(info.file);
      }
    }
  };

  try {
    await scan(downloadsDir, 'downloads');
    if (sdkCacheDir) {
      await scan(sdkCacheDir, 'temp-only');
      await scan(path.join(sdkCacheDir, 'pending'), 'pending');
    }
  } catch (error) {
    recordError(sdkCacheDir || downloadsDir || '', error);
  }
  return result;
}

module.exports = { resolveSdkCacheDir, cleanupUpdateArtifacts };
