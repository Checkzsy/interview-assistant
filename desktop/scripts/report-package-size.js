'use strict';

const fs = require('node:fs');
const path = require('node:path');

function compareEntries(left, right) {
  return right.bytes - left.bytes || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

function summarize(directory) {
  if (!fs.statSync(directory).isDirectory()) throw new Error(`Not a directory: ${directory}`);
  let totalBytes = 0;
  const topLevel = new Map();
  const twoLevel = new Map();

  function visit(current, segments) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      const relative = [...segments, entry.name];
      if (entry.isDirectory()) {
        visit(target, relative);
      } else if (entry.isFile()) {
        const bytes = fs.statSync(target).size;
        totalBytes += bytes;
        const first = relative[0];
        topLevel.set(first, (topLevel.get(first) || 0) + bytes);
        if (relative.length > 2) {
          const second = relative.slice(0, 2).join('/');
          twoLevel.set(second, (twoLevel.get(second) || 0) + bytes);
        }
      }
    }
  }

  visit(directory, []);
  return {
    totalBytes,
    topLevel: Array.from(topLevel, ([name, bytes]) => ({ path: name, bytes })).sort(compareEntries),
    twoLevel: Array.from(twoLevel, ([name, bytes]) => ({ path: name, bytes })).sort(compareEntries),
  };
}

module.exports = { summarize };

if (require.main === module) {
  try {
    const [directory, option, limit, ...extra] = process.argv.slice(2);
    if (!directory || directory === '--top') {
      throw new Error('Usage: node scripts/report-package-size.js <dir> [--top N]');
    }
    const top = option === undefined ? 15 : Number(limit);
    if (option !== undefined && (option !== '--top' || !/^\d+$/.test(limit || '') || !Number.isSafeInteger(top) || extra.length)) {
      throw new Error('--top requires a non-negative integer: <dir> [--top N]');
    }
    const summary = summarize(directory);
    const megabyte = 1024 * 1024;
    console.log(`total ${(summary.totalBytes / megabyte).toFixed(1)} MB`);
    for (const entry of [...summary.topLevel, ...summary.twoLevel].sort(compareEntries).slice(0, top)) {
      console.log(`${(entry.bytes / megabyte).toFixed(1)}  ${entry.path}`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
