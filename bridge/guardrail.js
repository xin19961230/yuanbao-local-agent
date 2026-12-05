// Token Guardrail：所有 /exec 与 /executions 出口统一经过这里。
// 顺序：图片 Base64 剥离 → 大列表句柄化 → 超长字符串中间截断。
import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from './config.js';

const LIST_FIELDS = new Set(['files', 'matches', 'items', 'entries', 'results', 'commits', 'logs', 'steps']);
const IMAGE_KEYS = new Set(['base64Data', 'base64', 'data']);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function imageExt(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'gif';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}

function saveImageBuffer(buf) {
  const dir = path.join(homeDir(), 'artifacts', 'images');
  fs.mkdirSync(dir, { recursive: true });
  const ext = imageExt(buf);
  if (!ext) return null;
  const name = `img_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
  const file = path.join(dir, name);
  fs.writeFileSync(file, buf);
  return { path: file, bytes: buf.length };
}

function trySaveBase64(b64, preferredExt = '') {
  try {
    const buf = Buffer.from(String(b64), 'base64');
    if (buf.length < 32 || buf.length > MAX_IMAGE_BYTES) return null;
    const saved = saveImageBuffer(buf);
    if (saved) return saved;
  } catch {}
  return null;
}

function imageNotice(saved) {
  return `[图片已保存至本地: ${saved.path.replace(/\\/g, '/')} (${(saved.bytes / 1024).toFixed(1)} KB)，已剥离 Base64 以保护上下文]`;
}

/** 中间截断：保留头 55% + 尾 35%，中间插入可读提示。 */
export function middleTruncate(text, maxChars = 16000) {
  const s = String(text || '');
  const cap = Math.max(1000, Number(maxChars) || 16000);
  if (s.length <= cap) return s;
  const headLen = Math.floor(cap * 0.55);
  const tailLen = Math.floor(cap * 0.35);
  const omitted = s.length - headLen - tailLen;
  if (omitted <= 200) return s;
  return `${s.slice(0, headLen)}\n\n... [YBA Guardrail: 输出过长（原始 ${s.length} 字符），已截断中间 ${omitted} 字符；如需完整数据请用 read_result 分页读取] ...\n\n${s.slice(-tailLen)}`;
}

/** 替换 data:image/...;base64,... 形式的图片载荷。 */
export function stripDataUriImages(text) {
  return String(text || '').replace(/data:image\/([a-zA-Z0-9+.-]+);base64,([A-Za-z0-9+/=]{100,})/g, (_m, _ext, b64) => {
    const saved = trySaveBase64(b64);
    return saved ? imageNotice(saved) : `[图片 Base64 已剥离（约 ${Math.round(b64.length / 1024)} KB），未保存]`;
  });
}

function buildHandleEnvelope(handles, sourceTool, list, key) {
  const id = handles.create(sourceTool || key || 'unknown', list);
  return {
    result_id: id,
    source_tool: sourceTool || key || 'unknown',
    total: list.length,
    sample: list.slice(0, 3),
    has_more: true,
    hint: `结果已句柄化（${list.length} 条）。用 read_result({result_id:"${id}",offset:0,limit:20,filter:"关键词或{key:value}"}) 分页读取`,
  };
}

/** 大列表句柄化：只处理一个数组字段，保留其它标量字段。 */
export function handleize(data, { handles, sourceTool = '', threshold = 20 } = {}) {
  if (!handles || data === null || data === undefined) return data;
  if (Array.isArray(data)) {
    if (data.length <= threshold) return data;
    const env = buildHandleEnvelope(handles, sourceTool, data, '');
    return { ...env, items: env.sample };
  }
  if (typeof data !== 'object') return data;

  for (const [key, value] of Object.entries(data)) {
    if (!Array.isArray(value) || value.length <= threshold) continue;
    if (!LIST_FIELDS.has(key) && key !== 'items') continue;
    const env = buildHandleEnvelope(handles, sourceTool, value, key);
    return {
      ...data,
      [key]: env.sample,
      result_id: env.result_id,
      source_tool: env.source_tool,
      total: env.total,
      has_more: true,
      hint: env.hint,
    };
  }
  return data;
}

/** 递归处理字符串：图片剥离 + 中间截断。 */
export function sanitizeValue(value, { maxChars = 16000 } = {}) {
  if (typeof value === 'string') return middleTruncate(stripDataUriImages(value), maxChars);
  if (Array.isArray(value)) return value.map((v) => sanitizeValue(v, { maxChars }));
  if (!value || typeof value !== 'object') return value;

  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (typeof val === 'string' && IMAGE_KEYS.has(key) && val.length > 200) {
      const saved = trySaveBase64(val);
      if (saved) {
        out[`${key}SavedPath`] = saved.path.replace(/\\/g, '/');
        out[`${key}Notice`] = `已保存为本地文件 (${(saved.bytes / 1024).toFixed(1)} KB)，已剥离 Base64`;
        continue;
      }
    }
    out[key] = sanitizeValue(val, { maxChars });
  }
  return out;
}

/**
 * 创建 Guardrail。`sourceTool === 'read_result'` 时直接放行，避免二次截断。
 */
export function createGuardrail({ cfg, handles } = {}) {
  const maxChars = Math.max(1000, Number(cfg?.context?.guardrailMaxChars) || 16000);
  const threshold = Math.max(1, Number(cfg?.context?.handleThreshold) || 20);

  function apply(data, { sourceTool = '' } = {}) {
    if (sourceTool === 'read_result') return data;
    const withHandles = handleize(data, { handles, sourceTool, threshold });
    return sanitizeValue(withHandles, { maxChars });
  }

  return { apply, maxChars, threshold };
}
