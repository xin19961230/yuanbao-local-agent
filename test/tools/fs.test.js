import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_LIMITS } from '../../bridge/config.js';
import { createPolicy } from '../../bridge/policy.js';
import { listFiles } from '../../bridge/tools/fs-list.js';
import { readFile } from '../../bridge/tools/fs-read.js';
import { writeFile } from '../../bridge/tools/fs-write.js';
import { deleteFile } from '../../bridge/tools/fs-delete.js';
import { moveFile } from '../../bridge/tools/fs-move.js';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-fs-'));
  const policy = createPolicy({ allowedRoots: [root], mode: 'guarded' });
  return { root, ctx: { policy, cfg: { limits: { ...DEFAULT_LIMITS } } } };
}

test('list_files：列出并过滤', () => {
  const { root, ctx } = setup();
  fs.writeFileSync(path.join(root, 'a.docx'), 'x');
  fs.writeFileSync(path.join(root, 'b.txt'), 'y');
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'sub', 'c.docx'), 'z');

  const all = listFiles.run({ path: root }, ctx);
  assert.equal(all.files.length, 4);
  assert.ok(all.files.some((f) => f.isDir));

  const shallow = listFiles.run({ path: root, depth: 1 }, ctx);
  assert.equal(shallow.files.length, 3);

  const docx = listFiles.run({ path: root, pattern: '*.docx' }, ctx);
  assert.equal(docx.files.length, 2);

  const rec = listFiles.run({ path: root, pattern: '*.docx', recursive: true }, ctx);
  assert.equal(rec.files.length, 2);
});

test('read_file：按行号窗口读取与 next.start_line 续读指针', () => {
  const { root, ctx } = setup();
  const file = path.join(root, 'a.txt');
  fs.writeFileSync(file, 'line1\nline2\nline3\nline4\nline5');

  const r1 = readFile.run({ path: file, start_line: 1, end_line: 2 }, ctx);
  assert.equal(r1.content, '1| line1\n2| line2');
  assert.equal(r1.lines, '1-2/5');
  assert.equal(r1.total_lines, 5);
  assert.equal(r1.truncated, true);
  assert.equal(r1.more, true);
  assert.deepEqual(r1.next, { start_line: 3 });

  const r2 = readFile.run({ path: file, start_line: r1.next.start_line, end_line: 5 }, ctx);
  assert.equal(r2.content, '3| line3\n4| line4\n5| line5');
  assert.equal(r2.truncated, false);
  assert.equal(r2.next, undefined);
});

test('read_file：单行超限截断与越界报 BAD_REQUEST', () => {
  const { root, ctx } = setup();
  const file = path.join(root, 'long.txt');
  fs.writeFileSync(file, 'a'.repeat(1500));
  const r = readFile.run({ path: file }, ctx);
  assert.match(r.content, /\.\.\.\[truncated\]$/);
  assert.throws(() => readFile.run({ path: file, start_line: 99 }, ctx), (e) => e.code === 'BAD_REQUEST');
});

test('read_file：二进制拒绝', () => {
  const { root, ctx } = setup();
  const file = path.join(root, 'b.bin');
  fs.writeFileSync(file, Buffer.from([0x41, 0x00, 0x42]));
  assert.throws(() => readFile.run({ path: file }, ctx), (e) => e.code === 'BINARY_FILE');
});

test('read_file：GBK 文本自动识别（中文 Windows 常见）', () => {
  const { root, ctx } = setup();
  const file = path.join(root, 'gbk.txt');
  fs.writeFileSync(file, Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]));
  const r = readFile.run({ path: file }, ctx);
  assert.equal(r.encoding, 'gbk');
  assert.equal(r.content, '1| 中文测试');
});

test('read_file：带 BOM 的 UTF-8', () => {
  const { root, ctx } = setup();
  const file = path.join(root, 'bom.txt');
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('你好', 'utf8')]));
  const r = readFile.run({ path: file }, ctx);
  assert.equal(r.encoding, 'utf-8-bom');
  assert.equal(r.content, '1| 你好');
});

test('write_file：create 不覆盖已有文件 + 自动建父目录', () => {
  const { root, ctx } = setup();
  const file = path.join(root, 'nested', 'dir', 'new.txt');
  const prepared = writeFile.prepare({ path: file, content: 'hello', mode: 'create' }, ctx);
  const r = writeFile.run(prepared, ctx);
  assert.equal(r.created, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'hello');
  assert.throws(() => writeFile.prepare({ path: file, content: 'x', mode: 'create' }, ctx), (e) => e.code === 'DEST_EXISTS');
});

test('write_file：overwrite 原子替换 + append', () => {
  const { root, ctx } = setup();
  const file = path.join(root, 'a.txt');
  fs.writeFileSync(file, 'old');
  let prepared = writeFile.prepare({ path: file, content: 'new', mode: 'overwrite' }, ctx);
  writeFile.run(prepared, ctx);
  assert.equal(fs.readFileSync(file, 'utf8'), 'new');

  prepared = writeFile.prepare({ path: file, content: '+more', mode: 'append' }, ctx);
  writeFile.run(prepared, ctx);
  assert.equal(fs.readFileSync(file, 'utf8'), 'new+more');
  assert.equal(fs.readdirSync(root).filter((f) => f.includes('.yba-tmp')).length, 0);
});

test('write_file：确认后文件被改 → STATE_CHANGED 且不写入', () => {
  const { root, ctx } = setup();
  const file = path.join(root, 'a.txt');
  fs.writeFileSync(file, 'v1');
  const prepared = writeFile.prepare({ path: file, content: 'v2', mode: 'overwrite' }, ctx);
  fs.writeFileSync(file, 'changed-by-user');
  assert.throws(() => writeFile.run(prepared, ctx), (e) => e.code === 'STATE_CHANGED');
  assert.equal(fs.readFileSync(file, 'utf8'), 'changed-by-user');
});

test('delete_file：移入同卷回收站并可查 manifest', () => {
  const { root, ctx } = setup();
  const file = path.join(root, 'gone.txt');
  fs.writeFileSync(file, 'bye');
  const prepared = deleteFile.prepare({ path: file }, ctx);
  const r = deleteFile.run(prepared, ctx);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(r.trashed_to, 'utf8'), 'bye');
  const manifest = fs.readFileSync(path.join(root, '.yba-trash', 'manifest.jsonl'), 'utf8');
  assert.match(manifest, /gone\.txt/);
});

test('delete_file：目录也能移入回收站', () => {
  const { root, ctx } = setup();
  const dir = path.join(root, 'd');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'x.txt'), '1');
  const prepared = deleteFile.prepare({ path: dir }, ctx);
  deleteFile.run(prepared, ctx);
  assert.equal(fs.existsSync(dir), false);
});

test('move_file：目标存在则拒绝覆盖，正常移动成功', () => {
  const { root, ctx } = setup();
  const a = path.join(root, 'a.txt');
  const b = path.join(root, 'b.txt');
  const c = path.join(root, 'c.txt');
  fs.writeFileSync(a, 'A');
  fs.writeFileSync(b, 'B');
  assert.throws(() => moveFile.prepare({ from: a, to: b }, ctx), (e) => e.code === 'DEST_EXISTS');
  assert.equal(fs.readFileSync(b, 'utf8'), 'B');

  const prepared = moveFile.prepare({ from: a, to: c }, ctx);
  const r = moveFile.run(prepared, ctx);
  assert.equal(r.bytes, 1);
  assert.equal(fs.existsSync(a), false);
  assert.equal(fs.readFileSync(c, 'utf8'), 'A');
});

test('工具：路径不存在时给出父目录提示；根外路径在 guarded 模式一律拒绝', () => {
  const { root, ctx } = setup();
  const missing = path.join(root, 'no-such-dir');
  assert.throws(
    () => listFiles.run({ path: missing }, ctx),
    (e) => e.code === 'NOT_FOUND' && /父目录/.test(e.hint || ''),
  );

  const outside = path.join(os.tmpdir(), 'yba-outside.txt');
  fs.writeFileSync(outside, 'x');
  assert.throws(() => readFile.run({ path: outside }, ctx), (e) => e.code === 'PATH_OUTSIDE_ROOTS');
  assert.throws(() => writeFile.prepare({ path: outside, content: 'y' }, ctx), (e) => e.code === 'PATH_OUTSIDE_ROOTS');
});
