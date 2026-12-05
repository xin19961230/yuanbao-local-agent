import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_LIMITS } from '../../bridge/config.js';
import { createPolicy } from '../../bridge/policy.js';
import { createWorkspaceManager } from '../../bridge/workspace.js';
import { closeDocCaches, readDoc } from '../../bridge/tools/doc-read.js';
import { buildPdf } from '../helpers/pdf.js';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-pdf-'));
  const cfg = { allowedRoots: [root], defaultWorkspace: root, limits: { ...DEFAULT_LIMITS } };
  const policy = createPolicy({ allowedRoots: [root], mode: 'guarded' });
  const workspace = createWorkspaceManager({ cfg, policy });
  return { root, ctx: { cfg, policy, workspace } };
}

test('read_doc(pdf)：单页文本抽取（start=0 自动归一为 1）', async () => {
  const { root, ctx } = setup();
  const file = path.join(root, 'a.pdf');
  fs.writeFileSync(file, buildPdf(['Hello PDF from fixture']));
  try {
    const r = await readDoc.run({ path: file, start: 0 }, ctx);
    assert.equal(r.format, 'pdf');
    assert.equal(r.unit, 'page');
    assert.equal(r.start, 1);
    assert.equal(r.total, 1);
    assert.equal(r.text_layer, true);
    assert.match(r.text, /Hello PDF from fixture/);
    assert.equal(r.truncated, false);
    assert.equal(r.next, undefined);
  } finally {
    await closeDocCaches();
  }
});

test('read_doc(pdf)：按字符预算分页并给出 next.start，越界报 BAD_REQUEST', async () => {
  const { root, ctx } = setup();
  const file = path.join(root, 'multi.pdf');
  const p1 = 'PageOne '.repeat(35);
  const p2 = 'PageTwo '.repeat(35);
  const p3 = 'PageThree '.repeat(35);
  fs.writeFileSync(file, buildPdf([p1, p2, p3]));
  try {
    const r1 = await readDoc.run({ path: file, start: 1, limit: 20 }, ctx);
    assert.equal(r1.total, 3);
    assert.equal(r1.count, 1);
    assert.match(r1.text, /PageOne/);
    assert.equal(r1.truncated, true);
    assert.deepEqual(r1.next, { start: 2 });

    const r2 = await readDoc.run({ path: file, start: r1.next.start, limit: 20 }, ctx);
    assert.match(r2.text, /PageTwo/);
    assert.deepEqual(r2.next, { start: 3 });

    await assert.rejects(() => readDoc.run({ path: file, start: 99 }, ctx), (e) => e.code === 'BAD_REQUEST');
  } finally {
    await closeDocCaches();
  }
});

test('read_doc(pdf)：无文本层（扫描件）显式标记', async () => {
  const { root, ctx } = setup();
  const file = path.join(root, 'scan.pdf');
  fs.writeFileSync(file, buildPdf(['']));
  try {
    const r = await readDoc.run({ path: file }, ctx);
    assert.equal(r.text_layer, false);
    assert.match(r.warning, /文本层|OCR/);
  } finally {
    await closeDocCaches();
  }
});

test('read_doc(pdf)：非 PDF 报 BAD_DOC，根外路径被拒', async () => {
  const { root, ctx } = setup();
  const file = path.join(root, 'bad.pdf');
  fs.writeFileSync(file, 'this is not a pdf');
  await assert.rejects(() => readDoc.run({ path: file }, ctx), (e) => e.code === 'BAD_DOC');

  const outside = path.join(os.tmpdir(), 'yba-outside.pdf');
  fs.writeFileSync(outside, buildPdf(['x']));
  await assert.rejects(() => readDoc.run({ path: outside }, ctx), (e) => e.code === 'PATH_OUTSIDE_ROOTS');
});
