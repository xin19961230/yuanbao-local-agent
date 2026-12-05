import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_LIMITS, DEFAULT_SHELL } from '../../bridge/config.js';
import { createPolicy } from '../../bridge/policy.js';
import { createSnapshotManager } from '../../bridge/snapshot.js';
import { createWorkspaceManager } from '../../bridge/workspace.js';
import { applyPatchTool } from '../../bridge/tools/apply-patch.js';
import { readResult } from '../../bridge/tools/read-result.js';
import { createSessionStore } from '../../bridge/agent/session-store.js';
import { normalizePlan } from '../../bridge/tools/plan.js';
import { memoryTool } from '../../bridge/tools/memory.js';
import { skillTool } from '../../bridge/tools/skill.js';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-v4-tools-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-v4-home-'));
  const cfg = {
    allowedRoots: [root],
    defaultWorkspace: root,
    limits: { ...DEFAULT_LIMITS, maxSnapshotBytes: 1024 * 1024 },
    shell: { ...DEFAULT_SHELL },
  };
  const policy = createPolicy({ allowedRoots: [root], mode: 'full' });
  const workspace = createWorkspaceManager({ cfg, policy });
  const snapshots = createSnapshotManager({ dir: path.join(home, 'snapshots'), maxSnapshotBytes: cfg.limits.maxSnapshotBytes, policy });
  const store = createSessionStore({ baseDir: path.join(home, 'sessions') });
  const actions = [];
  const ctx = {
    cfg,
    policy,
    workspace,
    snapshots,
    store,
    mode: 'bypass',
    checkpoint: { id: 'cp_test', addAction: (a) => actions.push(a) },
  };
  return { root, home, cfg, ctx, snapshots, store, actions };
}

test('apply_patch：修改 + 新建多文件；dry-run 不写盘', () => {
  const { root, ctx } = setup();
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\ntwo\nthree\n');
  const patch = `--- a/a.txt
+++ b/a.txt
@@ -1,3 +1,3 @@
 one
-two
+TWO
 three
--- /dev/null
+++ b/b.txt
@@ -0,0 +1,2 @@
+hello
+world
`;
  const prep = applyPatchTool.prepare({ patch }, ctx);
  const dry = applyPatchTool.run({ ...prep, args: { ...prep.args, dry_run: true } }, ctx);
  assert.equal(dry.dry_run, true);
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'one\ntwo\nthree\n');
  assert.equal(fs.existsSync(path.join(root, 'b.txt')), false);

  const out = applyPatchTool.run(prep, ctx);
  assert.equal(out.applied, true);
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'one\nTWO\nthree\n');
  assert.equal(fs.readFileSync(path.join(root, 'b.txt'), 'utf8'), 'hello\nworld\n');
  assert.equal(out.files.length, 2);
});

test('apply_patch：一处失败 → 零写入；删除补丁被拒', () => {
  const { root, ctx } = setup();
  fs.writeFileSync(path.join(root, 'a.txt'), 'alpha\n');
  const bad = `--- a/a.txt
+++ b/a.txt
@@ -1 +1 @@
-not-here
+beta
--- /dev/null
+++ b/c.txt
@@ -0,0 +1 @@
+c
`;
  assert.throws(() => applyPatchTool.prepare({ patch: bad }, ctx), (e) => e.code === 'PATCH_FAILED');
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'alpha\n');
  assert.equal(fs.existsSync(path.join(root, 'c.txt')), false);

  const del = `--- a/a.txt
+++ /dev/null
@@ -1 +0,0 @@
-alpha
`;
  assert.throws(() => applyPatchTool.prepare({ patch: del }, ctx), (e) => e.code === 'DELETE_NOT_SUPPORTED');
});

test('read_result：spool 分页读取；其他 run 的 id 不可读', () => {
  const { ctx, store } = setup();
  const run = store.createRun({ agentSessionId: 'as_testread1', goal: 'x' });
  const sp = store.writeSpool(run.runId, '0123456789abcdef');
  const out = readResult.run(
    { result_id: sp, offset: 2, limit: 4 },
    { ...ctx, runId: run.runId, spool: { read: (id, o, l) => store.readSpool(run.runId, id, o, l) } },
  );
  assert.equal(out.content, '2345');
  assert.equal(out.next, 6);
  assert.throws(
    () => readResult.run({ result_id: sp }, { ...ctx, runId: 'r_other', spool: { read: () => null } }),
    (e) => e.code === 'SPOOL_NOT_FOUND',
  );
});

test('update_plan：规范化、只保留一个 in_progress、空 steps 报 BAD_ARGS', () => {
  const plan = normalizePlan({
    goal: 'g',
    steps: [
      { title: 'a', status: 'in_progress' },
      { title: 'b', status: 'in_progress' },
      { title: 'c', status: 'done' },
    ],
  });
  assert.equal(plan.steps.length, 3);
  assert.equal(plan.steps.filter((s) => s.status === 'in_progress').length, 1);
  assert.equal(plan.steps[2].status, 'pending');
  assert.throws(() => normalizePlan({ steps: [] }), (e) => e.code === 'BAD_ARGS');
});

test('update_plan：steps 传字符串数组或 step/text 字段也能规范化', () => {
  const plan = normalizePlan({ steps: ['创建 hello.js', { step: '运行测试' }, { text: '总结' }] });
  assert.deepEqual(plan.steps.map((s) => s.title), ['创建 hello.js', '运行测试', '总结']);
  assert.equal(plan.steps[0].status, 'pending');
  assert.throws(() => normalizePlan({ steps: [{}] }), (e) => e.code === 'BAD_ARGS' && /字符串数组/.test(e.hint));
});

test('memory：项目 MEMORY.md 追加/读取；skill：列出与读取', () => {
  const { root, ctx } = setup();
  const append = memoryTool.run({ action: 'append', scope: 'project', content: '使用 npm test 验证' }, ctx);
  assert.ok(append.sha256);
  const get = memoryTool.run({ action: 'get', scope: 'project' }, ctx);
  assert.match(get.content, /使用 npm test 验证/);
  assert.ok(fs.existsSync(path.join(root, '.yba', 'MEMORY.md')));

  fs.mkdirSync(path.join(root, '.yba', 'skills'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.yba', 'skills', 'repo-map.md'),
    '---\nname: repo-map\ndescription: 生成仓库地图\n---\n# repo-map\n\n步骤：list_files → read_file\n',
  );
  const list = skillTool.run({ action: 'list' }, ctx);
  assert.equal(list.skills.length, 1);
  assert.equal(list.skills[0].name, 'repo-map');
  const read = skillTool.run({ action: 'read', name: 'repo-map' }, ctx);
  assert.match(read.content, /list_files/);
  assert.throws(() => skillTool.run({ action: 'read', name: '../secret' }, ctx), (e) => e.code === 'BAD_ARGS');
});

test('snapshot：索引落盘，重启后仍可回滚', async () => {
  const { root, home, cfg, policy } = setup();
  const file = path.join(root, 'x.txt');
  fs.writeFileSync(file, 'before');
  const dir = path.join(home, 'snap2');
  const s1 = createSnapshotManager({ dir, maxSnapshotBytes: 1024 * 1024, policy });
  const rec = s1.captureBeforeWrite({ absPath: file, existed: true, preBuf: Buffer.from('before'), postSha256: 'x' });
  fs.writeFileSync(file, 'after');
  const s2 = createSnapshotManager({ dir, maxSnapshotBytes: 1024 * 1024, policy });
  s2.rollback(rec.snapshot_id, { force: true });
  assert.equal(fs.readFileSync(file, 'utf8'), 'before');
});
