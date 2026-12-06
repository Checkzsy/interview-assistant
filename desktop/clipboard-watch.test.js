const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createClipboardWatcher,
  normalizeClipboardText,
  DEFAULT_INTERVAL_MS,
  MIN_TEXT_LENGTH,
  MAX_TEXT_LENGTH,
} = require('./clipboard-watch');

function harness(initial = '') {
  let text = initial;
  const notified = [];
  const scheduled = [];
  const cleared = [];
  const watcher = createClipboardWatcher({
    readText: () => text,
    onText: (payload) => notified.push(payload),
    setIntervalFn: (fn, ms) => {
      scheduled.push({ fn, ms });
      return scheduled.length;
    },
    clearIntervalFn: (id) => cleared.push(id),
  });
  return {
    watcher,
    notified,
    scheduled,
    cleared,
    setText: (value) => {
      text = value;
    },
  };
}

test('normalizeClipboardText trims, normalizes CRLF, and tolerates non-strings', () => {
  assert.equal(normalizeClipboardText('  hello\r\nworld  '), 'hello\nworld');
  assert.equal(normalizeClipboardText(null), '');
  assert.equal(normalizeClipboardText(undefined), '');
  assert.equal(normalizeClipboardText(42), '');
});

test('start seeds the current clipboard without notifying and polls on the configured interval', () => {
  const h = harness('already copied text');
  h.watcher.start();
  assert.equal(h.notified.length, 0);
  assert.equal(h.scheduled.length, 1);
  assert.equal(h.scheduled[0].ms, DEFAULT_INTERVAL_MS);

  h.setText('  New\r\nquestion  ');
  h.scheduled[0].fn();

  assert.equal(h.notified.length, 1);
  assert.equal(h.notified[0].text, 'New\nquestion');
  assert.match(h.notified[0].hash, /^[a-f0-9]{64}$/);
});

test('repeated identical clipboard content is only announced once', () => {
  const h = harness('seed');
  h.watcher.start();
  h.setText('same question');
  h.scheduled[0].fn();
  h.scheduled[0].fn();
  h.scheduled[0].fn();
  assert.equal(h.notified.length, 1);
});

test('short, blank and oversized clipboard text is ignored', () => {
  const h = harness('');
  h.watcher.start();

  h.setText('   ');
  h.scheduled[0].fn();
  h.setText('a'.repeat(MIN_TEXT_LENGTH - 1));
  h.scheduled[0].fn();
  h.setText('x'.repeat(MAX_TEXT_LENGTH + 1));
  h.scheduled[0].fn();
  assert.equal(h.notified.length, 0);

  h.setText('a real question');
  h.scheduled[0].fn();
  assert.equal(h.notified.length, 1);
});

test('stop clears the interval and suppresses notifications; restart re-seeds', () => {
  const h = harness('baseline');
  h.watcher.start();
  h.setText('first question');
  h.scheduled[0].fn();
  assert.equal(h.notified.length, 1);

  h.watcher.stop();
  assert.equal(h.cleared.length, 1);
  assert.equal(h.watcher.isEnabled(), false);

  h.setText('second question');
  h.scheduled[0].fn();
  assert.equal(h.notified.length, 1);

  h.watcher.start();
  assert.equal(h.notified.length, 1);
  h.setText('third question');
  h.scheduled[1].fn();
  assert.equal(h.notified.length, 2);
  assert.equal(h.notified[1].text, 'third question');
});

test('a clipboard read failure does not throw and does not announce text', () => {
  let attempt = 0;
  const notified = [];
  const watcher = createClipboardWatcher({
    readText: () => {
      attempt += 1;
      if (attempt === 1) throw new Error('clipboard busy');
      return 'recovered question';
    },
    onText: (payload) => notified.push(payload),
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });

  assert.doesNotThrow(() => watcher.start());
  assert.equal(notified.length, 0);
  assert.doesNotThrow(() => watcher.poll());
  assert.equal(notified.length, 0);
});
