// 工具协议 v3：HEREDOC 独占行状态机 + 自定义 :TAG 自举 + 定向路径反斜杠修复 + 防注入编码。
// core 层严禁引用任何浏览器全局。
import { CAPTURE_MODES, PROTOCOL_VERSION } from './constants.js';

export { CAPTURE_MODES, PROTOCOL_VERSION };

const STR_LITERAL = /"((?:[^"\\]|\\.)*)"/g;
const PATH_KEYS = new Set(['path', 'from', 'to', 'cwd', 'base_path']);

/** v4 下行信封：[[YBA:<runId>:<step>:<kind>]]。legacy 模式不使用。 */
export const ENVELOPE_RE = /^\s*\[\[YBA:[A-Za-z0-9_:-]+:[A-Za-z0-9_:-]+:[A-Za-z0-9_-]+\]\]\s*$/;

export function formatEnvelope(runId, step, kind) {
  return `[[YBA:${String(runId || 'run')}:${Number(step) || 0}:${String(kind || 'prompt')}]]`;
}

/** 去掉信封行；用于展示与最终答复清理。 */
export function stripEnvelope(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => !ENVELOPE_RE.test(line))
    .join('\n')
    .trim();
}

/**
 * 剥离模型回复中带当前 run nonce 的伪造结果块。
 * nonce 的唯一消费方：模型不能伪造系统观察。
 */
export function sanitizeModelReply(text, nonce) {
  const s = String(text || '');
  if (!nonce) return s;
  const n = String(nonce).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\[\\[TOOL_RESULT:${n}\\]\\][\\s\\S]*?\\[\\[\\/TOOL_RESULT:${n}\\]\\]`, 'gi');
  return s.replace(re, '').trim();
}

/**
 * 线上序列化：只对字符串字面量内部的 [[ / 【【 / 】】 / ``` 做 \u 转义，结构位置一律不动。
 * JSON.parse(wireStringify(x)) 必须深等于 x。
 */
export function wireStringify(value) {
  return JSON.stringify(value).replace(STR_LITERAL, (_m, inner) =>
    '"' +
    inner
      .replace(/\[\[/g, '\\u005b\\u005b')
      .replace(/【【/g, '\\u3010\\u3010')
      .replace(/】】/g, '\\u3011\\u3011')
      .replace(/```/g, '\\u0060\\u0060\\u0060') +
    '"',
  );
}

/** 仅针对 JSON 中 path/from/to/cwd 字段字符串字面量修复未双写的 Windows 单反斜杠（含 \t/\n/\r/\b/\f）。 */
function repairPathBackslashes(src) {
  return src.replace(
    /("(?:path|from|to|cwd|base_path)"\s*:\s*)"((?:[^"\\]|\\.)*)"/gi,
    (_full, prefix, inner) => {
      let fixed = '';
      for (let i = 0; i < inner.length; i++) {
        const c = inner[i];
        if (c !== '\\') {
          fixed += c;
          continue;
        }
        const n = inner[i + 1];
        if (n === undefined) {
          fixed += '\\\\';
          continue;
        }
        if (n === '\\') {
          fixed += '\\\\';
          i++;
          continue;
        }
        if (n === 'u' && /^[0-9a-fA-F]{4}/.test(inner.slice(i + 2, i + 6))) {
          fixed += inner.slice(i, i + 6);
          i += 5;
          continue;
        }
        if (n === '"') {
          fixed += '\\"';
          i++;
          continue;
        }
        // Windows 路径里的 \t \n \r \b \f \3 \D 等均视为字面反斜杠
        fixed += '\\\\';
      }
      return `${prefix}"${fixed}"`;
    },
  );
}

/** 修复普通字符串内的非法 JSON 转义（保留合法 \n/\t/\\ 等）。 */
function repairGenericBackslashes(src) {
  let out = '';
  let inStr = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (!inStr) {
      out += c;
      if (c === '"') inStr = true;
      continue;
    }
    if (c === '"') {
      inStr = false;
      out += c;
      continue;
    }
    if (c === '\\') {
      const n = src[i + 1];
      if (n === undefined) {
        out += '\\\\';
        continue;
      }
      if ('"\\/bfnrtu'.includes(n)) {
        out += '\\' + n;
        i++;
        continue;
      }
      out += '\\\\';
      continue;
    }
    out += c;
  }
  return out;
}

function lenientJson(body) {
  const trimmed = body.trim().replace(/^`+|`+$/g, '');
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {}
  const noTrailing = trimmed.replace(/,(\s*[}\]])/g, '$1');
  try {
    return { ok: true, value: JSON.parse(noTrailing) };
  } catch {}
  const pathRepaired = repairPathBackslashes(noTrailing);
  try {
    return { ok: true, value: JSON.parse(pathRepaired) };
  } catch {}
  try {
    return { ok: true, value: JSON.parse(repairGenericBackslashes(pathRepaired)) };
  } catch {}
  const first = pathRepaired.indexOf('{');
  const last = pathRepaired.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      return { ok: true, value: JSON.parse(repairGenericBackslashes(pathRepaired.slice(first, last + 1))) };
    } catch {}
  }
  return { ok: false };
}

/** 如果 JSON 字符串已经 parse 成功，检查 path/from/to/cwd 是否被误解析出了控制字符（如 \t \n \r \b \f）。 */
function parseHeaderJson(rawJson) {
  const hasControlInPath = (obj) => {
    const args = obj && (obj.args ?? obj.arguments ?? obj.parameters);
    if (!args || typeof args !== 'object') return false;
    for (const k of PATH_KEYS) {
      if (typeof args[k] === 'string' && /[\t\n\r\b\f]/.test(args[k])) return true;
    }
    return false;
  };
  const preRepaired = repairPathBackslashes(rawJson);
  const r1 = lenientJson(preRepaired);
  if (r1.ok && !hasControlInPath(r1.value)) return r1;
  return lenientJson(rawJson);
}

function normalizeCall(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const name = obj.name ?? obj.tool;
  const args = obj.args ?? obj.arguments ?? obj.parameters;
  if (typeof name !== 'string' || !/^[a-z_][a-z0-9_]*$/i.test(name)) return null;
  if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) return null;
  return { name, args: args ? { ...args } : {} };
}

function tagMatches(expectedTag, foundTag) {
  return (expectedTag || '') === (foundTag || '');
}

/**
 * 优先按独占行状态机提取 HEREDOC 块（不触碰内部正文任何代码围栏）：
 * [[TOOL(:TAG)?]] {json}
 *   [[OLD(:TAG)?]] ... [[NEW(:TAG)?]] ... (支持多组)
 *   或 [[CONTENT(:TAG)?]] ...
 * [[/TOOL(:TAG)?]]
 */
function extractHeredocBlocks(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const calls = [];
  const errors = [];
  const consumedLines = new Set();

  const HEADER_RE = /^\s*\[\[\s*TOOL(?::([A-Za-z0-9_-]{1,16}))?\s*\]\]\s*(\{.*\})\s*$/i;
  const MARKER_RE = /^\s*\[\[\s*(\/?TOOL|OLD|NEW|CONTENT)(?::([A-Za-z0-9_-]{1,16}))?\s*\]\]\s*$/i;

  for (let i = 0; i < lines.length; i++) {
    const hm = HEADER_RE.exec(lines[i]);
    if (!hm) continue;
    const tag = hm[1] || '';
    const jsonPart = hm[2];

    // 向后扫描：必须是 HEREDOC（紧邻出现 OLD/CONTENT 同 tag 标记）才由本状态机消费
    let j = i + 1;
    let firstMarker = null;
    while (j < lines.length) {
      const mm = MARKER_RE.exec(lines[j]);
      if (mm && tagMatches(tag, mm[2])) {
        firstMarker = { kind: mm[1].toUpperCase(), line: j };
        break;
      }
      // 若中间遇到另一条 TOOL 头或闭合在单行未换行，不是 HEREDOC
      if (/^\s*\[\[\s*TOOL(?::[A-Za-z0-9_-]{1,16})?\s*\]\]/i.test(lines[j])) break;
      j++;
    }
    if (!firstMarker || (firstMarker.kind !== 'OLD' && firstMarker.kind !== 'CONTENT')) {
      continue; // 交给标准单行/多行 JSON 解析器处理
    }

    const markers = [firstMarker];
    let closeLine = -1;
    for (let k = firstMarker.line + 1; k < lines.length; k++) {
      const mm = MARKER_RE.exec(lines[k]);
      if (!mm || !tagMatches(tag, mm[2])) continue;
      const kind = mm[1].toUpperCase();
      if (kind === '/TOOL') {
        closeLine = k;
        break;
      }
      if (kind === 'OLD' || kind === 'NEW' || kind === 'CONTENT') {
        markers.push({ kind, line: k });
      }
    }

    if (closeLine < 0) {
      errors.push({ code: 'BAD_PROTOCOL', message: `HEREDOC 工具块缺少闭合行 [[/TOOL${tag ? ':' + tag : ''}]]` });
      for (let idx = i; idx < lines.length; idx++) consumedLines.add(idx);
      break;
    }

    // 标记外层紧邻的 Markdown 围栏行一并消费，绝不触碰内部正文
    let markStart = i;
    let markEnd = closeLine;
    if (i > 0 && /^\s*```[a-zA-Z]*\s*$/.test(lines[i - 1])) markStart = i - 1;
    if (closeLine + 1 < lines.length && /^\s*```\s*$/.test(lines[closeLine + 1])) markEnd = closeLine + 1;
    for (let idx = markStart; idx <= markEnd; idx++) consumedLines.add(idx);

    const parsedHeader = parseHeaderJson(jsonPart);
    if (!parsedHeader.ok) {
      errors.push({ code: 'BAD_PROTOCOL', message: 'HEREDOC 工具块头部 JSON 不合法' });
      i = closeLine;
      continue;
    }
    const call = normalizeCall(parsedHeader.value);
    if (!call) {
      errors.push({ code: 'BAD_PROTOCOL', message: 'HEREDOC 工具块缺少合法的 name/args' });
      i = closeLine;
      continue;
    }

    const sliceBody = (openIdx, nextIdx) => {
      if (openIdx + 1 >= nextIdx) return '';
      return lines.slice(openIdx + 1, nextIdx).join('\n');
    };

    if (markers[0].kind === 'CONTENT') {
      call.args.content = sliceBody(markers[0].line, closeLine);
    } else {
      const edits = [];
      let valid = true;
      for (let mIdx = 0; mIdx < markers.length; mIdx += 2) {
        const mOld = markers[mIdx];
        const mNew = markers[mIdx + 1];
        if (!mOld || mOld.kind !== 'OLD' || !mNew || mNew.kind !== 'NEW') {
          valid = false;
          break;
        }
        const nextBoundary = mIdx + 2 < markers.length ? markers[mIdx + 2].line : closeLine;
        edits.push({
          old_str: sliceBody(mOld.line, mNew.line),
          new_str: sliceBody(mNew.line, nextBoundary),
        });
      }
      if (!valid || edits.length === 0) {
        errors.push({ code: 'BAD_PROTOCOL', message: 'HEREDOC [[OLD]] / [[NEW]] 配对不完整' });
        i = closeLine;
        continue;
      }
      call.args.edits = edits;
    }

    calls.push({ ...call, raw: lines.slice(i, closeLine + 1).join('\n'), heredoc: true });
    i = closeLine;
  }

  const remaining = lines.filter((_, idx) => !consumedLines.has(idx)).join('\n');
  return { calls, errors, remaining };
}

function stripOuterFences(text) {
  return text.replace(/```[a-zA-Z]*\s*\n?/g, '\n');
}

function braceExtract(s, from) {
  const start = s.indexOf('{', from);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

function extractJsonCandidates(rawText) {
  const out = [];
  const fence = /```[a-zA-Z]*\s*\n?([\s\S]*?)```/g;
  let m;
  while ((m = fence.exec(rawText))) out.push(m[1].trim());
  const t = String(rawText || '').trim();
  if (/^[{[]/.test(t)) out.push(t);
  // v5 协议：也接受裸 JSON（可能被网页渲染剥离围栏），tool 与 name 两种键都识别。
  const idx = t.search(/\{\s*"(?:name|tool)"\s*:/);
  if (idx >= 0) out.push(t.slice(idx));
  return out;
}

/**
 * v5 专用候选提取：只收「```yuanbao 等工具围栏」或「块内含 "tool" 键」的代码块，
 * 避免把正文里解释用的 ```json / `{"name":...}` 示例误判成工具调用。
 */
function extractRelayJsonCandidates(rawText) {
  const out = [];
  const fence = /```([a-zA-Z]*)\s*\n?([\s\S]*?)```/g;
  let m;
  while ((m = fence.exec(rawText))) {
    const tag = String(m[1] || '').toLowerCase();
    const body = m[2].trim();
    if (['yuanbao', 'yb', 'nexus', 'mcp', 'tool'].includes(tag) || /"tool"\s*:/.test(body)) {
      out.push(body);
    }
  }
  const t = String(rawText || '').trim();
  if (/^\{\s*"(?:tool|name)"\s*:/.test(t)) out.push(t);
  const idx = t.search(/\{\s*"tool"\s*:/);
  if (idx >= 0) out.push(t.slice(idx));
  return out;
}

/**
 * @param {string} text 模型回复
 * @param {{allowedNames?: string[]}} [opts] 允许的工具名（用于接受"裸 JSON/代码块"兜底）
 */
export function parseToolCalls(text, opts = {}) {
  if (typeof text !== 'string' || !text) return { calls: [], errors: [] };

  const cleaned = stripEnvelope(text);
  const hd = extractHeredocBlocks(cleaned);
  const calls = [...hd.calls];
  const errors = [...hd.errors];

  const rem = hd.remaining;

  // v3.2 硬拒绝全角括号【【TOOL】】与单括号 [TOOL]
  if (/【\s*【\s*TOOL\s*】\s*】/i.test(rem) || /(?:^|[^\[])\[\s*TOOL\s*\](?!\])/i.test(rem)) {
    errors.push({
      code: 'BAD_PROTOCOL',
      message: '检测到全角【【TOOL】】或单括号 [TOOL]，请严格使用半角双括号 [[TOOL]] ... [[/TOOL]]',
    });
    return { calls, errors };
  }

  const src = stripOuterFences(rem);
  const RE = /\[\[\s*TOOL\s*\]\]([\s\S]*?)\[\[\s*\/\s*TOOL\s*\]\]/gi;
  let m;
  let matched = 0;
  let lastEnd = 0;
  while ((m = RE.exec(src))) {
    matched++;
    lastEnd = RE.lastIndex;
    const parsed = parseHeaderJson(m[1]);
    if (!parsed.ok) {
      errors.push({ code: 'BAD_PROTOCOL', message: '工具块内不是合法 JSON' });
      continue;
    }
    const call = normalizeCall(parsed.value);
    if (!call) {
      errors.push({ code: 'BAD_PROTOCOL', message: '工具块缺少合法的 name/args' });
      continue;
    }
    calls.push({ ...call, raw: m[0] });
  }

  const openCount = (src.match(/\[\[\s*TOOL\s*\]\]/gi) || []).length;
  if (openCount > matched) {
    const json = braceExtract(src, lastEnd);
    if (json) {
      const parsed = parseHeaderJson(json);
      if (parsed.ok) {
        const call = normalizeCall(parsed.value);
        if (call) calls.push({ ...call, raw: json });
        else errors.push({ code: 'BAD_PROTOCOL', message: '工具块缺少合法的 name/args' });
      } else {
        errors.push({ code: 'BAD_PROTOCOL', message: '工具块 JSON 不完整' });
      }
    } else {
      errors.push({ code: 'BAD_PROTOCOL', message: '工具块未闭合' });
    }
  }

  if (calls.length === 0 && errors.length === 0 && Array.isArray(opts.allowedNames) && opts.allowedNames.length) {
    for (const cand of extractJsonCandidates(rem)) {
      const parsed = parseHeaderJson(cand);
      if (!parsed.ok) continue;
      const items = Array.isArray(parsed.value) ? parsed.value : [parsed.value];
      const found = [];
      for (const item of items) {
        const call = normalizeCall(item);
        if (call && opts.allowedNames.includes(call.name)) found.push({ ...call, raw: cand });
      }
      if (found.length) {
        calls.push(...found);
        break;
      }
    }
  }

  return { calls, errors };
}

/** v5：从 fenced / 裸 JSON 中提取工具调用（不依赖 allowedNames，未知工具交给执行层报错）。 */
export function parseJsonToolCalls(text) {
  const calls = [];
  const errors = [];
  if (typeof text !== 'string' || !text) return { calls, errors };
  const candidates = extractRelayJsonCandidates(stripEnvelope(text));
  const seen = new Set();
  for (const cand of candidates) {
    const parsed = parseHeaderJson(cand);
    if (!parsed.ok) continue;
    const items = Array.isArray(parsed.value) ? parsed.value : [parsed.value];
    for (const item of items) {
      const call = normalizeCall(item);
      if (!call) continue;
      const sig = `${call.name}|${JSON.stringify(call.args)}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      calls.push({ ...call, raw: cand });
    }
  }
  if (!calls.length && candidates.length) {
    errors.push({ code: 'BAD_PROTOCOL', message: '工具块存在，但无法解析为完整的 {tool, arguments} JSON' });
  }
  return { calls, errors };
}

/** 把模型常见的全角/单括号工具标记归一化成 [[TOOL]] / [[/TOOL]]（v5 容错）。 */
export function normalizeToolBrackets(text) {
  return String(text || '')
    .replace(/【\s*【\s*(\/?)\s*TOOL\s*】\s*】/gi, '[[$1TOOL]]')
    .replace(/【\s*(\/?)\s*TOOL\s*】/gi, '[[$1TOOL]]')
    .replace(/(?<!\[)\[\s*(\/?)\s*TOOL\s*\](?!\])/gi, '[[$1TOOL]]');
}

/** 剥离所有合法工具块后剩余的纯正文（用于判断气泡是否为纯工具气泡）。 */
export function stripToolBlocks(text) {
  if (typeof text !== 'string' || !text) return '';
  const cleaned = stripEnvelope(text);
  const hd = extractHeredocBlocks(cleaned);
  return hd.remaining
    .replace(/\[\[\s*TOOL\s*\]\][\s\S]*?\[\[\s*\/\s*TOOL\s*\]\]/gi, '')
    .replace(/```[a-zA-Z]*\s*([\s\S]*?)```/g, (full, body) =>
      /"tool"\s*:|"name"\s*:/.test(body) ? '' : full,
    )
    .trim();
}

/** 把工具结果编码为一条可发送的消息。默认 legacy（无 nonce/信封）；v4 传 {nonce, envelope}。 */
export function formatToolResults(results, opts = {}) {
  const { nonce = '', envelope = '' } = opts;
  const open = nonce ? `[[TOOL_RESULT:${nonce}]]` : '[[TOOL_RESULT]]';
  const close = nonce ? `[[/TOOL_RESULT:${nonce}]]` : '[[/TOOL_RESULT]]';
  const body = results
    .map((r) => {
      const payload = { tool: r.tool, ok: r.ok !== false };
      if (r.ok === false) payload.error = r.error || { code: 'INTERNAL', message: '未知错误' };
      else payload.data = r.data === undefined ? null : r.data;
      return `${open} ${wireStringify(payload)} ${close}`;
    })
    .join('\n');
  return envelope ? `${envelope}\n${body}` : body;
}

/** 从历史文本里移除工具结果块（DOM 兜底时避免把旧结果当新答复）。 */
export function stripToolResults(text) {
  return String(text || '').replace(/\[\[\s*TOOL_RESULT[\s\S]*?\[\[\s*\/\s*TOOL_RESULT\s*\]\]/gi, '');
}
