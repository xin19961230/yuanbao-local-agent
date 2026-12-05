// ask_user：由 Orchestrator 处理，这里只提供元数据。
export const askUser = {
  name: 'ask_user',
  risk: 'meta',
  orchestrationOnly: true,
  description: '需要用户做不可逆选择或补充关键信息时提问；不要猜。',
  digestHint: '向用户提问（不可逆选择）',
  capabilities: { meta: true },
  params: { question: 'string', options: 'array?', allow_free_text: 'boolean?', timeout_ms: 'number?' },
  schema: {
    question: { type: 'string', required: true, min: 1, max: 500 },
    options: { type: 'array', required: false, max: 4 },
    allow_free_text: { type: 'boolean', required: false },
    timeout_ms: { type: 'number', required: false, max: 600000 },
  },
};

export function normalizeQuestion(args = {}) {
  const question = String(args.question || '').trim().slice(0, 500);
  if (!question) {
    const err = new Error('question 不能为空');
    err.code = 'BAD_ARGS';
    throw err;
  }
  const options = (Array.isArray(args.options) ? args.options : [])
    .slice(0, 4)
    .map((o, i) => ({
      label: String(o?.label || o?.text || `选项 ${i + 1}`).slice(0, 80),
      description: String(o?.description || '').slice(0, 200),
    }));
  const timeout = Math.min(Math.max(Number(args.timeout_ms) || 300000, 1000), 600000);
  return { question, options, allowFreeText: args.allow_free_text !== false, timeoutMs: timeout };
}
