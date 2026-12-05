// ReAct 循环控制器 v3：纯逻辑，依赖全部注入，Node 可直接测。严禁引用浏览器全局。
import { CONTROLLER_DEFAULTS, PROTOCOL_VERSION } from './constants.js';
import { parseToolCalls, formatToolResults } from './protocol.js';
import { fitResults } from './result-format.js';
import { PROTOCOL_REMINDER, PROTOCOL_REMINDER_STRONG, buildForcedCall } from './prompt.js';
import { looksLikeLocalTask, looksLikeQuestion, looksLikeRefusal, looksLikeAccessDenial, looksLikeProtocolRejection } from './intent.js';

const BAD_PROTOCOL_NUDGE =
  '你上一条的工具块格式不合法。请严格使用半角双括号：[[TOOL]] {"name":"工具名","args":{...}} [[/TOOL]]（不要用全角【【】】或单括号 [TOOL]）。';

/** 本地桥接整体不可用（服务没起 / token 失效）：立即停止，不必耗 5 次重试。 */
export function isFatalBridgeError(error) {
  if (!error) return false;
  const s = `${error.code || ''} ${error.message || ''}`;
  return /ECONNREFUSED|无法连接本地服务|UNAUTHORIZED|token 无效|HTTP 401|拒绝的 Origin/i.test(s);
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}超时（${ms}ms）`)), ms);
    Promise.resolve(promise).then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function toResult(call, res) {
  if (!res || typeof res !== 'object') {
    return { tool: call.name, ok: false, error: { code: 'INTERNAL', message: '执行器没有返回结果' } };
  }
  if (res.status === 'ok') return { tool: call.name, ok: true, data: res.data };
  const error = res.error || { code: 'INTERNAL', message: '未知失败' };
  if (!error.hint) {
    error.hint = '把该错误原样告诉用户，不要改用你自己的工具，也不要猜测运行环境';
  }
  return { tool: call.name, ok: false, error };
}

export function createController({
  exec,
  poll,
  pollExec,
  send,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
  limits = {},
  onEvent = () => {},
  taskText = '',
  activeWorkspace = '',
  toolNudgeText = '',
  toolNames = [],
  parseReply = null,
  formatFeedback = null,
  badProtocolNudge = '',
  forcedCallText = '',
  refusalNudgeText = '',
  rejectionNudgeText = '',
  maxConsecutiveErrors = 5,
}) {
  const cfg = { ...CONTROLLER_DEFAULTS, ...limits };
  let aborted = false;
  const parse = typeof parseReply === 'function'
    ? parseReply
    : (text) => parseToolCalls(text, { allowedNames: toolNames });

  function abort() {
    aborted = true;
  }

  async function awaitApproval(confirmId) {
    let started = now();
    let sawRunning = false;
    for (;;) {
      if (aborted) return { status: 'denied', error: { code: 'CONFIRM_REJECTED', message: '用户已停止' } };
      const left = cfg.approvalWaitMs - (now() - started);
      if (left <= 0) {
        return { status: 'denied', error: { code: 'CONFIRM_TIMEOUT', message: '等待确认超时' } };
      }
      const r = await poll(confirmId);
      if (r && r.state === 'done') return r.result;
      if (!r || r.state === 'unknown') {
        return { status: 'denied', error: { code: 'CONFIRM_ABANDONED', message: '确认项已失效（服务端可能重启）' } };
      }
      if (r.state === 'running' && !sawRunning) {
        sawRunning = true;
        started = now();
      }
      onEvent({ type: 'awaiting_approval', confirmId, state: r.state });
      await sleep(250);
    }
  }

  async function awaitExecution(execId) {
    const started = now();
    if (typeof pollExec !== 'function') {
      return { status: 'error', error: { code: 'INTERNAL', message: '未提供异步命令轮询通道' } };
    }
    for (;;) {
      if (aborted) return { status: 'denied', error: { code: 'CANCELED', message: '用户已停止' } };
      if (now() - started > cfg.stepTimeoutMs) {
        return { status: 'denied', error: { code: 'TIMEOUT', message: '等待命令执行超时' } };
      }
      const r = await pollExec(execId);
      if (r && r.state === 'done') return r.result;
      if (!r || r.state === 'unknown') {
        return { status: 'denied', error: { code: 'CANCELED', message: '执行句柄已失效' } };
      }
      onEvent({ type: 'awaiting_execution', execId, progress: r.progress });
      await sleep(200);
    }
  }

  async function run(initialText) {
    const started = now();
    let text = initialText;
    let steps = 0;
    let lastKey = '';
    let sameCount = 0;
    let badProtocolCount = 0;
    let nudgedForTool = false;
    let nudgedForRefusal = false;
    let rejectionTried = false;
    let nudgeStage = 0;
    let consecutiveErrors = 0;

    for (;;) {
      if (aborted) return { status: 'aborted', steps };
      if (now() - started > cfg.runTimeoutMs) return { status: 'run_timeout', steps };
      if (steps >= cfg.maxStepsPerRun) return { status: 'max_steps', steps };

      onEvent({ type: 'sending', step: steps, text });
      let reply;
      try {
        reply = await withTimeout(send(text), cfg.stepTimeoutMs, '等待模型回复');
      } catch (err) {
        return { status: 'no_reply', steps, error: err.message };
      }
      if (aborted) return { status: 'aborted', steps };
      onEvent({ type: 'reply', step: steps, text: reply });

      const { calls, errors } = parse(reply);
      if (calls.length === 0) {
        if (errors.length > 0) {
          badProtocolCount++;
          onEvent({ type: 'bad_protocol', step: steps, errors, text: reply });
          if (badProtocolCount === 1) {
            text = badProtocolNudge || BAD_PROTOCOL_NUDGE;
            continue;
          }
          return { status: 'bad_protocol', steps, answer: reply, protocolErrors: errors };
        }
        // 模型明确否认协议（"伪标记/不是真实工具"）：再催只会更僵，提示一次后停止。
        if (looksLikeProtocolRejection(reply)) {
          if (!rejectionTried) {
            rejectionTried = true;
            onEvent({ type: 'protocol_rejected', step: steps });
            text = rejectionNudgeText || refusalNudgeText || toolNudgeText || buildForcedCall(taskText, activeWorkspace);
            continue;
          }
          return { status: 'model_refused', steps, answer: reply };
        }
        const refusal = looksLikeRefusal(reply);
        const actionable = looksLikeLocalTask(taskText) || refusal;
        if (actionable && !looksLikeQuestion(reply)) {
          if (steps === 0 && !nudgedForTool) {
            nudgedForTool = true;
            nudgeStage = 1;
            onEvent({ type: 'nudge_tool', stage: 1 });
            text =
              toolNudgeText ||
              '【本地开发与终端 Agent 协议 · 催办】你还没有调用任何工具。请立刻按协议调用工具，' +
                '例如先 list_files 或 grep_search；不要凭记忆回答，也不要问我"要不要执行"。';
            continue;
          }
          if (steps === 0 && nudgeStage === 1 && refusal) {
            nudgeStage = 2;
            onEvent({ type: 'nudge_tool', stage: 2 });
            text = forcedCallText || buildForcedCall(taskText, activeWorkspace);
            continue;
          }
          // 已经动过手还说"调不到本机"：整个 run 只纠正一次，避免把完成后的总结反复打断。
          if (!nudgedForRefusal && looksLikeAccessDenial(reply)) {
            nudgedForRefusal = true;
            onEvent({ type: 'nudge_refusal', step: steps });
            text = refusalNudgeText || forcedCallText || buildForcedCall(taskText, activeWorkspace);
            continue;
          }
        }
        return { status: 'ok', steps, answer: reply };
      }
      badProtocolCount = 0;

      const results = [];
      for (const call of calls) {
        if (aborted) return { status: 'aborted', steps };
        const key = `${call.name}|${JSON.stringify(call.args)}`;
        if (key === lastKey) sameCount++;
        else {
          sameCount = 1;
          lastKey = key;
        }
        if (sameCount > cfg.maxConsecutiveSame) {
          return { status: 'loop_detected', steps, call };
        }
        onEvent({ type: 'tool', step: steps, name: call.name, args: call.args });
        let res;
        try {
          res = await withTimeout(exec(call), cfg.stepTimeoutMs, `执行 ${call.name}`);
        } catch (err) {
          res = { status: 'error', error: { code: err.code || 'INTERNAL', message: err.message } };
        }
        if (res && res.status === 'running' && res.exec_id) {
          onEvent({ type: 'awaiting_execution', step: steps, execId: res.exec_id });
          res = await awaitExecution(res.exec_id);
        } else if (res && (res.status === 'pending_confirmation' || res.status === 'queued')) {
          onEvent({
            type: 'awaiting_approval',
            step: steps,
            confirmId: res.confirm_id,
            summary: res.summary,
            riskLevel: res.riskLevel,
            diff: res.diff,
          });
          res = await awaitApproval(res.confirm_id);
        }
        const result = toResult(call, res);
        if (result.ok) consecutiveErrors = 0;
        else consecutiveErrors++;
        let summary = '';
        if (result.ok && result.data) {
          if (Array.isArray(result.data.files)) summary = `${result.data.files.length} 项`;
          else if (Array.isArray(result.data.matches)) summary = `${result.data.matches.length} 处匹配`;
          else if (typeof result.data.hunks === 'number') summary = `${result.data.hunks} 处修改`;
          else if (typeof result.data.exitCode === 'number') summary = `exit=${result.data.exitCode}`;
          else if (typeof result.data.size === 'number') summary = `${result.data.size} 字节`;
          else if (typeof result.data.content === 'string') summary = `${result.data.content.length} 字`;
          else if (typeof result.data.text === 'string') summary = `${result.data.text.length} 字`;
        }
        onEvent({
          type: 'tool_result',
          step: steps,
          name: call.name,
          ok: result.ok,
          code: result.error && result.error.code,
          summary,
          data: result.data,
        });
        results.push(result);
        if (!result.ok && isFatalBridgeError(result.error)) {
          onEvent({ type: 'bridge_down', step: steps, name: call.name, error: result.error });
          return { status: 'bridge_down', steps, error: result.error };
        }
        if (consecutiveErrors >= maxConsecutiveErrors) {
          onEvent({ type: 'tool_errors_limit', step: steps, count: consecutiveErrors, name: call.name });
          return { status: 'tool_errors', steps, error: result.error };
        }
      }

      steps++;
      const fitted = fitResults(results, cfg.maxResultCharsPerMessage);
      if (typeof formatFeedback === 'function') {
        text = formatFeedback(fitted, steps);
      } else {
        const reminder = steps % cfg.reminderEverySteps === 0 ? PROTOCOL_REMINDER_STRONG : PROTOCOL_REMINDER;
        text = `${formatToolResults(fitted)}\n${reminder}`;
      }
    }
  }

  return { run, abort, get aborted() { return aborted; }, PROTOCOL_VERSION };
}
