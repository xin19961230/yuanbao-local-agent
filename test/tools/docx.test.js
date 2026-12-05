import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_LIMITS } from '../../bridge/config.js';
import { createPolicy } from '../../bridge/policy.js';
import { createWorkspaceManager } from '../../bridge/workspace.js';
import { readDoc } from '../../bridge/tools/doc-read.js';
import { buildDocx } from '../helpers/zip.js';

const ROOT = path.dirname(path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))));
const REAL_DOCX = path.join(ROOT, 'test', 'fixtures', 'docx', 'demo.docx');

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-docx-'));
  const cfg = { allowedRoots: [root], defaultWorkspace: root, limits: { ...DEFAULT_LIMITS } };
  const policy = createPolicy({ allowedRoots: [root], mode: 'guarded' });
  const workspace = createWorkspaceManager({ cfg, policy });
  return { root, ctx: { cfg, policy, workspace } };
}

test('read_doc(docx)：合成表格与段落完整提取（保留 Markdown 表格）', async () => {
  const { root, ctx } = setup();
  const file = path.join(root, 't.docx');
  const body = `
    <w:p><w:r><w:t>第一段标题</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>名称</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>值</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>100</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  `;
  fs.writeFileSync(file, buildDocx(body));
  const r = await readDoc.run({ path: 't.docx', start: 0, limit: 4000 }, ctx);
  assert.equal(r.format, 'docx');
  assert.equal(r.unit, 'paragraph');
  assert.equal(r.tables, 1);
  assert.match(r.text, /第一段标题/);
  assert.match(r.text, /\| 名称 \| 值 \|/);
  assert.match(r.text, /\| A \| 100 \|/);
});

test('read_doc(docx)：真实 1.3MB demo.docx 分页遍历不死循环且越界报 BAD_REQUEST', async () => {
  const { root, ctx } = setup();
  const file = path.join(root, 'demo.docx');
  fs.copyFileSync(REAL_DOCX, file);

  let start = 0;
  let totalRead = 0;
  let pages = 0;
  for (let i = 0; i < 100; i++) {
    const r = await readDoc.run({ path: 'demo.docx', start, limit: 4000 }, ctx);
    totalRead += r.count;
    pages++;
    if (!r.truncated) break;
    assert.ok(r.next.start > start);
    start = r.next.start;
  }
  assert.ok(pages > 2);
  const meta = await readDoc.run({ path: 'demo.docx', start: 0, limit: 4000 }, ctx);
  assert.equal(totalRead, meta.total);

  await assert.rejects(
    () => readDoc.run({ path: 'demo.docx', start: 999999 }, ctx),
    (e) => e.code === 'BAD_REQUEST',
  );
});

test('read_doc(docx)：加密 OLE 与非 zip 均报 BAD_DOC', async () => {
  const { root, ctx } = setup();
  const enc = path.join(root, 'enc.docx');
  fs.writeFileSync(enc, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]));
  await assert.rejects(() => readDoc.run({ path: 'enc.docx' }, ctx), (e) => e.code === 'BAD_DOC');

  const bad = path.join(root, 'bad.docx');
  fs.writeFileSync(bad, 'not a zip');
  await assert.rejects(() => readDoc.run({ path: 'bad.docx' }, ctx), (e) => e.code === 'BAD_DOC');
});
