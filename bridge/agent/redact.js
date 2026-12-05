// 脱敏：只处理高置信度密钥模式；不修改磁盘，只影响发往页面的工具结果。
const PATTERNS = [
  [/(-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)[\s\S]*?(-----END [A-Z0-9 ]*PRIVATE KEY-----)/g, '$1[REDACTED:PRIVATE_KEY]$2'],
  [/\b(sk-[A-Za-z0-9_-]{20,})\b/g, '[REDACTED:OPENAI_KEY]'],
  [/\b(ghp_[A-Za-z0-9]{20,})\b/g, '[REDACTED:GITHUB_TOKEN]'],
  [/\b(AKIA[0-9A-Z]{16})\b/g, '[REDACTED:AWS_KEY]'],
  [/(Authorization\s*:\s*Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED:TOKEN]'],
  [/^([A-Z][A-Z0-9_]{2,})=(.{16,})$/gm, '$1=[REDACTED:SECRET]'],
];

export function redactSecrets(text) {
  let out = String(text ?? '');
  for (const [re, to] of PATTERNS) {
    try {
      out = out.replace(re, to);
    } catch {}
  }
  return out;
}

export function redactDeep(value) {
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v);
    return out;
  }
  return value;
}
