// Driver Hub：页面 Driver 的连接、命令/控制双长轮询、租约、ack 幂等与重连恢复。
import crypto from 'node:crypto';

function id(prefix) {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function nowIso(now) {
  return new Date(now()).toISOString();
}

/** 首条消息会把 URL 从 /chat/<agentId> 扩成 /chat/<agentId>/<chatId>；这不算切换对话。 */
export function isConversationExpansion(oldKey, newKey) {
  const o = String(oldKey || '').replace(/\/+$/, '');
  const n = String(newKey || '').replace(/\/+$/, '');
  if (!o || !n || !n.startsWith(`${o}/`)) return false;
  const rest = n.slice(o.length + 1);
  return Boolean(rest) && !rest.includes('/');
}

export function createDriverHub({ cfg = {}, now = Date.now, onEvent = () => {} } = {}) {
  const drivers = new Map(); // driverId -> driver
  const byAgentSession = new Map(); // agentSessionId -> driverId
  const waiters = new Map(); // driverId -> {command, control}

  const leaseTtlMs = cfg.driver?.leaseTtlMs || 30000;
  const pollWaitSeconds = cfg.driver?.pollWaitSeconds || 20;
  const controlWaitSeconds = cfg.driver?.controlWaitSeconds || 20;

  function emit(type, payload) {
    try {
      onEvent({ type, ...payload });
    } catch {}
  }

  function ensureWaiter(driverId, lane) {
    let w = waiters.get(driverId);
    if (!w) {
      w = { command: null, control: null };
      waiters.set(driverId, w);
    }
    return w;
  }

  function isActive(driver) {
    return driver && driver.status === 'active' && now() - driver.leaseAt <= leaseTtlMs;
  }

  function wake(driverId, lane) {
    const w = waiters.get(driverId);
    const waiter = w && w[lane];
    if (!waiter) return;
    w[lane] = null;
    waiter.resolve({ command: null, event: null, timeout: false });
  }

  function attach(payload = {}) {
    const {
      driverId: rawId,
      sessionId = 'anon',
      agentSessionId = '',
      takeover = false,
      page = {},
      capabilities = {},
      journal = null,
    } = payload;
    if (!agentSessionId || !/^[A-Za-z0-9_-]{4,64}$/.test(String(agentSessionId))) {
      return { ok: false, code: 'BAD_REQUEST', message: '缺少合法 agentSessionId' };
    }
    const existingId = byAgentSession.get(agentSessionId);
    const existing = existingId ? drivers.get(existingId) : null;
    if (existing && existing.status === 'active' && existing.driverId !== rawId) {
      if (!takeover) {
        return {
          ok: false,
          code: 'DRIVER_BUSY',
          message: '同一会话已有活跃 driver；如需接管请显式 takeover',
          activeDriver: existing.driverId,
        };
      }
      existing.status = 'replaced';
      existing.replacedAt = now();
      for (const [commandId, p] of existing.pending) {
        clearTimeout(p.timer);
        p.reject(Object.assign(new Error('driver 已被接管'), { code: 'DRIVER_REPLACED' }));
        existing.pending.delete(commandId);
      }
      pushControl(existing.driverId, { event: 'replaced', reason: 'takeover', controlId: id('ctl') });
      emit('driver_replaced', { driverId: existing.driverId, by: rawId || '' });
    }

    const driverId = rawId && /^d_[A-Za-z0-9_-]{4,32}$/.test(String(rawId)) ? String(rawId) : id('d');
    const prev = drivers.get(driverId);
    const driver = {
      driverId,
      sessionId,
      agentSessionId,
      conversationKey: page.conversationKey || '',
      url: page.url || '',
      capabilities: capabilities || {},
      status: classifyStatus(capabilities),
      leaseAt: now(),
      attachedAt: now(),
      journal: journal || null,
      commandQueue: prev ? prev.commandQueue : [],
      controlQueue: prev ? prev.controlQueue : [],
      controlAcked: prev ? prev.controlAcked : new Set(),
      pending: prev ? prev.pending : new Map(),
      lastCommandId: prev ? prev.lastCommandId : '',
      lastCommandAt: prev ? prev.lastCommandAt : 0,
    };
    drivers.set(driverId, driver);
    byAgentSession.set(agentSessionId, driverId);
    // 刷新/重连恢复：按 Driver 的持久化命令日志处理在途 send，避免无限等待或重发。
    if (journal && journal.commandId) {
      const p = driver.pending.get(journal.commandId);
      if (p) {
        clearTimeout(p.timer);
        driver.pending.delete(journal.commandId);
        if (journal.phase === 'acked' && journal.replyPreview) {
          p.resolve({
            status: 'ok',
            reply: journal.replyPreview,
            meta: { recovered: true, chars: journal.replyPreview.length },
            driverId,
            commandId: journal.commandId,
          });
        } else {
          p.reject(Object.assign(new Error('driver 在发送中掉线'), { code: 'DRIVER_LOST_DURING_SEND' }));
        }
      }
      driver.journal = null;
    }
    emit('driver_attached', { driverId, agentSessionId, status: driver.status, selectors: capabilities.selectors || {} });
    return {
      ok: true,
      driverId,
      sessionId,
      agentSessionId,
      status: driver.status,
      leaseTtlMs,
    };
  }

  function classifyStatus(capabilities) {
    const s = capabilities?.selectors || {};
    // bubble 在新会话里可能为 0（还没有消息），不能作为启动门槛；input/send 才是必需。
    const keys = ['input', 'send'];
    if (keys.some((k) => Number(s[k] || 0) <= 0)) return 'degraded';
    return 'active';
  }

  function get(driverId) {
    return drivers.get(driverId) || null;
  }

  function forAgentSession(agentSessionId) {
    const did = byAgentSession.get(agentSessionId);
    return did ? drivers.get(did) : null;
  }

  function activeDriver() {
    for (const d of drivers.values()) {
      if (isActive(d)) return d;
    }
    return null;
  }

  function heartbeat(driverId, state = {}) {
    const d = drivers.get(driverId);
    if (!d) return { ok: false, code: 'NOT_FOUND', message: 'driver 不存在' };
    if (d.status === 'replaced') return { ok: false, replaced: true };
    d.leaseAt = now();
    if (state.conversationKey) d.conversationKey = state.conversationKey;
    if (state.selectors) {
      d.capabilities = { ...(d.capabilities || {}), selectors: state.selectors };
      d.status = classifyStatus(d.capabilities);
    }
    if (state.lastCommandId) d.lastCommandId = state.lastCommandId;
    if (state.lastControlId) {
      d.controlAcked.add(String(state.lastControlId));
      d.controlQueue = d.controlQueue.filter((e) => !d.controlAcked.has(String(e.controlId)));
    }
    if (d.status === 'degraded' && classifyStatus(d.capabilities) === 'active') d.status = 'active';
    const control = d.controlQueue.find((e) => !d.controlAcked.has(String(e.controlId)));
    const waiter = waiters.get(driverId);
    return {
      ok: true,
      leaseExpiresAt: d.leaseAt + leaseTtlMs,
      status: d.status,
      pendingCommands: d.commandQueue.length,
      control: control && !(waiter && waiter.control) ? control : undefined,
    };
  }

  function pushCommand(driverId, command) {
    const d = drivers.get(driverId);
    if (!d) throw Object.assign(new Error('driver 不存在'), { code: 'NO_DRIVER' });
    d.commandQueue.push(command);
    const w = waiters.get(driverId);
    if (w && w.command) {
      const waiter = w.command;
      w.command = null;
      clearTimeout(waiter.timer);
      const cmd = d.commandQueue.shift();
      d.lastCommandId = cmd.id;
      d.lastCommandAt = now();
      waiter.resolve({ command: cmd, event: null, timeout: false });
    }
    return command;
  }

  function pushControl(driverId, event) {
    const d = drivers.get(driverId);
    if (!d) return false;
    if (!event.controlId) event.controlId = id('ctl');
    if (d.controlAcked.has(String(event.controlId))) return false;
    if (!d.controlQueue.some((e) => e.controlId === event.controlId)) d.controlQueue.push(event);
    const w = waiters.get(driverId);
    if (w && w.control) {
      const waiter = w.control;
      w.control = null;
      clearTimeout(waiter.timer);
      waiter.resolve({ command: null, event: d.controlQueue[0], timeout: false });
    }
    return true;
  }

  function next(driverId, lane, { waitSeconds, signal } = {}) {
    const d = drivers.get(driverId);
    if (!d) return Promise.reject(Object.assign(new Error('driver 不存在'), { code: 'NOT_FOUND' }));
    if (d.status === 'replaced') return Promise.resolve({ command: null, event: { event: 'replaced', controlId: 'replaced' } });
    const w = ensureWaiter(driverId, lane);
    if (w[lane]) return Promise.reject(Object.assign(new Error('driver 已有挂起的长轮询'), { code: 'DRIVER_BUSY' }));

    if (lane === 'command' && d.commandQueue.length) {
      const command = d.commandQueue.shift();
      d.lastCommandId = command.id;
      d.lastCommandAt = now();
      emit('command_delivered', { driverId, commandId: command.id, type: command.type });
      return Promise.resolve({ command, event: null, timeout: false });
    }
    if (lane === 'control') {
      const ev = d.controlQueue.find((e) => !d.controlAcked.has(String(e.controlId)));
      if (ev) return Promise.resolve({ command: null, event: ev, timeout: false });
    }

    const sec = Math.max(0, Math.min(Number(waitSeconds) || (lane === 'control' ? controlWaitSeconds : pollWaitSeconds), 20));
    return new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        if (w[lane] && w[lane].timer === timer) w[lane] = null;
        resolve(value);
      };
      const timer = setTimeout(() => finish({ command: null, event: null, timeout: true }), sec * 1000);
      w[lane] = {
        resolve: finish,
        timer,
      };
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          w[lane] = null;
          done = true;
          resolve({ command: null, event: null, timeout: false, aborted: true });
          return;
        }
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            if (w[lane] && w[lane].timer === timer) w[lane] = null;
            finish({ command: null, event: null, timeout: false, aborted: true });
          },
          { once: true },
        );
      }
    });
  }

  function request(driverId, type, payload = {}, { timeoutMs, signal } = {}) {
    const d = drivers.get(driverId);
    if (!d) return Promise.reject(Object.assign(new Error('driver 不存在'), { code: 'NO_DRIVER' }));
    if (d.status === 'replaced') return Promise.reject(Object.assign(new Error('driver 已被接管'), { code: 'DRIVER_REPLACED' }));
    const commandId = id('c');
    const command = { id: commandId, type, driverId, ...payload };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        d.pending.delete(commandId);
        reject(Object.assign(new Error('driver 命令超时'), { code: 'TIMEOUT' }));
      }, Math.max(1000, Number(timeoutMs) || cfg.driver?.commandTimeoutMs || 360000));
      const onAbort = () => {
        clearTimeout(timer);
        d.pending.delete(commandId);
        d.commandQueue = d.commandQueue.filter((c) => c.id !== commandId);
        reject(Object.assign(new Error('已取消'), { code: 'ABORTED' }));
      };
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          reject(Object.assign(new Error('已取消'), { code: 'ABORTED' }));
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      d.pending.set(commandId, {
        resolve: (v) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve(v);
        },
        reject,
        timer,
        driverId,
        type,
        stepNonce: payload.stepNonce,
      });
      pushCommand(driverId, command);
      emit('command_enqueued', { driverId, commandId, type, runId: payload.runId, step: payload.step });
    });
  }

  function send(driverId, opts = {}) {
    return request(driverId, 'send', opts, {
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    });
  }

  function progress(payload = {}) {
    const { driverId, commandId, phase, controlId, lane } = payload;
    const d = drivers.get(driverId);
    if (!d) return { ok: false, code: 'NOT_FOUND' };
    if (lane === 'control' && controlId) {
      d.controlAcked.add(String(controlId));
      d.controlQueue = d.controlQueue.filter((e) => String(e.controlId) !== String(controlId));
      return { ok: true };
    }
    const p = d.pending.get(commandId);
    if (!p) return { ok: false, code: 'NOT_FOUND' };
    if (phase === 'started') {
      emit('command_started', { driverId, commandId, stepNonce: p.stepNonce, runId: payload.runId, step: payload.step });
    }
    return { ok: true };
  }

  function ack(payload = {}) {
    const { driverId, commandId, stepNonce, chatEpoch, conversationKey, status, reply, meta, error } = payload;
    const d = drivers.get(driverId);
    if (!d) return { ok: false, code: 'NOT_FOUND', message: 'driver 不存在' };
    const rejectPending = (code, message) => {
      const p = d.pending.get(commandId);
      if (p) {
        clearTimeout(p.timer);
        d.pending.delete(commandId);
        p.reject(Object.assign(new Error(message), { code }));
      }
    };
    if (d.status === 'replaced') {
      rejectPending('STALE_DRIVER', 'driver 已被接管');
      return { ok: false, code: 'STALE_DRIVER', message: 'driver 已被接管' };
    }
    if (!d.acked) d.acked = new Set();
    if (d.acked.has(commandId)) return { ok: true, duplicate: true };
    const p = d.pending.get(commandId);
    if (!p) return { ok: false, code: 'NOT_FOUND', message: '未知 commandId' };
    if (p.stepNonce && stepNonce && String(p.stepNonce) !== String(stepNonce)) {
      rejectPending('STALE_EPOCH', 'stepNonce 不匹配');
      return { ok: false, code: 'STALE_EPOCH', message: 'stepNonce 不匹配' };
    }
    const isNewChat = p.type === 'new_chat';
    const expanded = !isNewChat && isConversationExpansion(d.conversationKey, conversationKey);
    if (!isNewChat && !expanded && d.chatEpoch && chatEpoch && Number(chatEpoch) !== Number(d.chatEpoch)) {
      rejectPending('STALE_EPOCH', 'chatEpoch 不匹配');
      return { ok: false, code: 'STALE_EPOCH', message: 'chatEpoch 不匹配' };
    }
    if (!isNewChat && !expanded && d.conversationKey && conversationKey && String(conversationKey) !== String(d.conversationKey)) {
      rejectPending('CONVERSATION_CHANGED', 'conversationKey 不匹配');
      return { ok: false, code: 'CONVERSATION_CHANGED', message: 'conversationKey 不匹配' };
    }
    if (expanded) d.conversationKey = conversationKey;
    if (isNewChat) {
      if (meta?.conversationKey) d.conversationKey = meta.conversationKey;
      if (meta?.chatEpoch) d.chatEpoch = Number(meta.chatEpoch);
    }
    clearTimeout(p.timer);
    d.pending.delete(commandId);
    d.acked.add(commandId);
    if (d.acked.size > 200) d.acked = new Set([...d.acked].slice(-100));
    emit('command_acked', { driverId, commandId, status, chars: meta?.chars || 0, ms: meta?.ms || 0 });
    p.resolve({
      status: status || 'ok',
      reply: reply || '',
      meta: meta || {},
      error: error || null,
      driverId,
      commandId,
      conversationKey: d.conversationKey,
    });
    return { ok: true };
  }

  function detach(driverId) {
    const d = drivers.get(driverId);
    if (!d) return { ok: true };
    d.status = 'detached';
    d.leaseAt = 0;
    for (const [commandId, p] of d.pending) {
      clearTimeout(p.timer);
      p.reject(Object.assign(new Error('driver 已断开'), { code: 'DRIVER_LOST' }));
      d.pending.delete(commandId);
    }
    wake(driverId, 'command');
    wake(driverId, 'control');
    emit('driver_detached', { driverId });
    return { ok: true };
  }

  function state(driverId) {
    const d = drivers.get(driverId);
    if (!d) return null;
    return {
      driverId: d.driverId,
      agentSessionId: d.agentSessionId,
      sessionId: d.sessionId,
      status: d.status,
      conversationKey: d.conversationKey,
      url: d.url,
      chatEpoch: d.chatEpoch,
      leaseExpiresAt: d.leaseAt + leaseTtlMs,
      queueDepth: d.commandQueue.length,
      controlDepth: d.controlQueue.length,
      pendingCount: d.pending.size,
      lastCommandId: d.lastCommandId,
      selectors: d.capabilities?.selectors || {},
      journal: d.journal,
    };
  }

  function setChatEpoch(driverId, epoch) {
    const d = drivers.get(driverId);
    if (!d) return false;
    d.chatEpoch = Number(epoch) || d.chatEpoch;
    return true;
  }

  function sweepLeases() {
    for (const d of drivers.values()) {
      if (d.status === 'active' && now() - d.leaseAt > leaseTtlMs) {
        d.status = 'stale';
        emit('driver_stale', { driverId: d.driverId });
      }
    }
  }

  const timer = setInterval(sweepLeases, Math.max(5000, Math.floor(leaseTtlMs / 3)));
  if (timer.unref) timer.unref();

  return {
    attach,
    get,
    forAgentSession,
    activeDriver,
    heartbeat,
    next,
    request,
    send,
    progress,
    ack,
    detach,
    state,
    pushControl,
    setChatEpoch,
    sweepLeases,
    close() {
      clearInterval(timer);
    },
  };
}
