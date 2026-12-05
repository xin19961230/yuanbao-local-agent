import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_LIMITS, DEFAULT_SHELL } from '../../bridge/config.js';
import { createPolicy } from '../../bridge/policy.js';
import { createShellManager } from '../../bridge/shell.js';
import { createWorkspaceManager } from '../../bridge/workspace.js';
import { runShell } from '../../bridge/tools/shell-run.js';
import { shellJob } from '../../bridge/tools/shell-job.js';

function setup(shellPatch = {}, limitsPatch = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-sh-'));
  const cfg = {
    allowedRoots: [root],
    defaultWorkspace: root,
    shell: { ...DEFAULT_SHELL, ...shellPatch },
    limits: { ...DEFAULT_LIMITS, ...limitsPatch },
  };
  const policy = createPolicy({ allowedRoots: [root], mode: 'full' });
  const workspace = createWorkspaceManager({ cfg, policy });
  const shell = createShellManager({ cfg });
  return {
    root,
    shell,
    ctx: { cfg, policy, workspace, shell },
  };
}

test('run_shell：PowerShell 管道与 UTF-8 中文输出正常', async () => {
  // Windows 首次冷启动 PowerShell 可能超过默认 2s；本用例验证同步路径，给足 fastWaitMs。
  const { shell, ctx } = setup({ fastWaitMs: 8000 });
  try {
    const prep = runShell.prepare({ command: 'Write-Output "你好世界" | ForEach-Object { $_.ToUpper() }', cwd: '.' }, ctx);
    const out = await runShell.run(prep, ctx);
    assert.equal(out.exitCode, 0);
    assert.match(out.stdout, /你好世界/);
  } finally {
    shell.cleanupAll();
  }
});

test('run_shell：超 fastWaitMs 自动返回异步 exec_id 并可长轮询取结果', async () => {
  const { shell, ctx } = setup({ fastWaitMs: 100 });
  try {
    const prep = runShell.prepare({ command: 'Start-Sleep -Milliseconds 350; Write-Output "done-async"', cwd: '.' }, ctx);
    const out = await runShell.run(prep, ctx);
    assert.equal(out.__asyncExec, true);
    assert.match(out.exec_id, /^e-/);

    const r = await shell.getExecution(out.exec_id, 5000);
    assert.equal(r.state, 'done');
    assert.equal(r.result.status, 'ok');
    assert.match(r.result.data.stdout, /done-async/);
  } finally {
    shell.cleanupAll();
  }
});

test('run_shell：超时后同步 taskkill 清理进程树并报 TIMEOUT', async () => {
  const { shell, ctx } = setup({ fastWaitMs: 5000 });
  try {
    const prep = runShell.prepare({ command: 'Start-Sleep -Seconds 30', cwd: '.', timeout_ms: 1000 }, ctx);
    await assert.rejects(() => runShell.run(prep, ctx), (e) => e.code === 'TIMEOUT');
  } finally {
    shell.cleanupAll();
  }
});

test('run_shell：超长输出 Head+Tail 截断并可用 shell_job(logs) 读完整临时日志（不写脏工作区）', async () => {
  const { root, shell, ctx } = setup({ fastWaitMs: 5000 }, { maxCmdOutputBytes: 400 });
  try {
    const cmd = '1..80 | ForEach-Object { "LINE-$_-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }';
    const prep = runShell.prepare({ command: cmd, cwd: '.' }, ctx);
    const out = await runShell.run(prep, ctx);
    assert.equal(out.truncated, true);
    assert.ok(out.log_id);
    // 工作区保持干净
    assert.deepEqual(fs.readdirSync(root), []);

    const logPrep = shellJob.prepare({ job_id: out.log_id, action: 'logs', offset: 0, limit: 2000 }, ctx);
    const logRes = shellJob.run(logPrep, ctx);
    assert.match(logRes.text, /LINE-1-/);
  } finally {
    shell.cleanupAll();
  }
});

test('shell_job：后台进程 status/logs/kill 全流程', async () => {
  const { shell, ctx } = setup();
  try {
    const prep = runShell.prepare({ command: 'Write-Output "bg-ready"; Start-Sleep -Seconds 30', cwd: '.', background: true }, ctx);
    const started = await runShell.run(prep, ctx);
    assert.match(started.job_id, /^j-/);
    assert.equal(started.running, true);

    // 机器繁忙时 PowerShell 启动可能超过 1.5s，轮询等待输出而不是固定 sleep。
    const deadline = Date.now() + 15000;
    let logs = shellJob.run(shellJob.prepare({ job_id: started.job_id, action: 'logs' }, ctx), ctx);
    while (!/bg-ready/.test(logs.text) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 300));
      logs = shellJob.run(shellJob.prepare({ job_id: started.job_id, action: 'logs' }, ctx), ctx);
    }
    assert.match(logs.text, /bg-ready/);
    const st = shellJob.run(shellJob.prepare({ job_id: started.job_id, action: 'status' }, ctx), ctx);
    assert.equal(st.running, true);

    const killed = shellJob.run(shellJob.prepare({ job_id: started.job_id, action: 'kill' }, ctx), ctx);
    assert.equal(killed.killed, true);
    assert.equal(killed.running, false);
  } finally {
    shell.cleanupAll();
  }
});
