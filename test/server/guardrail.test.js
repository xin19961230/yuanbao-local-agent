import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGuardrail, middleTruncate } from '../../bridge/guardrail.js';
import { createHandleStore } from '../../bridge/handle-store.js';
import { startTestServer } from '../helpers/server.js';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-guardrail-home-'));
process.env.YBA_HOME = HOME;

function tinyPngBase64() {
  const buf = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(220, 7),
  ]);
  return buf.toString('base64');
}

test('guardrail：超长字符串中间截断，保留头尾与提示', () => {
  const text = 'A'.repeat(6000) + 'B'.repeat(12000) + 'C'.repeat(6000);
  const out = middleTruncate(text, 16000);
  assert.ok(out.length < text.length);
  assert.match(out, /YBA Guardrail/);
  assert.match(out, /已截断中间/);
  assert.ok(out.startsWith('A'));
  assert.ok(out.endsWith('C'));
});

test('guardrail：data URL 与 base64Data 图片落盘，返回值不含 Base64', () => {
  const b64 = tinyPngBase64();
  const handles = createHandleStore();
  const guard = createGuardrail({ cfg: { context: { guardrailMaxChars: 16000 } }, handles });
  const out = guard.apply(
    { shot: `data:image/png;base64,${b64}`, base64Data: b64 },
    { sourceTool: 'read_doc' },
  );
  assert.match(out.shot, /图片已保存至本地/);
  assert.ok(!out.shot.includes(b64.slice(0, 40)));
  assert.ok(out.base64DataSavedPath);
  assert.ok(fs.existsSync(out.base64DataSavedPath.replace(/\//g, path.sep)));
  assert.ok(!String(out.base64Data || '').includes(b64));
});

test('guardrail：大列表句柄化，read_result 支持 offset/filter', () => {
  const handles = createHandleStore({ limit: 10, ttlMs: 60000 });
  const guard = createGuardrail({ cfg: { context: { guardrailMaxChars: 16000, handleThreshold: 2 } }, handles });
  const files = Array.from({ length: 5 }, (_, i) => ({ path: `f${i}.txt`, size: i }));
  const out = guard.apply({ files, count: 5 }, { sourceTool: 'list_files' });
  assert.equal(out.files.length, 3);
  assert.equal(out.total, 5);
  assert.match(out.result_id, /^hnd_/);
  assert.match(out.hint, /read_result/);

  const page = handles.read(out.result_id, { offset: 2, limit: 2 });
  assert.equal(page.items.length, 2);
  assert.equal(page.next_offset, 4);
  assert.equal(page.has_more, true);

  const filtered = handles.read(out.result_id, { filter: 'f3' });
  assert.equal(filtered.items.length, 1);
  assert.equal(filtered.items[0].path, 'f3.txt');

  const byObj = handles.read(out.result_id, { filter: { size: 4 } });
  assert.equal(byObj.items.length, 1);
});

test('handle-store：150 上限淘汰最旧，TTL 过期返回 null', () => {
  let clock = 1000;
  const store = createHandleStore({ limit: 2, ttlMs: 100, now: () => clock });
  const a = store.create('t', [1]);
  clock += 10;
  const b = store.create('t', [2]);
  clock += 10;
  const c = store.create('t', [3]);
  assert.equal(store.read(a), null, '最旧句柄应被淘汰');
  assert.ok(store.read(b));
  assert.ok(store.read(c));
  clock += 200;
  assert.equal(store.read(b), null, '过期句柄应返回 null');
});

test('/exec 出口：list_files 大列表句柄化，read_result 能翻页', async () => {
  const s = await startTestServer({ overrides: { risk: { mode: 'full' } } });
  try {
    for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(s.root, `f${i}.txt`), 'x');
    const list = await s.request('POST', '/exec', {
      body: { id: 'g-list', name: 'list_files', args: { path: '.', depth: 1 } },
    });
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.status, 'ok');
    assert.match(list.body.data.result_id, /^hnd_/);
    assert.ok(list.body.data.total >= 30);
    assert.equal(list.body.data.files.length, 3);

    const page = await s.request('POST', '/exec', {
      body: {
        id: 'g-read',
        name: 'read_result',
        args: { result_id: list.body.data.result_id, offset: 3, limit: 2 },
      },
    });
    assert.equal(page.status, 200, JSON.stringify(page.body));
    assert.equal(page.body.status, 'ok');
    assert.equal(page.body.data.items.length, 2);
    assert.equal(page.body.data.offset, 3);
  } finally {
    await s.close();
  }
});

test('/tools：20 个工具都暴露四个 annotations，且 run_script 为 destructive', async () => {
  const s = await startTestServer({ overrides: { risk: { mode: 'full' } } });
  try {
    const r = await s.request('GET', '/tools');
    assert.equal(r.status, 200);
    assert.equal(r.body.tools.length, 20);
    for (const t of r.body.tools) {
      assert.ok(t.annotations, `${t.name} 缺少 annotations`);
      for (const key of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
        assert.equal(typeof t.annotations[key], 'boolean', `${t.name}.${key}`);
      }
    }
    const read = r.body.tools.find((t) => t.name === 'read_file');
    assert.equal(read.annotations.readOnlyHint, true);
    const script = r.body.tools.find((t) => t.name === 'run_script');
    assert.equal(script.annotations.destructiveHint, true);
    assert.equal(script.annotations.openWorldHint, true);
  } finally {
    await s.close();
  }
});
