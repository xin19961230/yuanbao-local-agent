// 真实页面冒烟证据：tools/smoke-real-page.js 产出的快照必须全绿。
// 快照缺失时跳过（新克隆的仓库可能还没跑过线上冒烟）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const FILE = path.join(ROOT, 'test', 'fixtures', 'probe', 'real-page-smoke.json');

test('真实页面冒烟：脚本注入线上元宝无异常且选择器命中', (t) => {
  if (!fs.existsSync(FILE)) {
    t.skip('尚无线上冒烟快照，先运行 npm run smoke:page');
    return;
  }
  const r = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  assert.equal(r.ok, true, '线上冒烟未通过');
  assert.equal(r.checks.scriptLoaded, true);
  assert.equal(r.checks.inputHit, true);
  assert.equal(r.checks.sendHit, true);
  assert.equal(r.checks.newChatHit, true);
  assert.equal(r.checks.captureInstalled, true);
  assert.equal(r.checks.noScriptError, true);
  assert.match(r.url, /yuanbao\.tencent\.com/);
});
