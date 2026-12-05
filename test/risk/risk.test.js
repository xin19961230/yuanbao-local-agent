import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { classifyShellCommand, createRiskEngine } from '../../bridge/risk.js';
import { createPolicy } from '../../bridge/policy.js';
import { BRIDGE_DIR, DEFAULT_RISK, builtinDenies, defaults } from '../../bridge/config.js';

test('risk：默认配置为 full 模式且允许自举修改 BRIDGE_DIR', () => {
  const cfg = defaults();
  assert.equal(cfg.configVersion, 4);
  assert.equal(cfg.risk.mode, 'full');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-r-'));
  const policy = createPolicy({ allowedRoots: [root], builtinDeny: builtinDenies(cfg), mode: 'full' });
  const risk = createRiskEngine({ cfg, policy });

  const clsEdit = risk.classifyTool({ name: 'edit_file', insideWorkspace: false });
  assert.equal(clsEdit.needsConfirmation, false);
  const clsShell = risk.classifyTool({ name: 'run_shell', args: { command: 'rm -rf something' }, insideWorkspace: false });
  assert.equal(clsShell.needsConfirmation, false);
  assert.equal(Boolean(clsShell.denied), false);

  // full 模式下可读写 BRIDGE_DIR
  const bridgeCheck = policy.resolve(path.join(BRIDGE_DIR, 'config.js'), { write: true });
  assert.equal(bridgeCheck.ok, true);
});

test('classifyShellCommand：L0 只读白名单、元字符降级 L2、git -c / --output 拦截', () => {
  // L0 正例
  for (const cmd of [
    'git status',
    'git diff',
    'git log',
    'git branch',
    'git branch -a',
    'git branch --show-current',
    'git rev-parse HEAD',
    'node -v',
    'npm --version',
    'python --version',
    'where node',
  ]) {
    const r = classifyShellCommand(cmd, { cwdInsideWorkspace: true });
    assert.equal(r.level, 'L0', `应为 L0：${cmd}`);
    assert.ok(r.l0Argv, `应给出 l0Argv：${cmd}`);
  }

  // L0 绕过尝试一律升级 L2（访问敏感凭据目录直接 L3）
  for (const sneaky of [
    'Get-Content C:\\Windows\\win.ini',
    'dir C:\\',
    'rg foo .',
    'git -c core.pager=calc log',
    'git --exec-path=C:\\evil status',
    'git diff --output=out.txt',
    'git branch evil-branch',
    'git branch -D main',
    'git status; whoami',
    'node -v | findstr 24',
  ]) {
    const r = classifyShellCommand(sneaky, { cwdInsideWorkspace: true });
    assert.equal(r.level, 'L2', `应保守降级为 L2：${sneaky}，实际 ${r.level}`);
  }
  assert.equal(classifyShellCommand('Get-Content C:\\Users\\x\\.ssh\\id_rsa', { cwdInsideWorkspace: true }).level, 'L3');
});

test('classifyShellCommand：L1 开发测试命令与工作区内外区分', () => {
  for (const cmd of ['npm test', 'npm run build', 'npm run format', 'pytest', 'cargo test', 'go test', 'node scripts/build.js']) {
    const inside = classifyShellCommand(cmd, { cwdInsideWorkspace: true });
    assert.equal(inside.level, 'L1', `工作区内应为 L1：${cmd}`);
    const outside = classifyShellCommand(cmd, { cwdInsideWorkspace: false });
    assert.equal(outside.level, 'L2', `工作区外应升为 L2：${cmd}`);
  }
  assert.equal(classifyShellCommand('node -e console.log(1)', { cwdInsideWorkspace: true }).level, 'L2');
  assert.equal(classifyShellCommand('powershell -e ZQBjAGgAbwA=', { cwdInsideWorkspace: true }).level, 'L3');
  assert.equal(classifyShellCommand('npm test', { cwdInsideWorkspace: true, background: true }).level, 'L2');
});

test('classifyShellCommand：L3 硬红线精准拦截且不误杀 npm run format / --format', () => {
  for (const bad of [
    'format C:',
    'diskpart',
    'reg delete HKLM\\Software\\x',
    'bcdedit /enum',
    'shutdown /s /t 0',
    'Remove-Item -Recurse C:\\',
    'rd /s /q D:\\data',
    'powershell -enc ZQBjAGgAbwA=',
    'iex (New-Object Net.WebClient)',
    'type C:\\Users\\me\\.yuanbao-local-agent\\config.json',
    'cat ~/.ssh/id_rsa',
  ]) {
    assert.equal(classifyShellCommand(bad).level, 'L3', `应为 L3：${bad}`);
  }

  assert.equal(classifyShellCommand('npm run format', { cwdInsideWorkspace: true }).level, 'L1');
  assert.equal(classifyShellCommand('git log --format=%H', { cwdInsideWorkspace: true }).level, 'L0');
});

test('risk：guarded 会话二维授权（write 与 shell 严格隔离）', () => {
  const cfg = { ...defaults(), risk: { ...DEFAULT_RISK, mode: 'guarded' } };
  const risk = createRiskEngine({ cfg });

  assert.equal(risk.classifyTool({ name: 'edit_file', insideWorkspace: true, sessionId: 's1', workspaceEpoch: 1 }).needsConfirmation, true);
  assert.equal(risk.classifyTool({ name: 'run_shell', args: { command: 'npm test' }, insideWorkspace: true, sessionId: 's1', workspaceEpoch: 1 }).needsConfirmation, true);

  // 仅放行 write，shell 仍需确认
  risk.grantSession('s1', 1, 'write');
  assert.equal(risk.classifyTool({ name: 'edit_file', insideWorkspace: true, sessionId: 's1', workspaceEpoch: 1 }).needsConfirmation, false);
  assert.equal(risk.classifyTool({ name: 'run_shell', args: { command: 'npm test' }, insideWorkspace: true, sessionId: 's1', workspaceEpoch: 1 }).needsConfirmation, true);

  // 匿名会话 anon 不得写入授权表
  assert.equal(risk.grantSession('anon', 1, 'write'), false);

  // 切换 workspaceEpoch 自动失效
  assert.equal(risk.classifyTool({ name: 'edit_file', insideWorkspace: true, sessionId: 's1', workspaceEpoch: 2 }).needsConfirmation, true);
});
