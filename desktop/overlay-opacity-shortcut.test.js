'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_SHORTCUTS } = require('./shortcuts');

const MAIN_SOURCE = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const PRELOAD_SOURCE = fs.readFileSync(path.join(__dirname, 'preload.js'), 'utf8');
const FRONTEND_SHORTCUTS = fs.readFileSync(
  path.join(__dirname, '..', 'frontend', 'src', 'lib', 'shortcuts.ts'),
  'utf8',
);

test('cycleOverlayOpacity has a dedicated default key and unique binding', () => {
  const shortcut = DEFAULT_SHORTCUTS.cycleOverlayOpacity;
  assert.ok(shortcut);
  assert.equal(shortcut.action, 'cycleOverlayOpacity');
  assert.equal(shortcut.defaultKey, 'CommandOrControl+Shift+O');
  const keys = Object.values(DEFAULT_SHORTCUTS).map((entry) => entry.defaultKey);
  assert.equal(keys.filter((key) => key === shortcut.defaultKey).length, 1);
});

test('frontend and desktop shortcut definitions stay in sync', () => {
  assert.match(FRONTEND_SHORTCUTS, /cycleOverlayOpacity:/);
  assert.match(FRONTEND_SHORTCUTS, /defaultKey: 'CommandOrControl\+Shift\+O'/);
  assert.match(FRONTEND_SHORTCUTS, /循环切换悬浮窗不透明度/);
});

test('opacity shortcut routes to the main window renderer that persists prefs', () => {
  assert.match(MAIN_SOURCE, /VISIBLE_OVERLAY_SHORTCUT_ACTIONS[^\n]*cycleOverlayOpacity/);
  assert.match(MAIN_SOURCE, /cycleOverlayOpacity:\s*\(\)\s*=>\s*\{[\s\S]*?notifyMainWindow\('cycle-overlay-opacity'\)/);
  assert.match(MAIN_SOURCE, /overlayOpacityBlockedUntil/);
  assert.match(PRELOAD_SOURCE, /onCycleOverlayOpacity/);
  assert.match(PRELOAD_SOURCE, /ipcRenderer\.on\('cycle-overlay-opacity'/);
});
