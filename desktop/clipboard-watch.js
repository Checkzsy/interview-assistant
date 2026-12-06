const { createHash } = require('node:crypto');

const DEFAULT_INTERVAL_MS = 800;
const MIN_TEXT_LENGTH = 4;
const MAX_TEXT_LENGTH = 10000;

function normalizeClipboardText(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/\r\n/g, '\n').trim();
}

function hashText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Polls the clipboard and announces new text once. The first successful poll
 * seeds the current clipboard so enabling the watcher never fires for text the
 * user copied before opting in. The watcher never stores clipboard contents
 * beyond the last hash and the payload handed to onText.
 */
function createClipboardWatcher({
  readText,
  onText,
  intervalMs = DEFAULT_INTERVAL_MS,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
}) {
  let timer = null;
  let enabled = false;
  let seeded = false;
  let lastHash = null;

  function poll() {
    if (!enabled) return;
    let raw;
    try {
      raw = readText();
    } catch {
      return;
    }
    const text = normalizeClipboardText(raw);
    if (!text) {
      if (!seeded) {
        seeded = true;
        lastHash = null;
      }
      return;
    }
    const hash = hashText(text);
    const changed = hash !== lastHash;
    lastHash = hash;
    if (!seeded) {
      seeded = true;
      return;
    }
    if (!changed) return;
    if (text.length < MIN_TEXT_LENGTH || text.length > MAX_TEXT_LENGTH) return;
    onText({ text, hash });
  }

  function start() {
    if (enabled) return;
    enabled = true;
    seeded = false;
    lastHash = null;
    poll();
    timer = setIntervalFn(poll, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (!enabled) return;
    enabled = false;
    if (timer !== null) {
      clearIntervalFn(timer);
      timer = null;
    }
  }

  return {
    start,
    stop,
    poll,
    isEnabled: () => enabled,
  };
}

module.exports = {
  createClipboardWatcher,
  normalizeClipboardText,
  hashText,
  DEFAULT_INTERVAL_MS,
  MIN_TEXT_LENGTH,
  MAX_TEXT_LENGTH,
};
