import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCompactPrompt,
  buildProtocolPrompt,
  choosePromptMode,
  buildRelayPrompt,
  buildRelayCatalog,
  buildRelayRefusalNudge,
  chooseRelayPromptMode,
} from '../../userscript/core/prompt.js';

test('prompt：首次文件/代码任务是完整协议，其余是极简提醒', () => {
  assert.equal(choosePromptMode({ hasFullProtocol: false, localIntent: true }), 'full');
  assert.equal(choosePromptMode({ hasFullProtocol: false, localIntent: false }), 'compact');
  assert.equal(choosePromptMode({ hasFullProtocol: true, localIntent: true }), 'compact');
  assert.equal(choosePromptMode({ hasFullProtocol: true, localIntent: false }), 'compact');
});

test('prompt：v3 前言注入工作区与 Git 信息及完整工具列表', () => {
  const full = buildProtocolPrompt(
    [
      { name: 'grep_search', description: '检索' },
      { name: 'edit_file', description: '改代码' },
    ],
    { activeWorkspace: 'D:\\Projects\\App', git: { branch: 'main' }, treeSummary: 'src/\n  index.js' },
  );
  assert.match(full, /本地开发与终端 Agent 协议 v3/);
  assert.match(full, /D:\\Projects\\App/);
  assert.match(full, /Git 分支：main/);
  assert.match(full, /可用工具（所有路径默认相对当前 workspace）：/);
  assert.match(full, /grep_search/);
  assert.match(full, /edit_file/);
});

test('prompt：极简提醒仍带协议标记，便于识别为自家消息', () => {
  const c = buildCompactPrompt();
  assert.match(c, /本地开发与终端 Agent 协议/);
  assert.match(c, /\[\[TOOL\]\]/);
  assert.ok(c.length < 220, `提醒应足够短，实际 ${c.length}`);
});

test('prompt v5：没注入过或距上次 full 超时 → full，否则用 catalog', () => {
  const now = 1000 * 60 * 60 * 3;
  assert.equal(chooseRelayPromptMode({ hasFullProtocol: false, lastFullAt: now }), 'full');
  assert.equal(chooseRelayPromptMode({ hasFullProtocol: true, lastFullAt: 0 }), 'full');
  assert.equal(
    chooseRelayPromptMode({ hasFullProtocol: true, lastFullAt: now - 50 * 60 * 1000, now }),
    'full',
    '超过 45 分钟应重新注入完整协议，避免上下文被截断后失忆',
  );
  assert.equal(chooseRelayPromptMode({ hasFullProtocol: true, lastFullAt: now - 5 * 60 * 1000, now }), 'catalog');
});

test('prompt v5 catalog：每轮都带工具名，且不像完整协议那样被判成已注入', () => {
  const tools = [
    { name: 'run_shell', description: '跑命令' },
    { name: 'run_script', description: '多步脚本' },
    { name: 'git', description: 'git 子命令' },
    { name: 'update_plan', orchestrationOnly: true },
  ];
  const catalog = buildRelayCatalog(tools, { activeWorkspace: 'E:\\ws' });
  assert.match(catalog, /```yuanbao/);
  assert.match(catalog, /run_shell/);
  assert.match(catalog, /run_script/);
  assert.match(catalog, /git/);
  assert.match(catalog, /E:\\ws/);
  assert.doesNotMatch(catalog, /update_plan/);
  // full 的识别串是「【本地 Agent 协议 v5】+ 可用工具」，catalog 不能命中，否则永远不再注入 full。
  assert.doesNotMatch(catalog, /【本地 Agent 协议 v5】/);
  assert.ok(catalog.length < 1500, `catalog 应足够短，实际 ${catalog.length}`);
  assert.ok(catalog.length < buildRelayPrompt(tools, {}).length);
});

test('prompt v5：拒答纠正文案点名真实工具，并说明执行在用户侧', () => {
  const nudge = buildRelayRefusalNudge(['run_shell', 'git']);
  assert.match(nudge, /不需要自己访问我的电脑/);
  assert.match(nudge, /run_shell \/ git/);
  assert.match(nudge, /yuanbao/);
});
