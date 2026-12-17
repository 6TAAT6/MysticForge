// Gemini 原生协议在设置页必须显示为独立图片协议，避免误把请求发到 OpenAI Images。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '../static/api-settings.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '../static/js/api-settings.js'), 'utf8');

test('设置页提供 Gemini 原生图片协议选项', () => {
  assert.match(html, /<option value="gemini">图片：Gemini 原生<\/option>/);
  assert.match(html, /<option value="gemini-native">Gemini 原生协议<\/option>/);
  assert.match(js, /normalizeImageRequestMode[\s\S]*gemini/);
  assert.match(js, /gemini-native/);
  assert.match(js, /imageRequestModeLabel[\s\S]*Gemini 原生/);
});
