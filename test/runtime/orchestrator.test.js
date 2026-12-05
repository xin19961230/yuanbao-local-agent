import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-agent-home-'));
process.env.YBA_HOME = HOME;

const { createRuntime } = await import('../../bridge/runtime.js');
const { mergeConfig, defaults } = await import('../../bridge/config.js');

function makeRuntime(decide, patch = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-agent-ws-'));
  const cfg = mergeConfig(defaults(), {
    port: 0,
    token: 'test-token-agent-0123456789',
    allowedRoots: [root],
    defaultWorkspace: root,
    workspaces: [{ name: 'ws', path: root }],
    risk: { mode: 'full' },
    agent: { maxSteps: 12, maxRunMs: 60000 },
    ...patch,
  });
  const prompts = [];
  const channel = {
    prompts,
    async send({ text, step, signal }) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' });
      prompts.push({ text, step });
      const reply = await decide(text, { step, prompts });
      return { status: 'ok', reply: reply || '', meta: { chars: String(reply || '').length } };
    },
    async newChat() {
      return { status: 'ok', meta: { chatEpoch: 2, conversationKey: 'mock-2' } };
    },
  };
  const runtime = createRuntime({ cfg, pageChannel: channel });
  return { runtime, root, prompts, channel };
}

async function waitStatus(runtime, runId, statuses, timeoutMs = 15000) {
  const t0 = Date.now();
  for (;;) {
    const run = runtime.store.get(runId);
    if (run && statuses.includes(run.status)) return run;
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待状态超时，当前 ${run && run.status}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('orchestrator：plan → write_file → final 全链路', async () => {
  const { runtime, root, prompts } = makeRuntime((text, { step }) => {
    if (step === 0) {
      return `[[TOOL]] ${JSON.stringify({
        name: 'update_plan',
        args: { goal: '创建 hello.txt', steps: [{ title: '写文件', status: 'in_progress' }] },
      })} [[/TOOL]]`;
    }
    if (text.includes('"tool":"update_plan"')) {
      return `[[TOOL]] ${JSON.stringify({
        name: 'write_file',
        args: { path: 'hello.txt', content: 'hello', mode: 'create' },
      })} [[/TOOL]]`;
    }
    return '完成：已创建 hello.txt';
  });

  try {
    const run = await runtime.orchestrator.start({ goal: '创建 hello.txt', agentSessionId: 'as_test0001', mode: 'bypass' });
    const done = await waitStatus(runtime, run.runId, ['done', 'failed']);
    assert.equal(done.status, 'done', JSON.stringify(done.lastError));
    assert.equal(fs.readFileSync(path.join(root, 'hello.txt'), 'utf8'), 'hello');
    assert.ok(prompts.length >= 3, `prompts=${prompts.length}`);
    assert.match(prompts[0].text, /update_plan/);
    assert.match(prompts[1].text, /update_plan/);
    assert.match(prompts[2].text, /完成/);
    assert.equal(done.plan.steps[0].title, '写文件');
  } finally {
    runtime.orchestrator.close();
    runtime.hub.close();
    runtime.shell.cleanupAll();
  }
});

test('orchestrator：长生成期间 stop 立即中止并可再次启动', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-agent-stop-'));
  const cfg = mergeConfig(defaults(), {
    port: 0,
    token: 'test-token-stop-0123456789',
    allowedRoots: [root],
    defaultWorkspace: root,
    workspaces: [{ name: 'ws', path: root }],
    risk: { mode: 'full' },
    agent: { maxSteps: 4, maxRunMs: 60000, stopSettleMs: 100 },
  });
  let aborted = false;
  const channel = {
    send({ signal }) {
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => resolve({ status: 'ok', reply: '太晚了', meta: {} }), 5000);
        const onAbort = () => {
          aborted = true;
          clearTimeout(t);
          reject(Object.assign(new Error('aborted'), { code: 'ABORTED' }));
        };
        if (signal) {
          if (signal.aborted) return onAbort();
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    },
    async newChat() {
      return { status: 'ok', meta: {} };
    },
  };
  const runtime = createRuntime({ cfg, pageChannel: channel });
  try {
    const run = await runtime.orchestrator.start({ goal: '慢任务', agentSessionId: 'as_stop0001', mode: 'bypass' });
    await waitStatus(runtime, run.runId, ['running']);
    await runtime.orchestrator.stop(run.runId);
    const stopped = runtime.store.get(run.runId);
    assert.equal(stopped.status, 'aborted');
    assert.equal(aborted, true, 'send 必须收到 AbortSignal');
    assert.equal(runtime.orchestrator.activeCount(), 0);
  } finally {
    runtime.orchestrator.close();
    runtime.hub.close();
    runtime.shell.cleanupAll();
  }
});

test('orchestrator：跨重启 rewind 恢复 write/delete/move 四类动作', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-agent-rewind-'));
  let n = 0;
  const decide = (text) => {
    if (text.includes('Runtime v4')) {
      return `[[TOOL]] ${JSON.stringify({
        name: 'update_plan',
        args: { steps: [{ title: '变更', status: 'in_progress' }] },
      })} [[/TOOL]]`;
    }
    n++;
    if (n === 1) return `[[TOOL]] ${JSON.stringify({ name: 'write_file', args: { path: 'a.txt', content: 'A', mode: 'create' } })} [[/TOOL]]`;
    if (n === 2) return `[[TOOL]] ${JSON.stringify({ name: 'write_file', args: { path: 'b.txt', content: 'B', mode: 'create' } })} [[/TOOL]]`;
    if (n === 3) return `[[TOOL]] ${JSON.stringify({ name: 'delete_file', args: { path: 'a.txt' } })} [[/TOOL]]`;
    if (n === 4) return `[[TOOL]] ${JSON.stringify({ name: 'move_file', args: { from: 'b.txt', to: 'c.txt' } })} [[/TOOL]]`;
    return '完成';
  };
  const cfg = mergeConfig(defaults(), {
    port: 0,
    token: 'test-token-rewind-0123456789',
    allowedRoots: [root],
    defaultWorkspace: root,
    workspaces: [{ name: 'ws', path: root }],
    risk: { mode: 'full' },
    agent: { maxSteps: 12, maxRunMs: 60000 },
  });
  const channel = {
    async send({ text, step }) {
      return { status: 'ok', reply: decide(text, { step }), meta: {} };
    },
    async newChat() {
      return { status: 'ok', meta: { chatEpoch: 2, conversationKey: 'mock-2' } };
    },
  };
  const r1 = createRuntime({ cfg, pageChannel: channel });
  let runId;
  try {
    const run = await r1.orchestrator.start({ goal: '变更文件', agentSessionId: 'as_rewind01', mode: 'bypass' });
    runId = run.runId;
    const done = await waitStatus(r1, runId, ['done', 'failed']);
    assert.equal(done.status, 'done', JSON.stringify(done.lastError));
    assert.equal(fs.existsSync(path.join(root, 'a.txt')), false);
    assert.equal(fs.existsSync(path.join(root, 'b.txt')), false);
    assert.equal(fs.readFileSync(path.join(root, 'c.txt'), 'utf8'), 'B');
  } finally {
    r1.orchestrator.close();
    r1.hub.close();
    r1.shell.cleanupAll();
  }

  const r2 = createRuntime({ cfg, pageChannel: channel });
  try {
    const cps = r2.store.listCheckpoints(runId);
    assert.ok(cps.length >= 4, `checkpoints=${cps.length}`);
    const earliest = cps[0];
    const out = await r2.orchestrator.rewind(runId, earliest.checkpointId, { force: true });
    assert.equal(out.ok, true);
    assert.equal(fs.existsSync(path.join(root, 'a.txt')), false);
    assert.equal(fs.existsSync(path.join(root, 'b.txt')), false);
    assert.equal(fs.existsSync(path.join(root, 'c.txt')), false);
  } finally {
    r2.orchestrator.close();
    r2.hub.close();
    r2.shell.cleanupAll();
  }
});

test('orchestrator：ask_user 进入 waiting_user，回答后继续并结束', async () => {
  const { runtime } = makeRuntime((text) => {
    if (text.includes('Runtime v4')) {
      return `[[TOOL]] ${JSON.stringify({ name: 'update_plan', args: { steps: [{ title: '确认', status: 'in_progress' }] } })} [[/TOOL]]`;
    }
    if (text.includes('"tool":"update_plan"')) {
      return `[[TOOL]] ${JSON.stringify({
        name: 'ask_user',
        args: { question: '选哪个目录？', options: [{ label: 'A' }, { label: 'B' }] },
      })} [[/TOOL]]`;
    }
    return '收到回答，完成';
  });
  try {
    const run = await runtime.orchestrator.start({ goal: '需要确认', agentSessionId: 'as_ask00001', mode: 'bypass' });
    const waiting = await waitStatus(runtime, run.runId, ['waiting_user', 'failed']);
    assert.equal(waiting.status, 'waiting_user', JSON.stringify(waiting.lastError));
    assert.ok(waiting.pendingQuestion?.questionId);
    await runtime.orchestrator.answer(run.runId, waiting.pendingQuestion.questionId, { choice: 'A' });
    const done = await waitStatus(runtime, run.runId, ['done', 'failed']);
    assert.equal(done.status, 'done', JSON.stringify(done.lastError));
  } finally {
    runtime.orchestrator.close();
    runtime.hub.close();
    runtime.shell.cleanupAll();
  }
});

test('orchestrator：chatChars 超阈值触发 handover（new_chat）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-agent-handover-'));
  const cfg = mergeConfig(defaults(), {
    port: 0,
    token: 'test-token-handover-0123456789',
    allowedRoots: [root],
    defaultWorkspace: root,
    workspaces: [{ name: 'ws', path: root }],
    risk: { mode: 'full' },
    context: { handoverAtChars: 1, handoverBudgetChars: 7500 },
    agent: { maxSteps: 5, maxRunMs: 60000 },
  });
  let newChats = 0;
  const channel = {
    async send({ text }) {
      if (text.includes('Runtime v4')) {
        return {
          status: 'ok',
          reply: `[[TOOL]] ${JSON.stringify({ name: 'update_plan', args: { steps: [{ title: 'x', status: 'completed' }] } })} [[/TOOL]]`,
          meta: {},
        };
      }
      return { status: 'ok', reply: '交接后完成', meta: {} };
    },
    async newChat() {
      newChats++;
      return { status: 'ok', meta: { chatEpoch: 2, conversationKey: '/chat/2' } };
    },
  };
  const runtime = createRuntime({ cfg, pageChannel: channel });
  try {
    const run = await runtime.orchestrator.start({ goal: '长任务', agentSessionId: 'as_hand0001', mode: 'bypass' });
    const done = await waitStatus(runtime, run.runId, ['done', 'failed']);
    assert.equal(done.status, 'done', JSON.stringify(done.lastError));
    assert.equal(newChats, 1);
    assert.equal(done.chatEpoch, 2);
    assert.equal(done.stats.handovers, 1);
    assert.ok(runtime.orchestrator.events(run.runId, { limit: 200 }).some((e) => e.type === 'handover' && e.ok === true));
  } finally {
    runtime.orchestrator.close();
    runtime.hub.close();
    runtime.shell.cleanupAll();
  }
});

test('orchestrator：approve-plan 把 plan 切换为 acceptEdits 并继续执行', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-agent-approve-'));
  let phase = 0;
  const cfg = mergeConfig(defaults(), {
    port: 0,
    token: 'test-token-approve-0123456789',
    allowedRoots: [root],
    defaultWorkspace: root,
    workspaces: [{ name: 'ws', path: root }],
    risk: { mode: 'full' },
    agent: { maxSteps: 6, maxRunMs: 60000 },
  });
  const channel = {
    async send({ text, step }) {
      if (step === 0) {
        return {
          status: 'ok',
          reply: `[[TOOL]] ${JSON.stringify({ name: 'update_plan', args: { steps: [{ title: '写文件', status: 'in_progress' }] } })} [[/TOOL]]`,
          meta: {},
        };
      }
      if (phase === 0) return { status: 'ok', reply: '计划已出，请批准', meta: {} };
      if (!channel.wrote) {
        channel.wrote = true;
        return {
          status: 'ok',
          reply: `[[TOOL]] ${JSON.stringify({ name: 'write_file', args: { path: 'approved.txt', content: 'ok', mode: 'create' } })} [[/TOOL]]`,
          meta: {},
        };
      }
      return { status: 'ok', reply: '完成', meta: {} };
    },
    async newChat() {
      return { status: 'ok', meta: {} };
    },
  };
  const runtime = createRuntime({ cfg, pageChannel: channel });
  try {
    const run = await runtime.orchestrator.start({ goal: '先计划再执行', agentSessionId: 'as_appr0001', mode: 'plan' });
    const planned = await waitStatus(runtime, run.runId, ['done', 'failed']);
    assert.equal(planned.status, 'done', JSON.stringify(planned.lastError));
    assert.equal(fs.existsSync(path.join(root, 'approved.txt')), false);
    phase = 1;
    const ap = await runtime.orchestrator.approvePlan(run.runId);
    assert.equal(ap.mode, 'acceptEdits');
    const done = await waitStatus(runtime, run.runId, ['done', 'failed']);
    assert.equal(done.status, 'done', JSON.stringify(done.lastError));
    assert.equal(fs.readFileSync(path.join(root, 'approved.txt'), 'utf8'), 'ok');
  } finally {
    runtime.orchestrator.close();
    runtime.hub.close();
    runtime.shell.cleanupAll();
  }
});

test('orchestrator：preTool hook 失败阻断写入，postTool hook 输出进入结果', async () => {
  const blocked = makeRuntime(
    (text) => {
      if (text.includes('Runtime v4')) {
        return `[[TOOL]] ${JSON.stringify({ name: 'update_plan', args: { steps: [{ title: '写', status: 'in_progress' }] } })} [[/TOOL]]`;
      }
      if (text.includes('"tool":"update_plan"')) {
        return `[[TOOL]] ${JSON.stringify({ name: 'write_file', args: { path: 'blocked.txt', content: 'x', mode: 'create' } })} [[/TOOL]]`;
      }
      return '结束';
    },
    { hooks: { preTool: [{ match: 'write_file', command: 'Write-Output blocked; exit 1' }] } },
  );
  try {
    const run = await blocked.runtime.orchestrator.start({ goal: 'hook 阻断', agentSessionId: 'as_hook0001', mode: 'bypass' });
    const done = await waitStatus(blocked.runtime, run.runId, ['done', 'failed']);
    assert.equal(done.status, 'done', JSON.stringify(done.lastError));
    assert.equal(fs.existsSync(path.join(blocked.root, 'blocked.txt')), false);
    const events = blocked.runtime.orchestrator.events(run.runId, { limit: 200 });
    assert.ok(events.some((e) => e.type === 'hook' && e.phase === 'preTool' && e.ok === false));
    assert.ok(events.some((e) => e.type === 'tool_result' && e.code === 'HOOK_DENIED'));
  } finally {
    blocked.runtime.orchestrator.close();
    blocked.runtime.hub.close();
    blocked.runtime.shell.cleanupAll();
  }

  const posted = makeRuntime(
    (text) => {
      if (text.includes('Runtime v4')) {
        return `[[TOOL]] ${JSON.stringify({ name: 'update_plan', args: { steps: [{ title: '写', status: 'in_progress' }] } })} [[/TOOL]]`;
      }
      if (text.includes('"tool":"update_plan"')) {
        return `[[TOOL]] ${JSON.stringify({ name: 'write_file', args: { path: 'posted.txt', content: 'y', mode: 'create' } })} [[/TOOL]]`;
      }
      return '完成';
    },
    { hooks: { postTool: [{ match: 'write_file', command: 'Write-Output post-ok' }] } },
  );
  try {
    const run = await posted.runtime.orchestrator.start({ goal: 'post hook', agentSessionId: 'as_hook0002', mode: 'bypass' });
    const done = await waitStatus(posted.runtime, run.runId, ['done', 'failed']);
    assert.equal(done.status, 'done', JSON.stringify(done.lastError));
    assert.equal(fs.readFileSync(path.join(posted.root, 'posted.txt'), 'utf8'), 'y');
    const results = done.ledger.turns.flatMap((t) => t.results || []);
    assert.ok(results.some((r) => r.data && /post-ok/.test(String(r.data.hook_output || ''))), JSON.stringify(results).slice(0, 500));
  } finally {
    posted.runtime.orchestrator.close();
    posted.runtime.hub.close();
    posted.runtime.shell.cleanupAll();
  }
});

test('orchestrator：conversationKey 扩展不暂停，真正切换才暂停', async () => {
  const { runtime } = makeRuntime(() => new Promise(() => {}));
  try {
    const run = await runtime.orchestrator.start({ goal: '等待中', agentSessionId: 'as_key00001', mode: 'bypass' });
    await new Promise((r) => setTimeout(r, 30));
    const expanded = await runtime.orchestrator.notifyConversationChanged(run.runId, 'mock/chat123');
    assert.equal(expanded.ok, true);
    assert.equal(runtime.store.get(run.runId).status, 'running');
    assert.equal(runtime.store.get(run.runId).conversationKey, 'mock/chat123');
    const changed = await runtime.orchestrator.notifyConversationChanged(run.runId, 'another-chat');
    assert.equal(changed.ok, false);
    assert.equal(runtime.store.get(run.runId).status, 'paused');
  } finally {
    runtime.orchestrator.close();
    runtime.hub.close();
    runtime.shell.cleanupAll();
  }
});

test('orchestrator：update_plan 参数错误回传模型重试，字符串 steps 也能建计划', async () => {
  const { runtime, root } = makeRuntime((text, { step }) => {
    if (step === 0) {
      return `[[TOOL]] ${JSON.stringify({ name: 'update_plan', args: { steps: [{}] } })} [[/TOOL]]`;
    }
    if (text.includes('BAD_ARGS')) {
      return `[[TOOL]] ${JSON.stringify({ name: 'update_plan', args: { steps: ['写文件', '运行测试', '总结'] } })} [[/TOOL]]`;
    }
    if (text.includes('"tool":"update_plan"')) {
      return `[[TOOL]] ${JSON.stringify({
        name: 'write_file',
        args: { path: 'planstr.txt', content: 'ok', mode: 'create' },
      })} [[/TOOL]]`;
    }
    return '完成';
  });
  try {
    const run = await runtime.orchestrator.start({ goal: '容错计划', agentSessionId: 'as_planstr1', mode: 'bypass' });
    const done = await waitStatus(runtime, run.runId, ['done', 'failed']);
    assert.equal(done.status, 'done', JSON.stringify(done.lastError));
    assert.deepEqual(done.plan.steps.map((s) => s.title), ['写文件', '运行测试', '总结']);
    assert.equal(fs.readFileSync(path.join(root, 'planstr.txt'), 'utf8'), 'ok');
    const events = runtime.orchestrator.events(run.runId, { limit: 100 });
    assert.ok(events.some((e) => e.type === 'tool_result' && e.code === 'BAD_ARGS'));
  } finally {
    runtime.orchestrator.close();
    runtime.hub.close();
    runtime.shell.cleanupAll();
  }
});

test('orchestrator：plan 模式拒绝写入且不产生文件', async () => {
  const { runtime, root } = makeRuntime((text, { step }) => {
    if (step === 0) {
      return `[[TOOL]] ${JSON.stringify({
        name: 'update_plan',
        args: { goal: '只出方案', steps: [{ title: '勘察', status: 'in_progress' }] },
      })} [[/TOOL]]`;
    }
    if (text.includes('"tool":"update_plan"')) {
      return `[[TOOL]] ${JSON.stringify({ name: 'write_file', args: { path: 'nope.txt', content: 'x', mode: 'create' } })} [[/TOOL]]`;
    }
    return '方案：先勘察，再实施。';
  });
  try {
    const run = await runtime.orchestrator.start({ goal: '只出方案', agentSessionId: 'as_test0002', mode: 'plan' });
    const done = await waitStatus(runtime, run.runId, ['done', 'failed']);
    assert.equal(fs.existsSync(path.join(root, 'nope.txt')), false);
    assert.ok(['done', 'failed'].includes(done.status));
    const events = runtime.orchestrator.events(run.runId, { afterSeq: 0, limit: 200 });
    assert.ok(events.some((e) => e.type === 'tool_result' && e.code === 'MODE_DENIED'), JSON.stringify(events.slice(-6)));
  } finally {
    runtime.orchestrator.close();
    runtime.hub.close();
    runtime.shell.cleanupAll();
  }
});
