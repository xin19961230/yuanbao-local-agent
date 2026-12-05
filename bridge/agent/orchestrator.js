// Orchestrator：服务端状态机、回合循环、计划、守卫、停止/恢复、检查点回退。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ToolError } from '../tools/common.js';
import { formatToolResults } from '../../shared/protocol.js';
import { parseToolCalls, sanitizeModelReply } from '../../shared/protocol.js';
import { looksLikeQuestion, looksLikeRefusal } from '../../shared/intent.js';
import { normalizePlan, planProgress } from '../tools/plan.js';
import { normalizeQuestion } from '../tools/ask-user.js';
import { redactDeep } from './redact.js';
import { isConversationExpansion } from './driver-hub.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rid(prefix) {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function hashText(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 16);
}

function isMutating(tool) {
  const c = tool?.capabilities || {};
  return Boolean(c.fsWrite || c.exec);
}

function toErrorResult(tool, err) {
  return {
    tool,
    ok: false,
    error: {
      code: err.code || 'INTERNAL',
      message: err.message || String(err),
      hint: err.hint || '请读取错误信息后调整参数或换一种方式',
      retryable: !['MODE_DENIED', 'PLAN_REQUIRED', 'CONFIRM_REJECTED', 'CONFIRM_TIMEOUT'].includes(err.code),
    },
  };
}

function summarize(toolName, data) {
  if (!data || typeof data !== 'object') return '';
  if (Array.isArray(data.files)) return `${data.files.length} 个文件`;
  if (Array.isArray(data.matches)) return `${data.matches.length} 处匹配`;
  if (typeof data.hunks === 'number') return `${data.hunks} 处修改`;
  if (typeof data.exitCode === 'number') return `exit=${data.exitCode}`;
  if (typeof data.size === 'number') return `${data.size} 字节`;
  if (typeof data.bytes === 'number') return `${data.bytes} 字节`;
  if (typeof data.content === 'string') return `${data.content.length} 字`;
  if (typeof data.text === 'string') return `${data.text.length} 字`;
  if (typeof data.lines === 'string') return data.lines;
  if (data.plan) {
    const p = planProgress(data.plan);
    return `计划 ${p.done}/${p.total}`;
  }
  if (toolName === 'update_plan') return '计划已更新';
  return '';
}

function validateArgs(tool, args) {
  const schema = tool.schema;
  if (!schema || typeof schema !== 'object') return;
  for (const [key, def] of Object.entries(schema)) {
    if (!def) continue;
    const v = args[key];
    if (v === undefined || v === null) {
      if (def.required) throw new ToolError('BAD_ARGS', `缺少参数 ${key}`, `示例：${JSON.stringify({ [key]: '...' })}`);
      continue;
    }
    const type = def.type;
    if (type === 'string' && typeof v !== 'string') throw new ToolError('BAD_ARGS', `${key} 必须是字符串`);
    if (type === 'number' && (typeof v !== 'number' || !Number.isFinite(v))) throw new ToolError('BAD_ARGS', `${key} 必须是数字`);
    if (type === 'boolean' && typeof v !== 'boolean') throw new ToolError('BAD_ARGS', `${key} 必须是布尔值`);
    if (type === 'array' && !Array.isArray(v)) throw new ToolError('BAD_ARGS', `${key} 必须是数组`);
    if (type === 'object' && (typeof v !== 'object' || Array.isArray(v))) throw new ToolError('BAD_ARGS', `${key} 必须是对象`);
    if (typeof v === 'string' && def.max && v.length > def.max) throw new ToolError('BAD_ARGS', `${key} 超过 ${def.max} 字符`);
    if (Array.isArray(v) && def.max && v.length > def.max) throw new ToolError('BAD_ARGS', `${key} 最多 ${def.max} 项`);
    if (Array.isArray(v) && def.min && v.length < def.min) throw new ToolError('BAD_ARGS', `${key} 至少 ${def.min} 项`);
  }
}

export function createOrchestrator({
  cfg,
  store,
  hub,
  executor,
  workspace,
  risk,
  approval,
  shell,
  snapshots,
  tools,
  audit,
  context,
  hooks = null,
  pageChannel = null,
  now = Date.now,
  onEvent = () => {},
}) {
  const controllers = new Map();
  const activeRuns = new Set();
  const questions = new Map(); // questionId -> {resolve,reject,timer,runId}
  let closed = false;

  function emit(type, payload = {}) {
    try {
      onEvent({ type, ...payload });
    } catch {}
  }

  function event(runId, type, payload) {
    try {
      store.appendEvent(runId, type, payload);
    } catch {}
    emit(type, { runId, ...payload });
  }

  function activeCount() {
    return activeRuns.size;
  }

  function resolveMode(requested) {
    const auto = cfg.agent?.defaultMode || 'auto';
    const fallback = risk?.getMode?.() === 'guarded' ? 'default' : 'bypass';
    const mode = requested || (auto === 'auto' ? fallback : auto);
    if (!['plan', 'default', 'acceptEdits', 'bypass'].includes(mode)) {
      throw new ToolError('BAD_ARGS', `mode 非法：${mode}`);
    }
    if (mode === 'bypass' && risk?.getMode?.() !== 'full') {
      throw new ToolError('MODE_DENIED', 'bypass 需要 risk.mode=full');
    }
    return mode;
  }

  function wsMeta() {
    return workspace
      ? { activeWorkspace: workspace.activeWorkspace, git: workspace.gitSummary(), treeSummary: workspace.treeSummary() }
      : {};
  }

  function pickDriver(agentSessionId) {
    if (pageChannel) return { driverId: 'mock', status: 'active', conversationKey: 'mock', chatEpoch: 1 };
    const d = hub.forAgentSession(agentSessionId) || hub.activeDriver();
    if (!d) throw new ToolError('NO_DRIVER', '没有已连接的元宝页面 Driver', '请打开元宝页面并确认面板已连接');
    if (d.status === 'degraded') throw new ToolError('DRIVER_DEGRADED', '页面关键选择器未命中，已拒绝启动');
    return d;
  }

  async function start({
    goal,
    mode: requestedMode,
    workspace: requestedWorkspace,
    agentSessionId,
    sessionId = 'anon',
    driverId,
    maxSteps,
  } = {}) {
    if (closed) throw new ToolError('INTERNAL', 'runtime 已关闭');
    const text = String(goal || '').trim();
    if (!text) throw new ToolError('BAD_ARGS', 'goal 不能为空');
    if (activeRuns.size >= (cfg.agent?.maxConcurrentRuns || 1)) {
      throw new ToolError('RUN_QUEUE_FULL', '已有运行中的任务，请先停止或等待完成');
    }
    if (driverId && !pageChannel) {
      const d = hub.get(driverId);
      if (!d) throw new ToolError('NO_DRIVER', `driver 不存在：${driverId}`);
    }
    const driver = pageChannel
      ? { driverId: 'mock', status: 'active', conversationKey: 'mock', chatEpoch: 1 }
      : driverId
        ? hub.get(driverId)
        : pickDriver(agentSessionId);

    emEmitDriverCheck(driver);

    let selectedWorkspace = workspace?.activeWorkspace || '';
    if (requestedWorkspace && workspace) {
      const r = workspace.select(requestedWorkspace);
      if (!r.ok) throw new ToolError(r.code || 'BAD_REQUEST', r.message || '切换工作区失败');
      selectedWorkspace = r.activeWorkspace;
    }

    const mode = resolveMode(requestedMode);
    const run = store.createRun({
      agentSessionId: agentSessionId || driver.agentSessionId || `as_${crypto.randomBytes(4).toString('hex')}`,
      sessionId,
      driverId: driver.driverId,
      conversationKey: driver.conversationKey || '',
      chatEpoch: driver.chatEpoch || 1,
      goal: text,
      mode,
      workspace: selectedWorkspace,
      workspaceEpoch: workspace?.workspaceEpoch || 1,
      maxSteps: Math.min(Math.max(Number(maxSteps) || cfg.agent?.maxSteps || 40, 1), 80),
    });
    run.flags = { forceRefresh: false };
    await store.update(run.runId, (s) => {
      s.flags = { forceRefresh: false };
      s.budget = { stepsLeft: s.maxSteps, msLeft: cfg.agent?.maxRunMs || 14400000 };
    });
    if (hub && driver.driverId !== 'mock') hub.setChatEpoch(driver.driverId, run.chatEpoch);
    event(run.runId, 'run_start', { goal: run.goal, mode: run.mode, workspace: run.workspace, conversationKey: run.conversationKey });
    if (hooks && mode !== 'plan') {
      const hr = await hooks.run('runStart', { runId: run.runId, workspace: run.workspace, cwd: run.workspace });
      event(run.runId, 'hook', { phase: 'runStart', ok: hr.ok, outputs: hr.outputs });
      if (!hr.ok) {
        await failRun(run, 'HOOK_DENIED', hr.message || 'runStart hook 失败');
        return run;
      }
    }
    activeRuns.add(run.runId);
    queueMicrotask(() => loop(run.runId));
    return run;
  }

  function emEmitDriverCheck(driver) {
    if (!driver || driver.driverId === 'mock') return;
    if (driver.status === 'replaced' || driver.status === 'detached') {
      throw new ToolError('NO_DRIVER', 'driver 已断开');
    }
  }

  async function sendPrompt(run, text, signal) {
    const stepNonce = rid('sn');
    run.currentStepNonce = stepNonce;
    const before = Number(run.ledger?.chatChars || 0);
    let out;
    if (pageChannel) {
      out = await pageChannel.send({
        runId: run.runId,
        step: run.step,
        chatEpoch: run.chatEpoch,
        stepNonce,
        text,
        signal,
      });
    } else {
      out = await hub.send(run.driverId, {
        text,
        runId: run.runId,
        step: run.step,
        chatEpoch: run.chatEpoch,
        stepNonce,
        timeoutMs: cfg.driver?.commandTimeoutMs || 360000,
        signal,
      });
    }
    if (!out || out.status === 'canceled') {
      throw Object.assign(new Error('用户已停止'), { code: 'ABORTED' });
    }
    if (out.status !== 'ok') {
      const code = out.error?.code || (out.status === 'timeout' ? 'REPLY_TIMEOUT' : 'SEND_FAILED');
      throw Object.assign(new Error(out.error?.message || '发送失败'), { code });
    }
    const reply = String(out.reply || '');
    if (out.conversationKey) await adoptConversationKey(run, out.conversationKey);
    run.ledger.chatChars = before + String(text).length + reply.length;
    run.ledger.totalChars = Number(run.ledger.totalChars || 0) + String(text).length + reply.length;
    return { text: reply, meta: out.meta || {}, stepNonce };
  }

  /** 首条消息后 URL 会补上 chatId；把它当作同一对话的扩展，而不是切换。 */
  async function adoptConversationKey(run, conversationKey) {
    if (!conversationKey || conversationKey === run.conversationKey) return false;
    if (!isConversationExpansion(run.conversationKey, conversationKey)) return false;
    const from = run.conversationKey;
    run.conversationKey = conversationKey;
    await store.update(run.runId, (s) => {
      s.conversationKey = conversationKey;
    });
    event(run.runId, 'conversation_key_updated', { from, to: conversationKey });
    return true;
  }

  async function waitApproval(run, confirmId, signal) {
    const started = now();
    for (;;) {
      if (run.status !== 'waiting_approval' && run.status !== 'running') {
        return { status: 'denied', error: { code: 'CONFIRM_REJECTED', message: '运行已停止' } };
      }
      if (signal?.aborted) return { status: 'denied', error: { code: 'CONFIRM_REJECTED', message: '用户已停止' } };
      if (now() - started > (cfg.risk?.approvalTtlSeconds || 120) * 1000) {
        return { status: 'denied', error: { code: 'CONFIRM_TIMEOUT', message: '等待确认超时' } };
      }
      const r = await approval.get(confirmId, 5000, { signal, sessionId: run.sessionId });
      if (r.state === 'done') return r.result;
      if (r.state === 'unknown') return { status: 'denied', error: { code: 'CONFIRM_ABANDONED', message: '确认项已失效' } };
      await sleep(100);
    }
  }

  async function waitExecution(run, execId, signal) {
    const started = now();
    for (;;) {
      if (signal?.aborted) return { status: 'denied', error: { code: 'CANCELED', message: '用户已停止' } };
      if (now() - started > (cfg.agent?.maxRunMs || 14400000)) {
        return { status: 'denied', error: { code: 'TIMEOUT', message: '等待命令执行超时' } };
      }
      const r = await shell.getExecution(execId, 5000, { signal });
      if (r.state === 'done') return r.result;
      if (r.state === 'unknown') return { status: 'denied', error: { code: 'CANCELED', message: '执行句柄已失效' } };
      await sleep(100);
    }
  }

  async function askUser(run, args, signal) {
    const q = normalizeQuestion(args);
    const questionId = rid('q');
    await store.update(run.runId, (s) => {
      s.status = 'waiting_user';
      s.pendingQuestion = {
        questionId,
        question: q.question,
        options: q.options,
        allowFreeText: q.allowFreeText,
        createdAt: new Date(now()).toISOString(),
      };
    });
    event(run.runId, 'question', { questionId, question: q.question, options: q.options });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(async () => {
        questions.delete(questionId);
        await store.update(run.runId, (s) => {
          s.pendingQuestion = null;
          if (s.status === 'waiting_user') s.status = 'running';
        });
        resolve({ ok: false, error: { code: 'USER_NO_ANSWER', message: '用户未在超时内回答' } });
      }, q.timeoutMs);
      const onAbort = () => {
        clearTimeout(timer);
        questions.delete(questionId);
        reject(Object.assign(new Error('用户已停止'), { code: 'ABORTED' }));
      };
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }
      questions.set(questionId, {
        runId: run.runId,
        resolve: (answer) => {
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve({ ok: true, data: { question: q.question, answer, timed_out: false } });
        },
        reject,
      });
    });
  }

  async function answer(runId, questionId, answer) {
    const q = questions.get(questionId);
    if (!q || q.runId !== runId) throw new ToolError('NOT_FOUND', '问题不存在或已过期');
    questions.delete(questionId);
    const run = store.get(runId);
    if (run) {
      await store.update(runId, (s) => {
        s.pendingQuestion = null;
        s.status = 'running';
      });
      event(runId, 'answer', { questionId, answer });
    }
    q.resolve(normalizeAnswer(answer));
    return { ok: true };
  }

  function normalizeAnswer(answer) {
    if (answer == null) return { choice: '', text: '' };
    if (typeof answer === 'string') return { choice: '', text: answer.slice(0, 4000) };
    return {
      choice: String(answer.choice || '').slice(0, 120),
      text: String(answer.text || '').slice(0, 4000),
    };
  }

  async function checkpointFor(run, step) {
    const id = `cp_${step}_${crypto.randomBytes(2).toString('hex')}`;
    const cp = {
      checkpointId: id,
      runId: run.runId,
      step,
      createdAt: new Date(now()).toISOString(),
      label: `step ${step} 变更`,
      actions: [],
    };
    store.saveCheckpoint(run.runId, cp);
    event(run.runId, 'checkpoint', { checkpointId: id, step });
    return {
      id,
      addAction(action) {
        cp.actions.push({ ...action, status: action.status || 'applied' });
        store.saveCheckpoint(run.runId, cp);
      },
      get actions() {
        return cp.actions;
      },
    };
  }

  function addActionsFromResult(run, cp, call, result) {
    if (!result || !result.ok || !cp) return;
    if (call.name === 'apply_patch') return; // apply_patch 已通过 ctx.checkpoint 自行登记
    const d = result.data || {};
    if (Array.isArray(d.files)) {
      for (const f of d.files) {
        cp.addAction({ kind: 'write', path: f.path, snapshotId: f.snapshot_id, preSha256: undefined });
      }
      return;
    }
    if (d.snapshot_id && (d.path || call.args?.path)) {
      cp.addAction({ kind: 'write', path: d.path || call.args.path, snapshotId: d.snapshot_id });
      return;
    }
    if (call.name === 'delete_file' && d.trashed_to) {
      cp.addAction({ kind: 'delete', path: path.resolve(run.workspace || '.', call.args.path), trashPath: d.trashed_to });
      return;
    }
    if (call.name === 'move_file' && d.from && d.to) {
      cp.addAction({
        kind: 'move',
        from: path.isAbsolute(d.from) ? d.from : path.resolve(run.workspace || '.', d.from),
        to: path.isAbsolute(d.to) ? d.to : path.resolve(run.workspace || '.', d.to),
      });
    }
  }

  function recordFiles(run, call, result) {
    if (!result || !result.ok || !context) return;
    const d = result.data || {};
    if (Array.isArray(d.files)) {
      for (const f of d.files) {
        context.addFile(run, { path: f.path, op: f.created ? 'create' : 'patch', sha256: f.sha256, bytes: f.bytes, step: run.step });
      }
    } else if (d.path && (d.sha256 || d.snapshot_id)) {
      context.addFile(run, {
        path: d.path,
        op: call.name === 'write_file' && d.created ? 'create' : 'edit',
        sha256: d.sha256,
        bytes: d.bytes,
        step: run.step,
      });
    }
  }

  function spoolResult(run, toolName, data) {
    const inlineLimit = cfg.context?.inlineResultChars || 2500;
    const payload = { tool: toolName, ok: true, data };
    const text = JSON.stringify(payload);
    if (text.length <= inlineLimit) return { ok: true, data };
    const sp = context.spool(run, text);
    return {
      ok: true,
      spooled: true,
      result_id: sp.id,
      bytes: sp.bytes,
      preview: sp.preview,
      hint: 'read_result({result_id,offset,limit})',
    };
  }

  async function handleCall(run, call, signal, cpRef) {
    const tool = tools.get(call.name);
    if (!tool) {
      return { tool: call.name, ok: false, error: { code: 'UNKNOWN_TOOL', message: `未知工具：${call.name}` } };
    }
    try {
      validateArgs(tool, call.args || {});
    } catch (err) {
      return toErrorResult(call.name, err);
    }

    if (call.name === 'update_plan') {
      let plan;
      try {
        plan = normalizePlan(call.args);
      } catch (err) {
        // 计划参数错误作为工具结果回给模型重试，不能终止整个 run。
        event(run.runId, 'tool_result', {
          step: run.step,
          name: call.name,
          ok: false,
          code: err.code || 'BAD_ARGS',
          summary: '计划参数无效',
        });
        return toErrorResult(call.name, err);
      }
      await store.update(run.runId, (s) => {
        s.plan = plan;
        s.flags = { ...(s.flags || {}), forceRefresh: false };
      });
      event(run.runId, 'plan', { plan });
      return { tool: call.name, ok: true, data: { plan, progress: planProgress(plan), warnings: [] } };
    }

    if (call.name === 'ask_user') {
      return askUser(run, call.args, signal);
    }

    if (cfg.agent?.requirePlanBeforeWrite !== false && !run.plan && isMutating(tool)) {
      return {
        tool: call.name,
        ok: false,
        error: {
          code: 'PLAN_REQUIRED',
          message: '修改/执行前必须先制定计划',
          hint: '先调用 update_plan 列出步骤，再重试本操作',
        },
      };
    }

    if (hooks && run.mode !== 'plan') {
      const pre = await hooks.run('preTool', {
        runId: run.runId,
        tool: call.name,
        args: call.args,
        cwd: run.workspace,
      });
      event(run.runId, 'hook', { phase: 'preTool', tool: call.name, ok: pre.ok, outputs: pre.outputs });
      if (!pre.ok) {
        event(run.runId, 'tool_result', {
          step: run.step,
          name: call.name,
          ok: false,
          code: 'HOOK_DENIED',
          summary: 'preTool hook 阻断',
        });
        return {
          tool: call.name,
          ok: false,
          error: { code: 'HOOK_DENIED', message: pre.message || 'preTool hook 失败', output: pre.output },
        };
      }
    }

    const callId = `c${run.step}_${run.stats?.toolCalls || 0}`;
    await store.update(run.runId, (s) => {
      s.inflight = {
        callId,
        name: call.name,
        argsHash: hashText(JSON.stringify(call.args || {})),
        phase: 'started',
        startedAt: new Date(now()).toISOString(),
        step: run.step,
        checkpointId: cpRef?.id || '',
      };
    });
    event(run.runId, 'inflight_started', { callId, name: call.name, step: run.step });

    const cp = cpRef || (isMutating(tool) ? await checkpointFor(run, run.step) : null);
    let res;
    try {
      res = await executor.exec({
        id: callId,
        name: call.name,
        args: call.args || {},
        run_id: run.runId,
        step: run.step,
        sessionId: run.sessionId,
        reqWorkspace: run.workspace,
        reqWorkspaceEpoch: run.workspaceEpoch,
        mode: run.mode,
        callCtx: {
          store,
          runId: run.runId,
          step: run.step,
          callId,
          mode: run.mode,
          spool: {
            read: (resultId, offset, limit) => store.readSpool(run.runId, resultId, offset, limit),
          },
          checkpoint: cp,
          workspace: workspace,
        },
      });
    } catch (err) {
      res = { status: 'denied', error: { code: err.code || 'INTERNAL', message: err.message, hint: err.hint } };
    }

    if (res && (res.status === 'pending_confirmation' || res.status === 'queued')) {
      await store.update(run.runId, (s) => {
        s.status = 'waiting_approval';
        s.pendingApproval = { confirmId: res.confirm_id, summary: res.summary, riskLevel: res.riskLevel };
      });
      event(run.runId, 'approval', { confirmId: res.confirm_id, level: res.riskLevel, summary: res.summary });
      res = await waitApproval(run, res.confirm_id, signal);
      await store.update(run.runId, (s) => {
        s.pendingApproval = null;
        if (s.status === 'waiting_approval') s.status = 'running';
      });
    } else if (res && res.status === 'running' && res.exec_id) {
      res = await waitExecution(run, res.exec_id, signal);
    }

    let result;
    if (res && res.status === 'ok') {
      result = { tool: call.name, ok: true, data: res.data };
    } else {
      result = toErrorResult(call.name, res?.error || { code: 'INTERNAL', message: '执行失败' });
    }

    if (hooks && run.mode !== 'plan') {
      const post = await hooks.run('postTool', {
        runId: run.runId,
        tool: call.name,
        args: call.args,
        cwd: run.workspace,
      });
      event(run.runId, 'hook', { phase: 'postTool', tool: call.name, ok: post.ok, outputs: post.outputs });
      if (!post.ok) result.hook_warning = post.message || 'postTool hook 失败';
      const text = (post.outputs || []).map((o) => o.text).filter(Boolean).join('\n');
      if (text && result.ok) result.data = { ...(result.data || {}), hook_output: text.slice(0, 2000) };
    }

    if (result.ok) {
      recordFiles(run, call, result);
      addActionsFromResult(run, cp, call, result);
      if (cfg.privacy?.redactSecrets !== false && result.data !== undefined) {
        result.data = redactDeep(result.data);
      }
      const payload = spoolResult(run, call.name, result.data);
      result = { tool: call.name, ...payload };
    }

    await store.update(run.runId, (s) => {
      s.stats.toolCalls = Number(s.stats.toolCalls || 0) + 1;
      if (!result.ok) s.stats.failures = Number(s.stats.failures || 0) + 1;
      s.lastCompleted = {
        callId,
        name: call.name,
        argsHash: hashText(JSON.stringify(call.args || {})),
        resultDigest: hashText(JSON.stringify(result)),
        delivered: false,
      };
      s.inflight = null;
    });
    event(run.runId, 'inflight_done', { callId, name: call.name });
    event(run.runId, 'tool_result', {
      callId,
      step: run.step,
      name: call.name,
      ok: result.ok,
      code: result.error?.code,
      summary: summarize(call.name, result.data),
      spooled: Boolean(result.spooled),
    });
    return result;
  }

  async function loop(runId) {
    const run = store.get(runId);
    if (!run) return;
    const ac = new AbortController();
    controllers.set(runId, ac);
    let protocolErrors = 0;
    let lastKey = '';
    let sameCount = 0;
    let lastResultKey = '';
    let emptyRetries = 0;
    let pendingReply = null;
    try {
      for (;;) {
        const cur = store.get(runId);
        if (!cur) break;
        if (cur.status !== 'running') break;
        if (ac.signal.aborted) break;
        if (cur.step >= cur.maxSteps) return await failRun(cur, 'MAX_STEPS', '达到最大步数');
        if (now() - cur.startedAt > (cfg.agent?.maxRunMs || 14400000)) return await failRun(cur, 'RUN_TIMEOUT', '运行超时');

        let mode = 'delta';
        let built = { chars: 0, text: '' };
        let reply;
        if (pendingReply) {
          reply = pendingReply;
          pendingReply = null;
          mode = 'delta';
          built = { chars: reply.promptChars || 0, text: '' };
        } else {
          mode = context.chooseMode(cur);
          if (mode === 'handover') {
            const ok = await doHandover(cur, ac.signal);
            mode = ok ? 'handover' : 'refresh';
          }
          built = context.build(cur, mode, { tools: [...tools.values()], wsMeta: wsMeta() });
          event(runId, 'step_start', { step: cur.step, promptMode: mode, chars: built.chars });
          event(runId, 'prompt_sent', { step: cur.step, chars: built.chars, mode });
          try {
            reply = await sendPrompt(cur, built.text, ac.signal);
          } catch (err) {
            if (ac.signal.aborted || err.code === 'ABORTED') return;
            if (['REPLY_TIMEOUT', 'REPLY_TRUNCATED', 'CONVERSATION_CHANGED', 'DRIVER_LOST', 'DRIVER_LOST_DURING_SEND'].includes(err.code)) {
              return await pauseRun(cur, err.code, err.message);
            }
            return await failRun(cur, err.code || 'SEND_FAILED', err.message);
          }
        }
        if (ac.signal.aborted) return;

        const clean = sanitizeModelReply(reply.text, cur.nonce);
        event(runId, 'reply', { step: cur.step, chars: clean.length, meta: reply.meta });
        const { calls, errors } = parseToolCalls(clean, { allowedNames: [...tools.keys()], nonce: cur.nonce });

        if (!calls.length) {
          if (errors.length) {
            protocolErrors++;
            event(runId, 'error', { code: 'BAD_PROTOCOL', step: cur.step, message: errors[0]?.message });
            if (protocolErrors >= 3) return await failRun(cur, 'BAD_PROTOCOL', '协议连续错误');
            const nudge = `${formatEnvelopeFor(cur, 'refresh')}\n你上一条没有可执行的工具块。请只输出一个合法工具块：[[TOOL]] {"name":"工具名","args":{...}} [[/TOOL]]；如果任务已完成，请直接输出最终总结。`;
            const r = await sendPrompt(cur, nudge, ac.signal);
            pendingReply = { text: r.text, meta: r.meta, promptChars: nudge.length };
            continue;
          }
          if (!clean.trim()) {
            emptyRetries++;
            if (emptyRetries <= 1) {
              const nudge = `${formatEnvelopeFor(cur, 'refresh')}\n请给出下一步工具或最终总结。`;
              const r = await sendPrompt(cur, nudge, ac.signal);
              pendingReply = { text: r.text, meta: r.meta, promptChars: nudge.length };
              continue;
            }
            return await failRun(cur, 'EMPTY_REPLY', '模型连续空回复');
          }
          if (cur.step === 0 && looksLikeRefusal(clean)) {
            protocolErrors++;
            if (protocolErrors <= 2) {
              const nudge = `${formatEnvelopeFor(cur, 'refresh')}\n不要解释运行环境；立即调用 list_files 或 grep_search 查看真实文件。`;
              const r = await sendPrompt(cur, nudge, ac.signal);
              pendingReply = { text: r.text, meta: r.meta, promptChars: nudge.length };
              continue;
            }
          }
          return await finishRun(cur, clean);
        }
        protocolErrors = 0;

        if (calls.length > (cfg.agent?.maxCallsPerTurn || 3)) {
          const result = {
            tool: 'protocol',
            ok: false,
            error: { code: 'TOO_MANY_CALLS', message: '一轮最多 3 个工具块，本轮未执行任何调用', hint: '请只保留最重要的 1 个调用' },
          };
          const body = formatToolResults([result], { nonce: cur.nonce });
          await store.update(runId, (s) => {
            s.step += 1;
          });
          const delta = context.buildDelta(cur, body);
          const r = await sendPromptPlain(cur, delta.text, ac.signal);
          pendingReply = { text: r.text, meta: r.meta, promptChars: delta.chars };
          continue;
        }

        const turn = { step: cur.step, promptMode: mode, promptChars: built.chars, replyChars: clean.length, calls: [], results: [] };
        for (const call of calls) {
          if (ac.signal.aborted) return;
          const key = `${call.name}|${JSON.stringify(call.args || {})}`;
          if (key === lastKey) sameCount++;
          else {
            sameCount = 1;
            lastKey = key;
          }
          if (sameCount > (cfg.agent?.maxConsecutiveSame || 3)) {
            const r = { tool: call.name, ok: false, error: { code: 'LOOP_DETECTED', message: '检测到重复调用，已中止' } };
            await sendPrompt(cur, formatToolResults([r], { nonce: cur.nonce, envelope: formatEnvelopeFor(cur, 'result') }), ac.signal);
            return await failRun(cur, 'LOOP_DETECTED', '重复调用同一工具与参数');
          }
          event(runId, 'tool_call', { step: cur.step, name: call.name, args: call.args });
          const result = await handleCall(cur, call, ac.signal, null);
          if (ac.signal.aborted) return;
          const resultKey = hashText(JSON.stringify(result));
          if (resultKey === lastResultKey) sameCount++;
          else sameCount = 1;
          lastResultKey = resultKey;

          const shaped = result.ok
            ? {
                tool: call.name,
                ok: true,
                summary: summarize(call.name, result.data),
                data: result.data,
                spooled: result.spooled,
                result_id: result.result_id,
              }
            : { tool: call.name, ok: false, error: result.error };
          if (shaped.spooled) shaped.data = { spooled: true, result_id: shaped.result_id, bytes: result.bytes, preview: result.preview, hint: result.hint };
          turn.calls.push({ name: call.name, args: call.args });
          turn.results.push({
            tool: call.name,
            ok: shaped.ok,
            code: shaped.error?.code,
            summary: shaped.summary,
            spooled: shaped.spooled,
            result_id: shaped.result_id,
            data: shaped.data,
            chars: JSON.stringify(shaped).length,
            error: shaped.error,
          });
          cur.lastResult = shaped;
        }

        const resultBody = formatToolResults(
          turn.results.map((r) => ({
            tool: r.tool,
            ok: r.ok,
            error: r.error,
            data: r.ok ? r.data : undefined,
            summary: r.summary,
          })),
          { nonce: cur.nonce },
        );
        turn.resultText = resultBody;
        context.recordTurn(cur, turn);
        await store.update(runId, (s) => {
          s.step += 1;
          s.ledger = cur.ledger;
          s.inflight = null;
          s.lastCompleted = s.lastCompleted ? { ...s.lastCompleted, delivered: true } : s.lastCompleted;
        });
        const nextMode = context.chooseMode(cur);
        let msg;
        if (nextMode === 'handover') {
          const ok = await doHandover(cur, ac.signal);
          msg = context.build(cur, ok ? 'handover' : 'refresh', { tools: [...tools.values()], wsMeta: wsMeta(), recent: resultBody });
        } else if (nextMode === 'refresh') {
          msg = context.build(cur, 'refresh', { tools: [...tools.values()], wsMeta: wsMeta(), recent: resultBody });
        } else {
          msg = context.buildDelta(cur, resultBody);
        }
        event(runId, 'prompt_sent', { step: cur.step, chars: msg.chars, mode: msg.mode || nextMode });
        try {
          const r = await sendPromptPlain(cur, msg.text, ac.signal);
          pendingReply = { text: r.text, meta: r.meta, promptChars: msg.chars };
        } catch (err) {
          if (ac.signal.aborted || err.code === 'ABORTED') return;
          if (['REPLY_TIMEOUT', 'REPLY_TRUNCATED', 'CONVERSATION_CHANGED', 'DRIVER_LOST', 'DRIVER_LOST_DURING_SEND'].includes(err.code)) {
            return await pauseRun(cur, err.code, err.message);
          }
          return await failRun(cur, err.code || 'SEND_FAILED', err.message);
        }
        event(runId, 'result_delivered', { step: cur.step });
      }
    } catch (err) {
      if (ac.signal.aborted) return;
      await failRun(store.get(runId), err.code || 'INTERNAL', err.message);
    } finally {
      controllers.delete(runId);
      activeRuns.delete(runId);
    }
  }

  async function sendPromptPlain(run, text, signal) {
    // 工具结果消息也走 Driver，并等待模型对结果的回复。
    const before = Number(run.ledger?.chatChars || 0);
    let out;
    if (pageChannel) {
      out = await pageChannel.send({
        runId: run.runId,
        step: run.step,
        chatEpoch: run.chatEpoch,
        stepNonce: rid('sn'),
        text,
        signal,
      });
    } else {
      out = await hub.send(run.driverId, {
        text,
        runId: run.runId,
        step: run.step,
        chatEpoch: run.chatEpoch,
        stepNonce: rid('sn'),
        timeoutMs: cfg.driver?.commandTimeoutMs || 360000,
        signal,
      });
    }
    if (!out || out.status === 'canceled') {
      throw Object.assign(new Error('用户已停止'), { code: 'ABORTED' });
    }
    if (out.status !== 'ok') {
      const code = out.error?.code || (out.status === 'timeout' ? 'REPLY_TIMEOUT' : 'SEND_FAILED');
      throw Object.assign(new Error(out.error?.message || '发送失败'), { code });
    }
    const reply = String(out.reply || '');
    if (out.conversationKey) await adoptConversationKey(run, out.conversationKey);
    run.ledger.chatChars = before + String(text).length + reply.length;
    run.ledger.totalChars = Number(run.ledger.totalChars || 0) + String(text).length + reply.length;
    return { text: reply, meta: out.meta || {} };
  }

  function formatEnvelopeFor(run, kind) {
    return `[[YBA:${run.runId}:${run.step}:${kind}]]`;
  }

  async function finishRun(run, answer) {
    if (!run) return;
    await store.update(run.runId, (s) => {
      s.status = 'done';
      s.endedAt = now();
      s.finalAnswer = String(answer || '').slice(0, 20000);
    });
    event(run.runId, 'run_end', { status: 'done', steps: run.step, ms: now() - run.startedAt });
    await runEndHook(run, 'done');
    return run;
  }

  async function runEndHook(run, status) {
    if (!hooks || run.mode === 'plan') return;
    try {
      const r = await hooks.run('runEnd', { runId: run.runId, workspace: run.workspace, status, cwd: run.workspace });
      event(run.runId, 'hook', { phase: 'runEnd', ok: r.ok, outputs: r.outputs });
    } catch {}
  }

  async function failRun(run, code, message) {
    if (!run) return;
    await store.update(run.runId, (s) => {
      s.status = 'failed';
      s.endedAt = now();
      s.lastError = { code, message };
      s.pendingQuestion = null;
      s.pendingApproval = null;
      s.inflight = null;
    });
    event(run.runId, 'error', { code, message, step: run.step });
    event(run.runId, 'run_end', { status: 'failed', steps: run.step, ms: now() - run.startedAt });
    await runEndHook(run, 'failed');
    return run;
  }

  async function pauseRun(run, code, message) {
    if (!run) return;
    await store.update(run.runId, (s) => {
      s.status = 'paused';
      s.lastError = { code, message };
      s.pendingQuestion = null;
      s.pendingApproval = null;
    });
    event(run.runId, 'error', { code, message, step: run.step });
    event(run.runId, 'run_end', { status: 'paused', steps: run.step, ms: now() - run.startedAt });
    return run;
  }

  async function doHandover(run, signal) {
    try {
      let out;
      if (pageChannel) out = await pageChannel.newChat({ runId: run.runId, signal });
      else out = await hub.request(run.driverId, 'new_chat', { runId: run.runId, reason: 'context_handover' }, { timeoutMs: 15000, signal });
      if (out && out.status === 'error') throw new Error(out.error?.message || 'new_chat failed');
      const meta = out?.meta || {};
      await store.update(run.runId, (s) => {
        s.chatEpoch = Number(meta.chatEpoch) || Number(s.chatEpoch) + 1;
        s.conversationKey = meta.conversationKey || s.conversationKey;
        s.ledger.chatChars = 0;
        s.stats.handovers = Number(s.stats.handovers || 0) + 1;
        s.flags = { ...(s.flags || {}), handoverDisabled: false };
      });
      event(run.runId, 'handover', { ok: true, chatEpoch: run.chatEpoch });
      return true;
    } catch (err) {
      await store.update(run.runId, (s) => {
        s.flags = { ...(s.flags || {}), handoverDisabled: true, forceRefresh: false };
      });
      event(run.runId, 'handover', { ok: false, reason: err.message });
      return false;
    }
  }

  async function stop(runId) {
    const run = store.get(runId);
    if (!run) throw new ToolError('NOT_FOUND', 'run 不存在');
    if (['done', 'failed', 'aborted', 'rewound'].includes(run.status)) return run;
    await store.update(runId, (s) => {
      s.status = 'aborting';
      s.abortedAtStep = s.step;
    });
    const ac = controllers.get(runId);
    if (ac) ac.abort();
    try {
      approval.cancelAll('用户停止');
    } catch {}
    try {
      shell.cancelForegroundAll();
    } catch {}
    if (!pageChannel && run.driverId) {
      try {
        hub.pushControl(run.driverId, { event: 'stop', runId, reason: 'user_stop' });
      } catch {}
    }
    await sleep(cfg.agent?.stopSettleMs || 2000);
    await store.update(runId, (s) => {
      if (!['done', 'failed', 'aborted', 'rewound'].includes(s.status)) {
        s.status = 'aborted';
        s.endedAt = now();
      }
      s.pendingQuestion = null;
      s.pendingApproval = null;
      s.inflight = null;
    });
    event(runId, 'run_end', { status: 'aborted', steps: run.step, ms: now() - run.startedAt });
    await runEndHook(store.get(runId), 'aborted');
    activeRuns.delete(runId);
    return store.get(runId);
  }

  async function resume(runId) {
    const run = store.get(runId);
    if (!run) throw new ToolError('NOT_FOUND', 'run 不存在');
    if (!['paused', 'failed', 'interrupted'].includes(run.status)) {
      throw new ToolError('BAD_REQUEST', `当前状态不可 resume：${run.status}`);
    }
    if (activeRuns.size >= (cfg.agent?.maxConcurrentRuns || 1) && !activeRuns.has(runId)) {
      throw new ToolError('RUN_QUEUE_FULL', '已有运行中的任务');
    }
    await store.update(runId, (s) => {
      s.status = 'running';
      s.lastError = null;
      s.flags = { ...(s.flags || {}), forceRefresh: true };
      s.inflight = null;
    });
    event(runId, 'run_resume', { step: run.step });
    activeRuns.add(runId);
    queueMicrotask(() => loop(runId));
    return store.get(runId);
  }

  async function steer(runId, text) {
    const run = store.get(runId);
    if (!run) throw new ToolError('NOT_FOUND', 'run 不存在');
    if (!['running', 'waiting_approval', 'waiting_user', 'waiting_driver'].includes(run.status)) {
      throw new ToolError('BAD_REQUEST', `当前状态不可 steer：${run.status}`);
    }
    await store.update(runId, (s) => {
      s.steerQueue = [...(s.steerQueue || []), String(text || '').slice(0, 2000)];
    });
    return { ok: true };
  }

  async function handover(runId) {
    const run = store.get(runId);
    if (!run) throw new ToolError('NOT_FOUND', 'run 不存在');
    if (run.status !== 'running') throw new ToolError('BAD_REQUEST', '只有运行中的 run 可以交接');
    const ok = await doHandover(run, null);
    return { ok };
  }

  async function approvePlan(runId, planHash) {
    const run = store.get(runId);
    if (!run) throw new ToolError('NOT_FOUND', 'run 不存在');
    if (run.mode !== 'plan') throw new ToolError('MODE_IMMUTABLE', '只有 plan 模式可以批准计划');
    if (!run.plan) throw new ToolError('BAD_REQUEST', '当前没有计划');
    const actual = hashText(JSON.stringify(run.plan));
    if (planHash && String(planHash) !== actual) throw new ToolError('STATE_CHANGED', '计划已变化，请重新查看');
    await store.update(runId, (s) => {
      s.mode = 'acceptEdits';
      s.flags = { ...(s.flags || {}), forceRefresh: true };
    });
    event(runId, 'plan_approved', { planHash: actual, mode: 'acceptEdits' });
    if (['paused', 'failed', 'interrupted'].includes(run.status)) {
      await resume(runId);
    } else if (['done', 'rewound'].includes(run.status)) {
      await store.update(runId, (s) => {
        s.status = 'running';
        s.endedAt = null;
        s.lastError = null;
        s.step = Math.max(Number(s.step) || 0, 1);
        s.flags = { ...(s.flags || {}), forceRefresh: true };
      });
      event(runId, 'run_resume', { reason: 'plan_approved', step: run.step });
      activeRuns.add(runId);
      queueMicrotask(() => loop(runId));
    }
    return { ok: true, mode: 'acceptEdits', planHash: actual, status: store.get(runId)?.status };
  }

  async function notifyConversationChanged(runId, conversationKey) {
    const run = store.get(runId);
    if (!run) return { ok: false };
    if (conversationKey && run.conversationKey && conversationKey !== run.conversationKey) {
      if (isConversationExpansion(run.conversationKey, conversationKey)) {
        await adoptConversationKey(run, conversationKey);
        return { ok: true, expanded: true };
      }
      await store.update(runId, (s) => {
        if (s.status === 'running' || s.status === 'waiting_approval' || s.status === 'waiting_user') {
          s.status = 'paused';
          s.lastError = { code: 'CONVERSATION_CHANGED', message: '元宝对话已切换，请在新对话中 resume' };
        }
      });
      event(runId, 'error', { code: 'CONVERSATION_CHANGED', message: '对话已切换' });
      return { ok: false, code: 'CONVERSATION_CHANGED' };
    }
    return { ok: true };
  }

  async function rewind(runId, checkpointId, { force = false } = {}) {
    const run = store.get(runId);
    if (!run) throw new ToolError('NOT_FOUND', 'run 不存在');
    if (run.status === 'running' || run.status === 'aborting') throw new ToolError('BAD_REQUEST', '请先停止 run 再回退');
    const cps = store.listCheckpoints(runId);
    const idx = cps.findIndex((c) => c.checkpointId === checkpointId);
    if (idx < 0) throw new ToolError('NOT_FOUND', '检查点不存在');
    const targets = cps.slice(idx).reverse();
    const done = [];
    try {
      for (const cp of targets) {
        for (const a of [...(cp.actions || [])].reverse()) {
          if (a.kind === 'write' && a.snapshotId) {
            snapshots.rollback(a.snapshotId, { force });
            done.push(a);
          } else if (a.kind === 'delete' && a.trashPath && a.path) {
            if (fs.existsSync(a.trashPath) && !fs.existsSync(a.path)) {
              fs.mkdirSync(path.dirname(a.path), { recursive: true });
              fs.renameSync(a.trashPath, a.path);
              done.push(a);
            }
          } else if (a.kind === 'move' && a.from && a.to) {
            if (fs.existsSync(a.to) && !fs.existsSync(a.from)) {
              fs.mkdirSync(path.dirname(a.from), { recursive: true });
              fs.renameSync(a.to, a.from);
              done.push(a);
            }
          }
        }
      }
    } catch (err) {
      const e = new Error(`${err.message}；已回退 ${done.length} 个动作`);
      e.code = 'REWIND_FAILED';
      e.done = done;
      throw e;
    }
    await store.update(runId, (s) => {
      s.status = 'rewound';
      s.endedAt = now();
      s.files = [];
    });
    event(runId, 'rewind', { checkpointId, actions: done.length });
    return { ok: true, checkpointId, restored: done.length };
  }

  async function getState(runId) {
    const run = store.get(runId);
    if (!run) return null;
    return { ...run, inflight: run.inflight || null };
  }

  function getRun(runId) {
    return store.get(runId);
  }

  function runs(limit = 20) {
    return store.list({ limit });
  }

  function events(runId, opts) {
    return store.events(runId, opts);
  }

  async function close() {
    closed = true;
    for (const ac of controllers.values()) ac.abort();
    controllers.clear();
    activeRuns.clear();
    for (const q of questions.values()) {
      try {
        q.reject(Object.assign(new Error('runtime 已关闭'), { code: 'ABORTED' }));
      } catch {}
    }
    questions.clear();
  }

  return {
    start,
    stop,
    resume,
    steer,
    answer,
    handover,
    approvePlan,
    notifyConversationChanged,
    rewind,
    getState,
    getRun,
    runs,
    events,
    close,
    activeCount,
    _loop: loop,
  };
}
