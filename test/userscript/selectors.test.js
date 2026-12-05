// 选择器回归：把"线上是否还有效"变成可判定断言，而不是靠记忆。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'probe', '2026-12-03.json');
const ADAPTER = path.join(ROOT, 'userscript', 'adapters', 'dom-adapter.js');

test('选择器：首选 input/send 在最近一次真实探测里必须命中', () => {
  const probe = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  const src = fs.readFileSync(ADAPTER, 'utf8');

  const inputBlock = /input:\s*\[([\s\S]*?)\]/.exec(src);
  const sendBlock = /send:\s*\[([\s\S]*?)\]/.exec(src);
  assert.ok(inputBlock && sendBlock, '解析不到选择器表');

  const firstInput = /'([^']+)'/.exec(inputBlock[1])[1];
  const firstSend = /'([^']+)'/.exec(sendBlock[1])[1];

  assert.ok(probe.selectors[firstInput] > 0, `首选 input 选择器失效：${firstInput}`);
  assert.ok(probe.selectors[firstSend] > 0, `首选 send 选择器失效：${firstSend}`);
});

test('选择器：输入框仍是 Quill（结构假设未失效）', () => {
  const probe = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  assert.equal(probe.selectors['div[contenteditable="true"]'] >= 1, true);
  assert.ok(probe.candidates.some((c) => String(c.cls).includes('ql-editor')));
});
