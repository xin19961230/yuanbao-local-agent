import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_LIMITS } from '../../bridge/config.js';
import { createPolicy } from '../../bridge/policy.js';
import { createSnapshotManager } from '../../bridge/snapshot.js';
import { createWorkspaceManager } from '../../bridge/workspace.js';
import { globFiles } from '../../bridge/tools/fs-glob.js';
import { grepSearch } from '../../bridge/tools/fs-grep.js';
import { editFile } from '../../bridge/tools/fs-edit.js';
import { writeFile } from '../../bridge/tools/fs-write.js';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-code-'));
  const cfg = {
    allowedRoots: [root],
    defaultWorkspace: root,
    workspaces: [{ name: 'w', path: root }],
    limits: { ...DEFAULT_LIMITS },
  };
  const policy = createPolicy({ allowedRoots: [root], mode: 'guarded' });
  const workspace = createWorkspaceManager({ cfg, policy });
  const snapshots = createSnapshotManager({
    dir: path.join(root, '.snaps'),
    maxSnapshots: 10,
    maxSnapshotBytes: 1024 * 1024,
    policy,
  });
  return { root, ctx: { cfg, policy, workspace, snapshots } };
}

test('glob_files：按 glob 定位并跳过忽略目录', () => {
  const { root, ctx } = setup();
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1;');
  fs.writeFileSync(path.join(root, 'src', 'b.js'), 'const b = 2;');
  fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'c.ts'), 'ignored');

  const r = globFiles.run({ pattern: '**/*.ts', path: '.' }, ctx);
  assert.deepEqual(r.files.map((f) => f.path), ['src/a.ts']);
});

test('grep_search：检索命中并阻断 --pre= 选项注入', () => {
  const { root, ctx } = setup();
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'srv.js'), 'function createServer() {}\nconst x = "--pre=calc.exe";\n');

  const r = grepSearch.run({ query: 'createServer', path: '.', glob: '*.js' }, ctx);
  assert.equal(r.matches.length, 1);
  assert.equal(r.matches[0].file, 'src/srv.js');
  assert.equal(r.matches[0].line, 1);

  // --pre= 作为 query 只能按字面量搜索，绝不能被 rg 当选项执行
  const evil = grepSearch.run({ query: '--pre=calc.exe', path: '.' }, ctx);
  assert.equal(evil.matches.length, 1);
  assert.equal(evil.matches[0].line, 2);
});

test('edit_file：多 hunk 逆序原子替换 + 保留 BOM 与 CRLF + 跨卷风格回滚', () => {
  const { root, ctx } = setup();
  const file = path.join(root, 'win.js');
  const original = '\uFEFFconst a = 1;\r\nconst b = 2;\r\n';
  fs.writeFileSync(file, original, 'utf8');

  const prep = editFile.prepare(
    {
      path: 'win.js',
      edits: [
        { old_str: 'const a = 1;', new_str: 'const a = 10;\nconst mid = "const b = 2;";' },
        { old_str: 'const b = 2;', new_str: 'const b = 20;' },
      ],
    },
    ctx,
  );
  const res = editFile.run(prep, ctx);
  assert.equal(res.hunks, 2);
  assert.ok(res.snapshot_id);
  assert.match(res.diff, /-const a = 1;/);

  const afterBuf = fs.readFileSync(file);
  assert.equal(afterBuf[0], 0xef);
  assert.equal(afterBuf[1], 0xbb);
  assert.equal(afterBuf[2], 0xbf);
  assert.equal(afterBuf.subarray(3).toString('utf8'), 'const a = 10;\r\nconst mid = "const b = 2;";\r\nconst b = 20;\r\n');

  // 一键回滚恢复精确原内容
  const rb = ctx.snapshots.rollback(res.snapshot_id);
  assert.equal(rb.restored, 'reverted');
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('edit_file：0 次匹配报 PATCH_NOT_FOUND，多次匹配报 PATCH_AMBIGUOUS 且无副作用', () => {
  const { root, ctx } = setup();
  const file = path.join(root, 'dup.js');
  fs.writeFileSync(file, 'x = 1;\nx = 1;\n');

  assert.throws(
    () => editFile.prepare({ path: 'dup.js', edits: [{ old_str: 'nope', new_str: 'y' }] }, ctx),
    (e) => e.code === 'PATCH_NOT_FOUND',
  );
  assert.throws(
    () => editFile.prepare({ path: 'dup.js', edits: [{ old_str: 'x = 1;', new_str: 'y' }] }, ctx),
    (e) => e.code === 'PATCH_AMBIGUOUS',
  );
});

test('snapshot：新建文件撤销移入 .yba-trash；外部修改后拒绝静默回滚', () => {
  const { root, ctx } = setup();
  const prep = writeFile.prepare({ path: 'created.txt', content: 'v1', mode: 'create' }, ctx);
  const res = writeFile.run(prep, ctx);
  assert.equal(fs.existsSync(path.join(root, 'created.txt')), true);

  // 外部改写后拒绝回滚
  fs.writeFileSync(path.join(root, 'created.txt'), 'tampered');
  assert.throws(() => ctx.snapshots.rollback(res.snapshot_id), (e) => e.code === 'STATE_CHANGED');

  // force 回滚移入回收站
  const rb = ctx.snapshots.rollback(res.snapshot_id, { force: true });
  assert.equal(rb.restored, 'trashed');
  assert.equal(fs.existsSync(path.join(root, 'created.txt')), false);
  assert.equal(fs.existsSync(rb.trashed_to), true);
});
