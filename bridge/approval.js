// 单卡 CAS 审批状态机：事件唤醒长轮询、AbortSignal 断连止租、1s 扫描(.unref + close 清理)、串行兼容测试注入 approver。
import crypto from 'node:crypto';

export function planHash(plan) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ summary: plan.summary, targets: plan.targets }))
    .digest('hex')
    .slice(0, 8);
}

export function createApprovalManager({
  approver = null,
  ttlMs = 120000,
  leaseMs = 15000,
  maxPending = 3,
  resultTtlMs = 60 * 60 * 1000,
  now = Date.now,
} = {}) {
  const items = new Map();
  const results = new Map();
  const waiters = new Map(); // id -> Set<() => void>
  let chain = Promise.resolve();

  function wake(id) {
    const set = waiters.get(id);
    if (!set) return;
    for (const fn of [...set]) fn();
  }

  function store(id, result, finalState = 'done') {
    const it = items.get(id);
    if (it) it.state = finalState;
    results.set(id, { result, at: now() });
    items.delete(id);
    wake(id);
  }

  function errorResult(err) {
    const code = err && err.code && typeof err.code === 'string' ? err.code : 'INTERNAL';
    return { status: code === 'INTERNAL' ? 'error' : 'denied', error: { code, message: err.message, hint: err.hint } };
  }

  function promoteNextHead(sessionId) {
    const t = now();
    for (const it of items.values()) {
      if (it.state === 'pending' && (!sessionId || it.sessionId === sessionId)) {
        it.queued = false;
        it.createdAt = t;
        it.lastSeen = t;
        break;
      }
    }
  }

  function headItemId() {
    for (const it of items.values()) {
      if (it.state === 'pending') return it.id;
    }
    return null;
  }

  function sweep() {
    const t = now();
    for (const [k, v] of results) {
      if (t - v.at > resultTtlMs) results.delete(k);
    }

    // 仅当使用面板无外部 approver 时主动扫描租约与 TTL（注入 approver 时由其自身决定）
    if (!approver) {
      const headId = headItemId();
      for (const item of [...items.values()]) {
        if (item.state !== 'pending') continue;
        if (t - item.createdAt > item.ttlMs) {
          store(item.id, { status: 'denied', error: { code: 'CONFIRM_TIMEOUT', message: '确认超时' } }, 'timeout');
          promoteNextHead(item.sessionId);
          continue;
        }
        if (item.id === headId && t - item.lastSeen > leaseMs) {
          store(item.id, { status: 'denied', error: { code: 'CONFIRM_ABANDONED', message: '客户端已断开，未执行' } }, 'abandoned');
          promoteNextHead(item.sessionId);
        }
      }
    }
  }

  const scanTimer = setInterval(sweep, 1000);
  scanTimer.unref();

  async function processInjectedApprover(item) {
    if (item.state !== 'pending') return;
    let decision;
    try {
      decision = await approver.decide({ id: item.id, code: item.code, plan: item.plan, ttlMs: item.ttlMs });
    } catch {
      decision = 'deny';
    }
    if (item.state === 'abandoned' || item.state === 'canceled') {
      if (!results.has(item.id)) store(item.id, { status: 'denied', error: { code: 'CONFIRM_REJECTED', message: '已取消' } }, 'canceled');
      return;
    }
    if (decision === 'allow') {
      if (now() - item.lastSeen > leaseMs) {
        store(item.id, { status: 'denied', error: { code: 'CONFIRM_ABANDONED', message: '客户端已断开，未执行' } }, 'abandoned');
        return;
      }
      await runApprovedItem(item);
    } else if (decision === 'deny') {
      store(item.id, { status: 'denied', error: { code: 'CONFIRM_REJECTED', message: '用户拒绝' } }, 'rejected');
    } else {
      store(item.id, { status: 'denied', error: { code: 'CONFIRM_TIMEOUT', message: '确认超时' } }, 'timeout');
    }
  }

  async function runApprovedItem(item) {
    item.state = 'running';
    wake(item.id);
    const t0 = now();
    try {
      const data = await item.runFn();
      // 异步工具（run_shell / run_script）审批通过后要返回 running + exec_id，供 /executions 轮询。
      if (data && data.__asyncExec) {
        store(item.id, { status: 'running', exec_id: data.exec_id, startedAt: data.startedAt }, 'done');
      } else {
        store(item.id, { status: 'ok', data, meta: { ms: now() - t0 } }, 'done');
      }
    } catch (err) {
      store(item.id, errorResult(err), 'done');
    } finally {
      promoteNextHead(item.sessionId);
    }
  }

  function submit(plan, runFn, meta = {}) {
    sweep();
    if (items.size >= maxPending) {
      const err = new Error(`确认队列已满（${maxPending}）`);
      err.code = 'BUSY';
      throw err;
    }
    const id = `p-${crypto.randomBytes(4).toString('hex')}`;
    const position = items.size + 1;
    const item = {
      id,
      plan,
      runFn,
      state: 'pending',
      queued: position > 1,
      riskLevel: meta.riskLevel || 'L2',
      sessionScope: meta.sessionScope || null,
      sessionId: meta.sessionId || 'anon',
      workspaceEpoch: meta.workspaceEpoch || 1,
      createdAt: now(),
      lastSeen: now(),
      ttlMs,
      code: crypto.randomBytes(3).toString('hex').toUpperCase(),
    };
    items.set(id, item);

    if (approver) {
      chain = chain.then(() => processInjectedApprover(item)).catch(() => {});
    }

    return {
      confirm_id: id,
      plan_hash: planHash(plan),
      summary: plan.summary,
      display: plan.display,
      riskLevel: item.riskLevel,
      sessionScope: item.sessionScope,
      expires_in: Math.round(ttlMs / 1000),
      queue_position: position,
    };
  }

  /** 面板决策提交（CAS 检查后立即返回，异步调度执行）。 */
  function decide(id, { decision, workspaceEpoch, onAllowSession } = {}) {
    sweep();
    const item = items.get(id);
    if (!item) {
      const done = results.get(id);
      if (done) {
        const err = new Error('审批项已处理完毕');
        err.code = 'STATE_CHANGED';
        err.httpStatus = 409;
        throw err;
      }
      const err = new Error(`找不到审批项：${id}`);
      err.code = 'NOT_FOUND';
      err.httpStatus = 404;
      throw err;
    }
    if (item.state !== 'pending') {
      const err = new Error(`审批项状态不可变更（当前 ${item.state}）`);
      err.code = 'STATE_CHANGED';
      err.httpStatus = 409;
      throw err;
    }
    if (workspaceEpoch !== undefined && Number(workspaceEpoch) !== item.workspaceEpoch) {
      const err = new Error('工作区已切换，该审批项已失效');
      err.code = 'STATE_CHANGED';
      err.httpStatus = 409;
      throw err;
    }
    if (!['allow_once', 'allow_session', 'deny'].includes(decision)) {
      const err = new Error(`非法决策：${decision}`);
      err.code = 'BAD_REQUEST';
      err.httpStatus = 400;
      throw err;
    }
    if (decision === 'allow_session') {
      if (item.sessionId === 'anon' || item.riskLevel === 'L2' || !item.sessionScope) {
        const err = new Error('匿名会话或 L2 高危操作不支持 allow_session');
        err.code = 'BAD_REQUEST';
        err.httpStatus = 400;
        throw err;
      }
    }
    if (now() - item.createdAt > item.ttlMs) {
      store(id, { status: 'denied', error: { code: 'CONFIRM_TIMEOUT', message: '确认超时' } }, 'timeout');
      promoteNextHead(item.sessionId);
      const err = new Error('审批项已超时');
      err.code = 'CONFIRM_TIMEOUT';
      err.httpStatus = 409;
      throw err;
    }
    if (now() - item.lastSeen > leaseMs) {
      store(id, { status: 'denied', error: { code: 'CONFIRM_ABANDONED', message: '客户端已断开，未执行' } }, 'abandoned');
      promoteNextHead(item.sessionId);
      const err = new Error('客户端租约已过期');
      err.code = 'CONFIRM_ABANDONED';
      err.httpStatus = 409;
      throw err;
    }

    if (decision === 'deny') {
      store(id, { status: 'denied', error: { code: 'CONFIRM_REJECTED', message: '用户拒绝' } }, 'rejected');
      promoteNextHead(item.sessionId);
      return { ok: true, confirm_id: id, state: 'rejected' };
    }

    if (decision === 'allow_session' && typeof onAllowSession === 'function') {
      onAllowSession({ sessionId: item.sessionId, workspaceEpoch: item.workspaceEpoch, scope: item.sessionScope });
    }

    item.state = 'running';
    wake(id);
    queueMicrotask(() => {
      runApprovedItem(item).catch(() => {});
    });
    return { ok: true, confirm_id: id, state: 'running' };
  }

  /** 事件唤醒长轮询：waitMs 为毫秒；支持 AbortSignal 断连止租并刷新同会话 queued 项租约。 */
  async function get(id, waitMs = 10000, { signal, sessionId } = {}) {
    const r0 = results.get(id);
    if (r0) return { state: 'done', result: r0.result };

    const item0 = items.get(id);
    if (!item0) return { state: 'unknown' };

    const t0 = now();
    item0.lastSeen = t0;
    const effSession = sessionId && sessionId !== 'anon' ? sessionId : item0.sessionId;
    for (const it of items.values()) {
      if (it.queued && it.sessionId === effSession) it.lastSeen = t0;
    }

    if (waitMs <= 0) {
      return { state: item0.state === 'running' ? 'running' : 'pending' };
    }

    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = (val) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        const set = waiters.get(id);
        if (set) {
          set.delete(onWake);
          if (set.size === 0) waiters.delete(id);
        }
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(val);
      };
      const onWake = () => {
        const doneRes = results.get(id);
        if (doneRes) return done({ state: 'done', result: doneRes.result });
        const cur = items.get(id);
        if (!cur) return done({ state: 'unknown' });
      };
      const onAbort = () => done({ state: 'aborted' });

      if (signal && signal.aborted) return onAbort();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      let set = waiters.get(id);
      if (!set) {
        set = new Set();
        waiters.set(id, set);
      }
      set.add(onWake);

      timer = setTimeout(() => {
        const doneRes = results.get(id);
        if (doneRes) return done({ state: 'done', result: doneRes.result });
        const cur = items.get(id);
        if (!cur) return done({ state: 'unknown' });
        if (!signal || !signal.aborted) {
          const t = now();
          cur.lastSeen = t;
          for (const it of items.values()) {
            if (it.queued && it.sessionId === effSession) it.lastSeen = t;
          }
        }
        done({ state: cur.state === 'running' ? 'running' : 'pending' });
      }, waitMs);
      timer.unref();
    });
  }

  function cancelAll(reason = '已取消') {
    let n = 0;
    for (const item of [...items.values()]) {
      if (item.state === 'pending') {
        item.state = 'abandoned';
        n++;
        if (!results.has(item.id)) {
          store(item.id, { status: 'denied', error: { code: 'CONFIRM_REJECTED', message: reason } }, 'canceled');
        }
      }
    }
    return n;
  }

  function pending() {
    return [...items.values()].map((i) => ({
      confirm_id: i.id,
      action: i.plan.summary && i.plan.summary.action,
      riskLevel: i.riskLevel,
      sessionScope: i.sessionScope,
      summary: i.plan.summary,
      display: i.plan.display,
      createdAt: i.createdAt,
      state: i.state,
      queued: i.queued,
    }));
  }

  function close() {
    clearInterval(scanTimer);
    for (const [id] of [...waiters.entries()]) wake(id);
  }

  return {
    submit,
    decide,
    get,
    cancelAll,
    pending,
    close,
    _items: items,
    _results: results,
  };
}

/** TTY 确认器：仅显式 CLI 终端模式或测试使用，不与浏览器面板并行挂起。 */
export function createTtyApprover({ stdin = process.stdin, stdout = process.stdout, dir = null } = {}) {
  function readLine(timeoutMs) {
    return new Promise((resolve) => {
      let buf = '';
      let done = false;
      const onData = (chunk) => {
        buf += chunk.toString('utf8');
        const i = buf.indexOf('\n');
        if (i >= 0) finish(buf.slice(0, i).replace(/\r$/, ''));
      };
      const finish = (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        stdin.removeListener('data', onData);
        if (typeof stdin.pause === 'function') stdin.pause();
        resolve(v);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref();
      stdin.resume();
      stdin.on('data', onData);
    });
  }

  return {
    isTTYBacked: true,
    async decide({ code, plan, ttlMs }) {
      if (!stdin.isTTY) {
        stdout.write(`[yba] 非交互终端，危险操作被拒绝（${plan.summary.action}）\n`);
        return 'deny';
      }
      stdout.write('\x1b[2J\x1b[H\x07');
      stdout.write('──────── 需要你确认的本地操作 ────────\n');
      for (const line of plan.display) stdout.write(`  ${line}\n`);
      stdout.write(`  确认码：${code}   （${Math.round(ttlMs / 1000)}s 内有效）\n`);
      stdout.write(`  输入 "yes ${code}" 执行，输入 n 拒绝：`);
      if (dir) stdout.write(`\n  提示：审计日志在 ${dir}\n`);

      const answer = (await readLine(ttlMs)) || '';
      const ok = answer.trim().toLowerCase() === `yes ${code}`.toLowerCase();
      if (ok) {
        stdout.write('  → 已批准，执行中…\n');
        return 'allow';
      }
      stdout.write(answer.trim() === '' ? '  → 超时，已取消\n' : '  → 已拒绝\n');
      return answer.trim() === '' ? 'timeout' : 'deny';
    },
  };
}

/** 测试用：按脚本顺序返回决定。 */
export function createScriptedApprover(decisions = []) {
  const q = [...decisions];
  return {
    isTTYBacked: false,
    calls: [],
    async decide(req) {
      this.calls.push(req);
      const d = q.length ? q.shift() : 'deny';
      if (d === 'hang') return new Promise(() => {});
      return d;
    },
  };
}
