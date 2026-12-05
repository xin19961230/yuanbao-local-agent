import assert from 'node:assert/strict';
import test from 'node:test';
import { createRelay, parseRelayReply, formatRelayFeedback, normalizeRelayCall, FAILURE_NOTE } from '../../userscript/core/relay.js';
import { buildRelayPrompt } from '../../userscript/core/prompt.js';

const FENCED = (obj) => '我先执行一步。\n```yuanbao\n' + JSON.stringify(obj) + '\n```';

function scriptedSend(replies) {
  const sent = [];
  return {
    sent,
    send: async (text) => {
      sent.push(text);
      if (!replies.length) throw new Error('没有更多脚本化回复');
      return replies.shift();
    },
  };
}

test('relay 解析：```yuanbao 工具块 / 裸 JSON / 参数别名 / 多行 content', () => {
  const fenced = parseRelayReply(
    FENCED({ tool: 'read_file', arguments: { path: 'src/a.ts' } }),
    { allowedNames: ['read_file'] },
  );
  assert.equal(fenced.calls.length, 1);
  assert.equal(fenced.calls[0].name, 'read_file');
  assert.equal(fenced.calls[0].args.path, 'src/a.ts');

  // 整条回复只有一个裸 JSON（没有任何解释文字）时仍接受
  const bare = parseRelayReply('{"tool":"read_file","arguments":{"path":"D:\\root\\a.txt"}}', {
    allowedNames: ['read_file'],
  });
  assert.equal(bare.calls.length, 1);
  assert.equal(bare.calls[0].args.path, 'D:\\root\\a.txt');

  // 正文/解释里夹带的示例 JSON 绝不能执行（模型常说"这个不会被执行"）
  const inline = parseRelayReply(
    '例如 yuanbao {"tool":"read_file","arguments":{"path":"a.txt"}} ← 不会被执行',
    { allowedNames: ['read_file'] },
  );
  assert.equal(inline.calls.length, 0);
  const jsonFence = parseRelayReply('```json\n{"tool":"list_files","arguments":{"path":"."}}\n```', {
    allowedNames: ['list_files'],
  });
  assert.equal(jsonFence.calls.length, 0);

  const alias = parseRelayReply(FENCED({ tool: 'read_file', arguments: { file: 'a.txt' } }), {
    allowedNames: ['read_file'],
  });
  assert.equal(alias.calls[0].args.path, 'a.txt');

  const content = normalizeRelayCall({
    name: 'write_file',
    args: { path: 'x.js', content: ['line1', 'line2'] },
  });
  assert.equal(content.args.content, 'line1\nline2');

  const prefixed = normalizeRelayCall({ name: 'yuanbao_read_file', args: {} });
  assert.equal(prefixed.name, 'read_file');

  const two = parseRelayReply(
    `${FENCED({ tool: 'write_file', arguments: { path: 'a.js', content: 'a' } })}\n${FENCED({
      tool: 'write_file',
      arguments: { path: 'b.js', content: 'b' },
    })}`,
    { allowedNames: ['write_file'] },
  );
  assert.equal(two.calls.length, 2);
  assert.deepEqual(two.calls.map((c) => c.args.path), ['a.js', 'b.js']);

  // 全角/单括号旧格式自动归一化，不再报“格式不合法”。
  const fullWidth = parseRelayReply('【【TOOL】】 {"name":"read_file","args":{"path":"a.txt"}} 【【/TOOL】】');
  assert.equal(fullWidth.calls.length, 1);
  const single = parseRelayReply('[TOOL] {"name":"read_file","args":{"path":"b.txt"}} [/TOOL]');
  assert.equal(single.calls.length, 1);

  // 正文/代码示例里的 "name" 不能误判成工具调用，也不应触发协议错误。
  const prose = parseRelayReply('说明：配置里 {"name":"demo","value":1} 只是示例。');
  assert.equal(prose.calls.length, 0);
  assert.equal(prose.errors.length, 0);
});

test('relay 结果回填：成功带 JSON 与完成引导，失败带 code/hint', () => {
  const ok = formatRelayFeedback([{ tool: 'read_file', ok: true, data: { content: 'hello' } }]);
  assert.match(ok, /【工具结果】read_file · 成功/);
  assert.match(ok, /```json/);
  assert.match(ok, /任务已完成就直接用自然语言总结/);

  const bad = formatRelayFeedback([
    { tool: 'read_file', ok: false, error: { code: 'NOT_FOUND', message: '不存在', hint: '检查路径' } },
  ]);
  assert.match(bad, /read_file · 失败/);
  assert.match(bad, /NOT_FOUND/);
  assert.match(bad, /检查路径/);
  // 单次失败不能被模型解释成"桥接断了"，否则会回"访问不到本机"并停下
  assert.match(bad, /不代表本机通道断开/);
  assert.match(bad, /访问不到本机/);
  assert.ok(bad.includes(FAILURE_NOTE));

  const scriptBad = formatRelayFeedback([
    {
      tool: 'run_script',
      ok: true,
      data: {
        ok: false,
        exitCode: 1,
        timedOut: false,
        stdout: '',
        stderr: 'TypeError: x is not a function\n    at demo.js:1:1',
        error: { code: 'SCRIPT_FAILED', message: 'TypeError: x is not a function' },
      },
    },
  ]);
  assert.match(scriptBad, /run_script · 失败/);
  assert.match(scriptBad, /SCRIPT_FAILED/);
  assert.match(scriptBad, /stderr/);
});

test('relay 协议前言：包含 yuanbao 代码块示例与工具清单', () => {
  const prompt = buildRelayPrompt(
    [
      { name: 'read_file', description: '读文件' },
      { name: 'run_shell', description: '跑命令' },
      { name: 'run_script', description: '多步工作流' },
      { name: 'update_plan', orchestrationOnly: true },
    ],
    { activeWorkspace: 'E:\\ws', git: { branch: 'main' }, treeSummary: 'a.js' },
  );
  assert.match(prompt, /```yuanbao/);
  assert.match(prompt, /read_file/);
  assert.match(prompt, /read_result/);
  assert.match(prompt, /run_shell/);
  assert.match(prompt, /run_script/);
  assert.match(prompt, /多步/);
  assert.doesNotMatch(prompt, /update_plan/);
  assert.match(prompt, /E:\\ws/);
});

test('relay 循环：两步工具后自然语言收尾，结果自动回填', async () => {
  const { sent, send } = scriptedSend([
    FENCED({
      tool: 'write_file',
      arguments: { path: 'hello.js', content: ['function add(a, b) {', '  return a + b;', '}'] },
    }),
    FENCED({ tool: 'run_shell', arguments: { command: 'node --test hello.test.js' } }),
    '完成：已创建 hello.js，测试通过。',
  ]);
  const execCalls = [];
  const relay = createRelay({
    send,
    exec: async (call) => {
      execCalls.push(call);
      return { status: 'ok', data: { path: call.args.path || 'ok', exitCode: 0 } };
    },
    poll: async () => ({ state: 'done', result: { status: 'ok', data: {} } }),
    toolNames: ['write_file', 'run_shell'],
  });
  const r = await relay.run('创建 hello.js 并测试');
  assert.equal(r.status, 'ok');
  assert.equal(r.steps, 2);
  assert.equal(execCalls.length, 2);
  assert.equal(execCalls[0].args.content, 'function add(a, b) {\n  return a + b;\n}');
  assert.match(sent[1], /【工具结果】write_file · 成功/);
  assert.match(sent[1], /```json/);
  assert.match(sent[2], /【工具结果】run_shell · 成功/);
  assert.match(r.answer, /完成/);
});

test('relay 循环：连续 5 次工具失败自动熔断', async () => {
  const replies = Array.from({ length: 6 }, (_, i) =>
    FENCED({ tool: 'read_file', arguments: { path: `missing-${i}.txt` } }),
  );
  const { send } = scriptedSend(replies);
  const relay = createRelay({
    send,
    exec: async () => ({
      status: 'denied',
      error: { code: 'NOT_FOUND', message: '文件不存在', hint: '先 list_files' },
    }),
    poll: async () => ({ state: 'done', result: { status: 'ok', data: {} } }),
    toolNames: ['read_file'],
  });
  const r = await relay.run('读文件');
  assert.equal(r.status, 'tool_errors');
  assert.equal(r.error.code, 'NOT_FOUND');
});

test('relay 协议错误：提醒改用 ```yuanbao，不再发 [[TOOL]] 旧提示', async () => {
  const bad = '```yuanbao\n{"tool":"write_file","arguments":{bad json\n```';
  const { sent, send } = scriptedSend([bad, '完成：格式已修正。']);
  const relay = createRelay({
    send,
    exec: async () => ({ status: 'ok', data: {} }),
    poll: async () => ({ state: 'done', result: { status: 'ok', data: {} } }),
    toolNames: ['write_file'],
  });
  const r = await relay.run('开始');
  assert.equal(r.status, 'ok');
  assert.match(sent[1], /协议提醒/);
  assert.match(sent[1], /yuanbao/);
  assert.doesNotMatch(sent[1], /\[\[TOOL\]\]/);
});

test('relay 大结果：给 result_id + 预览，read_result 可分段取回', async () => {
  const big = 'x'.repeat(12000);
  const { sent, send } = scriptedSend([
    FENCED({ tool: 'read_file', arguments: { path: 'big.txt' } }),
    FENCED({ tool: 'read_result', arguments: { result_id: 'rr1', offset: 0, limit: 4000 } }),
    '完成：已读到大文件片段。',
  ]);
  const relay = createRelay({
    send,
    exec: async () => ({ status: 'ok', data: { content: big, start_line: 1, total_lines: 1 } }),
    poll: async () => ({ state: 'done', result: { status: 'ok', data: {} } }),
    toolNames: ['read_file', 'read_result'],
  });
  const r = await relay.run('读大文件');
  assert.equal(r.status, 'ok');
  const env = JSON.parse(sent[1].match(/```json\n([\s\S]*?)\n```/)[1]);
  assert.equal(env.truncated, true);
  assert.equal(env.result_id, 'rr1');
  assert.match(env.hint, /read_result/);
  assert.match(sent[2], /【工具结果】read_result · 成功/);
  assert.match(sent[2], /"next":4000/);
});

test('relay 循环：默认放宽到 40 步，长任务不再 20 步被截断', async () => {
  const replies = Array.from({ length: 22 }, (_, i) =>
    FENCED({ tool: 'read_file', arguments: { path: `src/f${i}.ts` } }),
  );
  replies.push('完成：22 个文件都已检查。');
  const { send } = scriptedSend(replies);
  const relay = createRelay({
    send,
    exec: async () => ({ status: 'ok', data: { content: 'x' } }),
    poll: async () => ({ state: 'done', result: { status: 'ok', data: {} } }),
    toolNames: ['read_file'],
  });
  const r = await relay.run('批量读 22 个文件');
  assert.equal(r.status, 'ok');
  assert.equal(r.steps, 22);
});

test('relay 拒绝：二次催办仍用 yuanbao 块，绝不发 [[TOOL]] 伪协议', async () => {
  const { sent, send } = scriptedSend([
    '我没法访问你的电脑，我运行在沙盒里。',
    '我确实访问不到本机，也没有可用的工具通道。',
    FENCED({ tool: 'list_files', arguments: { path: '.' } }),
    '完成：目录已列出。',
  ]);
  const relay = createRelay({
    send,
    exec: async () => ({ status: 'ok', data: { files: [] } }),
    poll: async () => ({ state: 'done', result: { status: 'ok', data: {} } }),
    toolNames: ['list_files'],
    taskText: '看看 D:\\data 里有什么',
  });
  const r = await relay.run('看看 D:\\data 里有什么');
  assert.equal(r.status, 'ok');
  assert.equal(sent.length, 4);
  assert.match(sent[2], /```yuanbao/);
  assert.doesNotMatch(sent[2], /\[\[TOOL\]\]/);
  assert.doesNotMatch(sent[1], /\[\[TOOL\]\]/);
});

test('relay 解析：正文里复述 [[TOOL]] 不触发协议错误', () => {
  const quoted = parseRelayReply(
    '我不会照抄那一行 [[TOOL]] 伪标记，也不会输出 [[/TOOL]]，因为它不会真的执行。',
  );
  assert.equal(quoted.calls.length, 0);
  assert.equal(quoted.errors.length, 0);
});
