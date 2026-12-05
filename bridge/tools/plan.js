// update_plan：计划由 Orchestrator 处理，这里只提供元数据与规范化。
export const updatePlan = {
  name: 'update_plan',
  risk: 'meta',
  orchestrationOnly: true,
  description: '制定或整体替换任务计划（3-8 步）；每完成一步更新状态。',
  digestHint: '制定/更新 3-8 步计划',
  capabilities: { meta: true },
  params: { goal: 'string?', steps: 'array' },
  schema: {
    goal: { type: 'string', required: false, max: 300 },
    steps: { type: 'array', required: true, min: 1, max: 30 },
  },
};

function stepTitle(s) {
  if (typeof s === 'string') return s;
  if (!s || typeof s !== 'object') return '';
  for (const key of ['title', 'step', 'text', 'description', 'name']) {
    if (typeof s[key] === 'string' && s[key].trim()) return s[key];
  }
  return '';
}

export function normalizePlan(args = {}) {
  const raw = Array.isArray(args.steps) ? args.steps : [];
  if (!raw.length) {
    const err = new Error('steps 不能为空');
    err.code = 'BAD_ARGS';
    throw err;
  }
  const allowed = new Set(['pending', 'in_progress', 'completed', 'blocked']);
  let sawProgress = false;
  const steps = raw.slice(0, 30).map((s, i) => {
    const title = String(stepTitle(s)).trim().slice(0, 120);
    if (!title) {
      const err = new Error(`steps[${i}].title 不能为空`);
      err.code = 'BAD_ARGS';
      err.hint = 'steps 可传字符串数组，或 [{"title":"步骤","status":"pending"}]';
      throw err;
    }
    let status = allowed.has(s?.status) ? s.status : 'pending';
    if (status === 'in_progress') {
      if (sawProgress) status = 'pending';
      else sawProgress = true;
    }
    return { id: `s${i + 1}`, title, status, note: String(s?.note || '').slice(0, 500) };
  });
  return {
    goal: String(args.goal || '').slice(0, 300),
    steps,
  };
}

export function planProgress(plan) {
  const steps = plan?.steps || [];
  return {
    done: steps.filter((s) => s.status === 'completed').length,
    total: steps.length,
    inProgress: steps.filter((s) => s.status === 'in_progress').length,
  };
}
