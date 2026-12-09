const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  LAN_ACCESS_FILE,
  loadLanAccessEnabled,
  saveLanAccessEnabled,
} = require('./lan-access');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ia-lan-access-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('loadLanAccessEnabled defaults to true when preference file is missing', () => {
  withTempDir((dir) => {
    assert.equal(loadLanAccessEnabled(dir), true);
  });
});

test('saveLanAccessEnabled persists false and round-trips through loadLanAccessEnabled', () => {
  withTempDir((dir) => {
    const nested = path.join(dir, 'nested', 'userData');
    assert.equal(saveLanAccessEnabled(nested, false), true);

    const raw = fs.readFileSync(path.join(nested, LAN_ACCESS_FILE), 'utf8');
    assert.deepEqual(JSON.parse(raw), { enabled: false });
    assert.equal(loadLanAccessEnabled(nested), false);

    assert.equal(saveLanAccessEnabled(nested, true), true);
    assert.equal(loadLanAccessEnabled(nested), true);
  });
});

test('loadLanAccessEnabled falls back to true on corrupted JSON', () => {
  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, LAN_ACCESS_FILE), '{not-valid-json', 'utf8');
    assert.equal(loadLanAccessEnabled(dir), true);
  });
});

test('loadLanAccessEnabled falls back to true when enabled field is not a boolean', () => {
  withTempDir((dir) => {
    for (const payload of [
      JSON.stringify({ enabled: 'false' }),
      JSON.stringify({ enabled: 0 }),
      JSON.stringify({ enabled: null }),
      JSON.stringify({}),
      JSON.stringify([]),
    ]) {
      fs.writeFileSync(path.join(dir, LAN_ACCESS_FILE), payload, 'utf8');
      assert.equal(loadLanAccessEnabled(dir), true);
    }
  });
});

test('saveLanAccessEnabled returns false without throwing when fs write fails', () => {
  const failingWriteFs = {
    mkdirSync() {},
    writeFileSync() {
      throw new Error('disk full');
    },
  };
  assert.doesNotThrow(() => {
    assert.equal(saveLanAccessEnabled('/fake/userData', false, failingWriteFs), false);
  });

  const failingMkdirFs = {
    mkdirSync() {
      throw new Error('permission denied');
    },
    writeFileSync() {},
  };
  assert.doesNotThrow(() => {
    assert.equal(saveLanAccessEnabled('/fake/userData', true, failingMkdirFs), false);
  });
});
