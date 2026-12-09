'use strict';

// 悬浮窗标题中立性回归（纯文本读取，不 require electron）：
//  - 窗口标题不得写入产品名（窗口枚举 EnumWindows/GetWindowText 可直接读到）
//  - 页面 <title> 的覆盖必须被 page-title-updated 阻断，且注册在 loadURL 之前
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MAIN_SOURCE = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function extractBracedBody(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start !== -1, `未找到 ${marker}`);
  const open = source.indexOf('{', start);
  assert.ok(open !== -1, `${marker} 缺少函数体`);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error(`${marker} 函数体括号不匹配`);
}

function overlayBody() {
  return extractBracedBody(stripComments(MAIN_SOURCE), 'function createOverlayWindow()');
}

test('overlay window title is empty and carries no product name', () => {
  const body = overlayBody();
  assert.match(body, /title:\s*''/, '悬浮窗必须显式设置空标题');
  assert.doesNotMatch(
    body,
    /title:\s*`\$\{APP_DISPLAY_NAME\}/,
    '悬浮窗标题不得拼接产品名',
  );
});

test('page-title-updated is blocked before loadURL so the page title cannot leak', () => {
  const body = overlayBody();
  const handler = body.indexOf("on('page-title-updated'");
  assert.ok(handler !== -1, '悬浮窗必须监听 page-title-updated');
  const guard = body.slice(handler, handler + 160);
  assert.match(guard, /preventDefault\(\)/, 'page-title-updated 必须 preventDefault');

  const loadUrl = body.indexOf('loadURL(');
  assert.ok(loadUrl !== -1, '悬浮窗必须加载页面');
  assert.ok(
    handler < loadUrl,
    'page-title-updated 必须注册在 loadURL 之前，否则首个页面标题会先写入窗口',
  );
});
