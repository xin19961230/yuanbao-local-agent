import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createContextEngine } from '../../bridge/agent/context.js';
import { toolDigest } from '../../bridge/agent/prompts.js';
import { createWorkspaceManager } from '../../bridge/workspace.js';
import { createPolicy } from '../../bridge/policy.js';
import { describeTools } from '../../bridge/tools/index.js';
import { mergeConfig, defaults } from '../../bridge/config.js';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-ctx-'));
  const cfg = mergeConfig(defaults(), { allowedRoots: [root], defaultWorkspace: root, risk: { mode: 'full' } });
  const policy = createPolicy({ allowedRoots: [root], mode: 'full' });
  const workspace = createWorkspaceManager({ cfg, policy });
  const context = createContextEngine({ cfg, workspace });
  const run = {
    runId: 'r_ctx0001',
    step: 0,
    goal: '测试上下文',
    nonce: 'abc123def456',
    files: [],
    ledger: { turns: [], older: [], chatChars: 0 },
    plan: { goal: 'g', steps: [{ id: 's1', title: '读文件', status: 'in_progress' }] },
    workspace: root,
    steerQueue: [],
  };
  return { root, cfg, context, run };
}

test('context：full 包含工具清单且不超预算；delta 带信封与下一步', () => {
  const { cfg, context, run } = setup();
  const tools = describeTools();
  const full = context.build(run, 'full', { tools, wsMeta: {} });
  assert.ok(full.text.length <= cfg.context.promptBudgetChars, `${full.text.length}`);
  assert.match(full.text, /update_plan/);
  assert.match(full.text, /apply_patch/);
  assert.match(full.text, /git/);
  assert.match(full.text, /下一步：/);

  const delta = context.buildDelta(run, '[[TOOL_RESULT:abc123def456]] {"tool":"read_file","ok":true} [[/TOOL_RESULT:abc123def456]]');
  assert.match(delta.text, /\[\[YBA:r_ctx0001:0:result\]\]/);
  assert.match(delta.text, /下一步：/);
  assert.ok(delta.text.length <= cfg.context.deltaBudgetChars, `${delta.text.length}`);
});

test('context：refresh/handover 触发条件与 toolDigest 预算', () => {
  const { cfg, context, run } = setup();
  run.step = 6;
  assert.equal(context.chooseMode(run), 'refresh');
  run.ledger.chatChars = cfg.context.handoverAtChars + 1;
  assert.equal(context.chooseMode(run), 'handover');
  const digest = toolDigest(describeTools());
  assert.ok(digest.length <= cfg.context.toolDigestChars, `digest=${digest.length}`);
  for (const name of ['update_plan', 'read_result', 'apply_patch', 'git', 'web_fetch', 'ask_user']) {
    assert.match(digest, new RegExp(name));
  }
});
