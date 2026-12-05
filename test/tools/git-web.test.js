import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_LIMITS } from '../../bridge/config.js';
import { createPolicy } from '../../bridge/policy.js';
import { createWorkspaceManager } from '../../bridge/workspace.js';
import { gitTool } from '../../bridge/tools/git.js';
import { webFetch, isPrivateIp } from '../../bridge/tools/web-fetch.js';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-git-web-'));
  const cfg = { allowedRoots: [root], defaultWorkspace: root, limits: { ...DEFAULT_LIMITS }, web: {} };
  const policy = createPolicy({ allowedRoots: [root], mode: 'full' });
  const workspace = createWorkspaceManager({ cfg, policy });
  return { root, ctx: { cfg, policy, workspace, mode: 'bypass' } };
}

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
}

test('git：status/add/commit/diff 可用；危险 flag 与危险子命令被拒', async () => {
  const { root, ctx } = setup();
  try {
    git(root, ['init']);
    git(root, ['config', 'user.email', 'test@example.com']);
    git(root, ['config', 'user.name', 'Test']);
  } catch {
    return; // 环境无 git 时跳过
  }
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
  const status = await gitTool.run(gitTool.prepare({ subcommand: 'status' }, ctx), ctx);
  assert.equal(status.exitCode, 0);
  assert.match(status.stdout, /a\.txt/);

  const add = await gitTool.run(gitTool.prepare({ subcommand: 'add', args: ['a.txt'] }, ctx), ctx);
  assert.equal(add.exitCode, 0);
  // 全量测试并发时 Windows 上 git 进程偶发变慢，这里显式放宽超时，避免误报。
  const commit = await gitTool.run(
    gitTool.prepare({ subcommand: 'commit', args: ['-m', 'init'], timeout_ms: 60000 }, ctx),
    ctx,
  );
  assert.equal(commit.exitCode, 0, commit.stdout);

  fs.writeFileSync(path.join(root, 'a.txt'), 'two\n');
  const diff = await gitTool.run(gitTool.prepare({ subcommand: 'diff' }, ctx), ctx);
  assert.match(diff.stdout, /-one/);
  assert.match(diff.stdout, /\+two/);

  assert.throws(() => gitTool.prepare({ subcommand: 'diff', args: ['--output=x'] }, ctx), (e) => e.code === 'GIT_DENIED');
  assert.throws(() => gitTool.prepare({ subcommand: 'push' }, ctx), (e) => e.code === 'GIT_DENIED');
  assert.throws(() => gitTool.prepare({ subcommand: 'commit', args: ['--amend'] }, ctx), (e) => e.code === 'GIT_DENIED');
});

test('web_fetch：SSRF 判定覆盖回环/私网/6to4/NAT64/mapped', () => {
  for (const ip of [
    '127.0.0.1',
    '10.1.2.3',
    '169.254.169.254',
    '192.168.1.1',
    '0.0.0.0',
    '::1',
    '::',
    'fc00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '64:ff9b::7f00:1',
    '2002:7f00:1::',
    '2001:0:1::1',
  ]) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) {
    assert.equal(isPrivateIp(ip), false, ip);
  }
});

test('web_fetch：localhost/私网 URL 被 SSRF_BLOCKED，不发请求', async () => {
  const { ctx } = setup();
  let hit = 0;
  const server = http.createServer((req, res) => {
    hit++;
    res.end('should not be reached');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    await assert.rejects(
      () => webFetch.run({ url: `http://127.0.0.1:${port}/` }, ctx),
      (e) => e.code === 'SSRF_BLOCKED' || e.code === 'WEB_FETCH_FAILED',
    );
    assert.equal(hit, 0);
    await assert.rejects(() => webFetch.run({ url: 'file:///etc/passwd' }, ctx), (e) => e.code === 'SSRF_BLOCKED');
    await assert.rejects(() => webFetch.run({ url: `http://127.0.0.1:${port}/` }, { ...ctx, cfg: { ...ctx.cfg, web: { enabled: false } } }), (e) => e.code === 'MODE_DENIED');
  } finally {
    await new Promise((r) => server.close(r));
  }
});
