// v5 relay：照 WebAgent 的网页中继模式。
// 模型在回复里写 ```yuanbao {"tool":"...","arguments":{...}}```，页面直接调本机 /exec，
// 再把结果作为下一条用户消息自动回填；没有 Runtime Driver / conversationKey / 计划门禁。
import { createController } from './controller.js';
import { parseToolCalls, parseJsonToolCalls, normalizeToolBrackets, wireStringify, stripToolBlocks } from './protocol.js';
import { buildRelayRefusalNudge, buildRelayForcedCall, buildRelayRejectionNudge } from './prompt.js';

const ARG_ALIASES = {
  file: 'path',
  file_path: 'path',
  filename: 'path',
  dir: 'path',
  directory: 'path',
  cmd: 'command',
  keyword: 'query',
  q: 'query',
};

/** v5 专用的协议错误提醒：不再提 [[TOOL]]，避免和旧协议历史互相干扰。 */
export const RELAY_BAD_PROTOCOL_NUDGE =
  '【协议提醒】上一条的工具块不完整或 JSON 不合法，未执行。请重新输出一个完整的 ```yuanbao 块：\n' +
  '```yuanbao\n{"tool":"工具名","arguments":{...}}\n```\n' +
  '字符串里的换行写成 \\n、反斜杠写成 \\\\，不要输出半截 JSON。若任务已完成，直接用自然语言总结，不要再输出工具块。';

/** 归一化模型常见的参数别名与多行内容写法。 */
export function normalizeRelayCall(call) {
  const rawName = String(call?.name || '').trim();
  const name = rawName.replace(/^(yuanbao|yba|nexus)_/i, '').toLowerCase();
  const args = { ...(call?.args || {}) };
  for (const [from, to] of Object.entries(ARG_ALIASES)) {
    if (args[to] === undefined && typeof args[from] === 'string') args[to] = args[from];
  }
  if (Array.isArray(args.content)) args.content = args.content.join('\n');
  if (args.content === undefined && Array.isArray(args.lines)) args.content = args.lines.join('\n');
  return { ...call, name, args };
}

/** v5 解析：容错全角/单括号；旧 [[TOOL]] HEREDOC 兼容；普通 JSON 块允许一轮多个。 */
export function parseRelayReply(text, { allowedNames = [] } = {}) {
  const cleaned = normalizeToolBrackets(text);
  // 旧 [[TOOL]] 只在"整条回复就是这个块"时执行；正文里复述示例不能真的跑掉。
  const hasLegacy = /\[\[\s*\/?\s*TOOL\s*\]\]/i.test(cleaned);
  const legacy = hasLegacy && stripToolBlocks(cleaned).length < 20
    ? parseToolCalls(cleaned, { allowedNames })
    : { calls: [], errors: [] };
  if (legacy.calls.some((c) => c.heredoc)) {
    return { calls: legacy.calls.map(normalizeRelayCall), errors: legacy.errors };
  }
  const json = parseJsonToolCalls(cleaned);
  if (json.calls.length) {
    return { calls: json.calls.map(normalizeRelayCall), errors: json.errors };
  }
  if (legacy.calls.length) {
    return { calls: legacy.calls.map(normalizeRelayCall), errors: legacy.errors };
  }
  // v5 只认 ```yuanbao / 裸 JSON。正文里复述 [[TOOL]] 不应报协议错误，
  // 否则会发"格式不合法"提醒，反而强化模型"这是伪造标记"的判断。
  return { calls: [], errors: json.errors };
}

/** 本地结果暂存：大结果给 result_id，模型用 read_result 分段取回。 */
function createSpool() {
  const items = new Map();
  let seq = 0;
  return {
    put(text) {
      const id = `rr${++seq}`;
      items.set(id, String(text));
      return id;
    },
    read(id, offset = 0, limit = 4000) {
      const text = items.get(String(id || ''));
      if (text === undefined) return null;
      const start = Math.max(0, Number(offset) || 0);
      const size = Math.min(Math.max(Number(limit) || 4000, 1), 8000);
      const content = text.slice(start, start + size);
      const next = start + content.length < text.length ? start + content.length : null;
      return { content, next, next_offset: next, total: text.length, offset: start };
    },
  };
}

/** 失败回填必带的澄清：个别调用失败不等于桥接断开，避免模型误判成"访问不到本机"。 */
export const FAILURE_NOTE =
  '单个工具失败不代表本机通道断开，工具仍然可用，不要说"访问不到本机"；请按 code/hint 修正参数后重试。';

function previewOf(text, headChars = 1200, tailChars = 400) {
  if (text.length <= headChars + tailChars) return text;
  return `${text.slice(0, headChars)}\n... [中间省略] ...\n${text.slice(-tailChars)}`;
}

/**
 * 工具结果回填：始终输出合法 JSON，并控制整条消息预算。
 * 超过预算时：有 spool 就给 result_id + 预览（优先暂存 content 原文）；没有 spool 就只给预览。
 */
export function formatRelayFeedback(results, { maxResultChars = 8000, spool = null } = {}) {
  let used = 0;
  const blocks = (results || []).map((r) => {
    const scriptFailed = Boolean(r.ok && r.data && r.data.ok === false);
    const failed = !r.ok || scriptFailed;
    const head = failed ? `【工具结果】${r.tool} · 失败` : `【工具结果】${r.tool} · 成功`;
    if (!r.ok) {
      const e = r.error || {};
      const lines = [`- code: ${e.code || 'INTERNAL'}`, `- message: ${e.message || '未知错误'}`];
      if (e.hint) lines.push(`- hint: ${e.hint}`);
      return `${head}\n${lines.join('\n')}\n- note: ${FAILURE_NOTE}`;
    }
    let json = wireStringify(r.data === undefined ? null : r.data);
    if (scriptFailed) {
      const d = r.data;
      const e = d.error || {};
      const lines = [
        `- code: ${e.code || 'SCRIPT_FAILED'}`,
        `- message: ${e.message || '脚本执行失败'}`,
        `- exitCode: ${d.exitCode}`,
        `- timedOut: ${Boolean(d.timedOut)}`,
      ];
      if (e.hint) lines.push(`- hint: ${e.hint}`);
      if (d.stderr) lines.push(`- stderr: ${String(d.stderr).slice(-1200)}`);
      lines.push(`- note: ${FAILURE_NOTE}`);
      return `${head}\n${lines.join('\n')}\n\`\`\`json\n${json.length > 4000 ? wireStringify({ truncated: true, chars: json.length, preview: previewOf(json) }) : json}\n\`\`\``;
    }
    const budget = Math.max(1600, maxResultChars - used);
    const hasBridgeHandle = Boolean(r.data && typeof r.data === 'object' && (r.data.result_id || r.data.handle_id));
    if (!hasBridgeHandle && json.length > budget) {
      const raw = r.data && typeof r.data.content === 'string' ? r.data.content : json;
      const envelope = { truncated: true, chars: raw.length, preview: previewOf(raw) };
      if (spool) {
        const id = spool.put(raw);
        envelope.result_id = id;
        envelope.hint = `用 read_result({result_id:"${id}",offset:0,limit:4000}) 分段读取；offset 取上一次返回的 next`;
      } else {
        envelope.hint = '结果过大，请缩小读取范围（end_line / limit）后重试';
      }
      json = wireStringify(envelope);
    }
    used += json.length + 220;
    return `${head}\n\`\`\`json\n${json}\n\`\`\``;
  });
  return `${blocks.join('\n\n')}\n\n【下一步】任务已完成就直接用自然语言总结（做了什么、改了哪些文件、测试结果、剩余风险），不要再输出 \`\`\`yuanbao 块；还需要操作就只输出一个 \`\`\`yuanbao 块。`;
}

/**
 * 创建 v5 relay 控制器。
 * @param {object} opts 同 createController；exec 会被包装以归一化参数并处理本地 read_result。
 */
export function createRelay(opts) {
  const { exec, toolNames = [], ...rest } = opts;
  const spool = createSpool();

  async function relayExec(call) {
    const normalized = normalizeRelayCall(call);
    if (normalized.name === 'read_result') {
      const hit = spool.read(normalized.args.result_id, normalized.args.offset, normalized.args.limit);
      if (hit) return { status: 'ok', data: hit };
      // 本地 spool 没有 → 可能是桥接的 hnd_ 句柄，转发给 /exec 的 read_result。
      return exec(normalized);
    }
    return exec(normalized);
  }

  return createController({
    ...rest,
    // relay 每轮只回填一个块，40 步足够跑完一次真实改造；仍可被调用方覆盖。
    limits: { maxStepsPerRun: 40, ...(rest.limits || {}), maxResultCharsPerMessage: 200000 },
    toolNames,
    parseReply: (text) => parseRelayReply(text, { allowedNames: toolNames }),
    formatFeedback: (results) => formatRelayFeedback(results, { spool }),
    exec: relayExec,
    badProtocolNudge: RELAY_BAD_PROTOCOL_NUDGE,
    forcedCallText: rest.forcedCallText || buildRelayForcedCall(rest.activeWorkspace || ''),
    refusalNudgeText: rest.refusalNudgeText || buildRelayRefusalNudge(toolNames),
    rejectionNudgeText: rest.rejectionNudgeText || buildRelayRejectionNudge(),
  });
}
