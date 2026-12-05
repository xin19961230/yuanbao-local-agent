import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCompactPrompt, buildProtocolPrompt, choosePromptMode } from '../../userscript/core/prompt.js';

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
