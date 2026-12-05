// 入口：唯一读取浏览器全局 / GM_* 的地方，负责组装 core + adapters + ui。
import { createCapture } from './adapters/capture.js';
import { createDomAdapter } from './adapters/dom-adapter.js';
import { createTransport } from './adapters/transport.js';
import { createCardRenderer } from './ui/card-renderer.js';
import { createPanel } from './ui/panel.js';
import { createController } from './core/controller.js';
import { createRelay } from './core/relay.js';
import {
  buildProtocolPrompt,
  buildCompactPrompt,
  choosePromptMode,
  buildRelayPrompt,
  buildRelayCatalog,
  buildRelayNudge,
  chooseRelayPromptMode,
} from './core/prompt.js';
import { looksLikeLocalTask } from './core/intent.js';
import { captureWaitMs, nextCaptureProven } from './core/channel.js';

const g = typeof globalThis !== 'undefined' ? globalThis : window;
const GM = {
  getValue: (k, d) => (typeof GM_getValue === 'function' ? GM_getValue(k, d) : d),
  setValue: (k, v) => {
    if (typeof GM_setValue === 'function') GM_setValue(k, v);
  },
  xhr: typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest : null,
  menu: typeof GM_registerMenuCommand === 'function' ? GM_registerMenuCommand : null,
};

const PORT = Number(GM.getValue('yba_port', 8765)) || 8765;
const BASE = `http://127.0.0.1:${PORT}`;
let token = GM.getValue('yba_persist_token', true) ? GM.getValue('yba_token', '') || '' : '';

const VERSION = typeof GM_info !== 'undefined' && GM_info.script ? GM_info.script.version : 'dev';
try {
  document.documentElement.dataset.ybaLoaded = '1';
  console.info(`[yba] boot v${VERSION}`);
} catch {}

let panel = null;
let cardRenderer = null;
let controller = null;
let running = false;
let lastSend = null;
let lastSelfTest = null;
let captureProven = null;
let lastFullProtocolAt = 0;
let resumableRun = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function normalizeEngine(v) {
  // v5 起默认走页面内 relay（照 WebAgent 模式）；旧值 auto 迁移为 relay。
  if (v === 'runtime' || v === 'legacy') return v;
  return 'relay';
}
let engine = normalizeEngine(GM.getValue('yba_engine', 'relay'));
let agentSessionId = GM.getValue('yba_agent_session', '') || `as_${Math.random().toString(36).slice(2, 10)}`;
GM.setValue('yba_agent_session', agentSessionId);
let driverId = GM.getValue('yba_driver_id', '') || '';
let driverActive = false;
let driverRunId = '';
let driverAttachAttempts = 0;
let driverLoopsStarted = false;
let driverHeartbeatTimer = null;
let currentAbort = null;
let lastControlId = '';
let lastCommandId = '';
const scriptStepSeen = new Map();
const execSeen = new Set();

const capturePattern = (() => {
  const raw = GM.getValue('yba_capture_pattern', '');
  if (!raw) return /\/api\/.*chat/i;
  try {
    return new RegExp(raw);
  } catch {
    return /\/api\/.*chat/i;
  }
})();

const capture = createCapture({
  urlPattern: capturePattern,
  debug: GM.getValue('yba_debug', false),
  onThinking: () => status('思考中…', true),
});
capture.install();

const selectorOverrides = (() => {
  try {
    return GM.getValue('yba_selectors', {}) || {};
  } catch {
    return {};
  }
})();
const dom = createDomAdapter({ overrides: selectorOverrides });
const transport = createTransport({ base: BASE, token, GM: GM.xhr });

let agentMode = GM.getValue('yba_agent_mode', 'always');
function shouldTakeOver(text) {
  if (agentMode === 'off') return false;
  const t = String(text || '').trim();
  if (!t) return false;
  if (agentMode === 'always') return true;
  try {
    if (dom.hasProtocolHistory()) return true;
  } catch {}
  return looksLikeLocalTask(t);
}

const TAB_ID = Math.random().toString(36).slice(2, 8);
let lockHeld = false;
let lockTimer = null;

function acquireLock() {
  const cur = GM.getValue('yba_lock', null);
  const now = Date.now();
  if (cur && cur.tab !== TAB_ID && now - Number(cur.ts || 0) < 60000) return false;
  GM.setValue('yba_lock', { tab: TAB_ID, ts: now });
  lockHeld = true;
  lockTimer = setInterval(() => {
    if (lockHeld) GM.setValue('yba_lock', { tab: TAB_ID, ts: Date.now() });
  }, 20000);
  return true;
}

function releaseLock() {
  if (lockTimer) clearInterval(lockTimer);
  lockTimer = null;
  if (!lockHeld) return;
  const cur = GM.getValue('yba_lock', null);
  if (cur && cur.tab === TAB_ID) GM.setValue('yba_lock', null);
  lockHeld = false;
}

function log(msg) {
  if (panel) panel.log(msg);
}

function status(text, ok) {
  if (panel) panel.status(text, ok);
}

async function refreshBridgeState() {
  if (!token || !GM.xhr) return;
  try {
    const h = await transport.health();
    if (h.status === 200 && h.body) {
      status('已连接', true);
      if (panel) panel.setRiskMode(h.body.riskMode || 'full');
      const ws = await transport.getWorkspaces();
      if (panel && ws) panel.setWorkspaces(ws);
    } else {
      status(`未授权(${h.status})`, false);
    }
  } catch {
    status('本地服务未启动', false);
  }
}

async function handleRollback(snapshotId) {
  try {
    const r = await transport.rollback(snapshotId);
    if (r.status === 200 && r.body?.ok) {
      log(`已回滚：${r.body.data.path} (${r.body.data.restored})`);
      panel && panel.setLastSnapshot(null);
    } else {
      log(`回滚失败：${r.body?.error?.message || r.status}`);
    }
  } catch (err) {
    log(`回滚出错：${err.message}`);
  }
}

async function sendAndWait(text, { signal } = {}) {
  capture.begin();
  try {
    let info;
    try {
      info = await dom.sendMessage(text);
    } catch (err) {
      log(`发送失败：${err.message}`);
      throw err;
    }
    lastSend = { at: Date.now(), ...info };
    log(
      `已提交：气泡 ${info.n0}→${info.bubblesNow}，方式 ${info.attempts.join('>')}，输入框${
        info.cleared ? '已清空' : '未清空'
      }${info.enabled ? '' : '（发送键曾为禁用态）'}`,
    );
    if (!info.readBackOk) log('⚠ 输入框读回与发送内容不一致（可能被页面截断/改写）');
    if (!info.sent) {
      throw new Error('消息没有发出去：页面未新增气泡。请先点面板「发送自检」确认页面可发送');
    }

    const waitMs = captureWaitMs(captureProven);
    let outcome = 'none';
    if (waitMs > 0) {
      outcome = await Promise.race([
        capture.waitFirstChunk(waitMs, { signal }).then((ok) => (ok ? 'capture' : 'none')),
        dom.waitFirstText({ baseline: info.baseline, timeoutMs: waitMs, excludeText: text, signal }).then((ok) => (ok ? 'dom' : 'none')),
      ]);
    } else {
      log('已知抓流不可用，直接走 DOM 通道');
    }
    captureProven = nextCaptureProven(captureProven, outcome);

    if (outcome === 'capture') {
      log(`通道 A(${capture.state.mode}) 开始接收`);
      await capture.waitDone({ timeoutMs: 180000, idleMs: 1500, signal });
      if (signal?.aborted) {
        dom.pressStop();
        throw Object.assign(new Error('已停止'), { code: 'ABORTED' });
      }
      const reply = capture.state.buffer;
      const chars = capture.state.chars;
      log(`通道 A 收到 ${chars} 字`);
      if (!reply.trim()) throw new Error('通道 A 抓到了流但内容为空');
      cardRenderer && setTimeout(() => cardRenderer.scan(), 120);
      return reply;
    }

    if (outcome === 'dom') log('DOM 已出字，直接走 DOM 通道');
    else log('通道 A 无数据，改用 DOM 通道');
    const reply = await dom.waitForReply({ baseline: info.baseline, timeoutMs: 180000, excludeText: text, signal });
    if (signal?.aborted) {
      dom.pressStop();
      throw Object.assign(new Error('已停止'), { code: 'ABORTED' });
    }
    if (!reply.trim()) {
      log(`DOM 诊断：${JSON.stringify(dom.bubbleDiagnostics(3))}`);
      throw new Error('未检测到回复：DOM 通道在 180s 内没有看到新内容');
    }
    log(`DOM 通道收到 ${reply.length} 字`);
    cardRenderer && setTimeout(() => cardRenderer.scan(), 120);
    return reply;
  } finally {
    capture.disarm();
  }
}

function conversationKey() {
  return location.pathname || '/';
}

function driverCaps() {
  const p = dom.probe();
  return {
    send: true,
    capture: capture.state.mode,
    inputMaxChars: Number(GM.getValue('yba_input_max', 10000)) || 10000,
    selectors: {
      input: p.input?.hits || 0,
      send: p.send?.hits || 0,
      bubble: p.bubble?.hits || 0,
      stop: p.stop?.hits || 0,
      newChat: p.newChat?.hits || 0,
    },
    version: VERSION,
  };
}

function writeJournal(j) {
  try {
    GM.setValue('yba_cmd_journal', j);
  } catch {}
}

function abortCurrentSend() {
  try {
    if (currentAbort) currentAbort.abort();
  } catch {}
  try {
    dom.pressStop();
  } catch {}
}

async function handleSendCommand(cmd) {
  const startedAt = Date.now();
  lastCommandId = cmd.id;
  writeJournal({ driverId, commandId: cmd.id, phase: 'sending', stepNonce: cmd.stepNonce, startedAt, replyPreview: '' });
  try {
    await transport.driverProgress({
      driverId,
      commandId: cmd.id,
      phase: 'started',
      runId: cmd.runId,
      step: cmd.step,
      stepNonce: cmd.stepNonce,
    });
  } catch {}
  const ac = new AbortController();
  currentAbort = ac;
  try {
    const reply = await sendAndWait(cmd.text, { signal: ac.signal });
    const meta = {
      channel: capture.state.mode,
      chars: reply.length,
      ms: Date.now() - startedAt,
      incomplete: false,
      truncated: reply.length > 500000,
      stopSeen: !dom.isGenerating(),
      placeholderSeen: false,
      bubbles: dom.bubbleCount(),
      inputCleared: dom.readInput().length === 0,
    };
    const body = reply.length > 32768 ? '' : reply.slice(0, 32768);
    writeJournal({ driverId, commandId: cmd.id, phase: 'acked', stepNonce: cmd.stepNonce, startedAt, replyPreview: body });
    await transport.driverAck({
      driverId,
      commandId: cmd.id,
      stepNonce: cmd.stepNonce,
      chatEpoch: cmd.chatEpoch,
      conversationKey: conversationKey(),
      status: 'ok',
      reply,
      meta,
    });
    log(`Runtime send 完成：${reply.length} 字`);
  } catch (err) {
    const canceled = err.code === 'ABORTED' || ac.signal.aborted;
    const phase = lastSend && lastSend.sent === false ? 'before_send' : 'after_send';
    writeJournal({ driverId, commandId: cmd.id, phase: 'acked', stepNonce: cmd.stepNonce, startedAt, replyPreview: '' });
    try {
      await transport.driverAck({
        driverId,
        commandId: cmd.id,
        stepNonce: cmd.stepNonce,
        chatEpoch: cmd.chatEpoch,
        conversationKey: conversationKey(),
        status: canceled ? 'canceled' : 'error',
        reply: '',
        meta: { channel: capture.state.mode, chars: 0, ms: Date.now() - startedAt, stopSeen: true },
        error: canceled
          ? undefined
          : { code: err.code || 'SEND_FAILED', message: err.message, phase, retryable: phase === 'before_send' },
      });
    } catch {}
    if (!canceled) log(`Runtime send 失败：${err.message}`);
  } finally {
    currentAbort = null;
  }
}

async function handleNewChat(cmd) {
  const before = conversationKey();
  let clicked = false;
  for (const sel of dom.SELECTORS.newChat || []) {
    try {
      const el = document.querySelector(sel);
      if (el) {
        el.click();
        clicked = true;
        break;
      }
    } catch {}
  }
  if (!clicked) {
    try {
      const all = [...document.querySelectorAll('button, a, [role="button"]')];
      const el = all.find((x) => /新建对话|新对话|new chat/i.test(`${x.innerText || ''} ${x.getAttribute('aria-label') || ''}`));
      if (el) {
        el.click();
        clicked = true;
      }
    } catch {}
  }
  if (!clicked) {
    await transport.driverAck({
      driverId,
      commandId: cmd.id,
      chatEpoch: cmd.chatEpoch,
      conversationKey: before,
      status: 'error',
      error: { code: 'NEW_CHAT_FAILED', message: '找不到新建对话按钮', phase: 'before_send', retryable: false },
    });
    return;
  }
  await sleep(1200);
  await transport.driverAck({
    driverId,
    commandId: cmd.id,
    chatEpoch: Number(cmd.chatEpoch || 1) + 1,
    conversationKey: conversationKey(),
    status: 'ok',
    reply: '',
    meta: { chatEpoch: Number(cmd.chatEpoch || 1) + 1, conversationKey: conversationKey() },
  });
  log(`已新开会话：${before} -> ${conversationKey()}`);
}

async function handleDriverCommand(cmd) {
  if (!cmd) return;
  lastCommandId = cmd.id;
  if (cmd.type === 'send') return handleSendCommand(cmd);
  if (cmd.type === 'probe') {
    const data = { probe: dom.probe(), bubbles: dom.bubbleDiagnostics(3), capture: capture.state };
    return transport.driverAck({
      driverId,
      commandId: cmd.id,
      chatEpoch: cmd.chatEpoch,
      conversationKey: conversationKey(),
      status: 'ok',
      reply: JSON.stringify(data),
      meta: { chars: 0 },
    });
  }
  if (cmd.type === 'new_chat') return handleNewChat(cmd);
  return transport.driverAck({
    driverId,
    commandId: cmd.id,
    status: 'error',
    error: { code: 'UNKNOWN_COMMAND', message: `未知命令 ${cmd.type}`, phase: 'before_send', retryable: false },
  });
}

async function handleControlEvent(ev) {
  if (!ev) return;
  lastControlId = ev.controlId || lastControlId;
  if (ev.event === 'stop' || ev.event === 'pause') {
    log(ev.event === 'stop' ? '收到 Runtime 停止指令' : '收到 Runtime 暂停指令');
    abortCurrentSend();
  } else if (ev.event === 'replaced') {
    driverActive = false;
    log('另一个标签页接管了 Runtime Driver，本页已停止');
  }
  try {
    await transport.driverProgress({ driverId, lane: 'control', controlId: ev.controlId });
  } catch {}
}

async function driverCommandLoop() {
  while (driverActive) {
    let r;
    try {
      r = await transport.driverNext(driverId, 'command', 20);
    } catch {
      if (!driverActive) break;
      await sleep(2000);
      continue;
    }
    if (!driverActive) break;
    if (r.status === 409) {
      await sleep(300);
      continue;
    }
    if (r.status !== 200) {
      await sleep(1000);
      continue;
    }
    const cmd = r.body?.command;
    if (!cmd) continue;
    try {
      await handleDriverCommand(cmd);
    } catch (err) {
      log(`命令处理失败：${err.message}`);
    }
  }
}

async function driverControlLoop() {
  while (driverActive) {
    let r;
    try {
      r = await transport.driverNext(driverId, 'control', 20);
    } catch {
      if (!driverActive) break;
      await sleep(2000);
      continue;
    }
    if (!driverActive) break;
    if (r.status === 409) {
      await sleep(300);
      continue;
    }
    if (r.status !== 200) {
      await sleep(1000);
      continue;
    }
    const ev = r.body?.event;
    if (ev) await handleControlEvent(ev);
  }
}

async function driverHeartbeat() {
  if (!driverActive) return;
  try {
    const r = await transport.driverHeartbeat({
      driverId,
      state: {
        running,
        generating: dom.isGenerating(),
        selectorsOk: driverCaps().selectors.input > 0,
        queueDepth: 0,
        conversationKey: conversationKey(),
        selectors: driverCaps().selectors,
        lastCommandId,
        lastControlId,
      },
    });
    if (r.body?.replaced) {
      driverActive = false;
      log('Runtime 已替换本页 Driver');
      return;
    }
    if (r.body?.control) await handleControlEvent(r.body.control);
  } catch {}
}

function startDriverLoops() {
  if (driverLoopsStarted) return;
  driverLoopsStarted = true;
  driverCommandLoop().finally(() => {
    driverLoopsStarted = false;
  });
  driverControlLoop();
  if (driverHeartbeatTimer) clearInterval(driverHeartbeatTimer);
  driverHeartbeatTimer = setInterval(driverHeartbeat, 10000);
}

async function attachDriver() {
  if (!token || !GM.xhr || engine !== 'runtime') return;
  try {
    const h = await transport.health();
    if (!h.body?.features?.driver) {
      log('本地服务未启用 Runtime Driver，继续使用本地循环');
      return;
    }
    const r = await transport.driverAttach({
      driverId: driverId || undefined,
      sessionId: transport.sessionId,
      agentSessionId,
      page: { url: location.href, conversationKey: conversationKey() },
      capabilities: driverCaps(),
      journal: GM.getValue('yba_cmd_journal', null),
    });
    if (r.status === 200 && r.body?.ok) {
      driverId = r.body.driverId;
      GM.setValue('yba_driver_id', driverId);
      driverActive = true;
      driverAttachAttempts = 0;
      log(`已连接 Runtime Driver ${driverId}`);
      if (r.body.activeRun) {
        log(`检测到 run ${r.body.activeRun.runId}（${r.body.activeRun.status}）`);
        if (r.body.activeRun.status === 'running') {
          driverRunId = r.body.activeRun.runId;
          running = true;
          status('Runtime 运行中', true);
          pollRun(driverRunId);
        }
      }
      startDriverLoops();
      setTimeout(driverHeartbeat, 500);
      setTimeout(driverHeartbeat, 2500);
      return;
    }
    if (r.status === 409) {
      log('另一个标签页正在运行 Agent；本页不接管');
      driverActive = false;
      return;
    }
    throw new Error(r.body?.error?.message || `attach HTTP ${r.status}`);
  } catch (err) {
    driverActive = false;
    if (token && driverAttachAttempts < 3) {
      const delay = [2000, 5000, 10000][driverAttachAttempts] || 10000;
      driverAttachAttempts++;
      setTimeout(attachDriver, delay);
    } else {
      log(`Driver 连接失败：${err.message}`);
    }
  }
}

async function startRuntime(goal) {
  if (running) {
    log('已在运行，忽略本次触发');
    return;
  }
  if (!token) {
    log('缺少 token：请展开面板粘贴 token');
    return;
  }
  if (!driverActive && engine !== 'legacy') await attachDriver();
  if (!driverActive) {
    log('Runtime 未连接；请确认 npm start 与页面面板已连接');
    return;
  }
  const r = await transport.agentStart({
    goal,
    agentSessionId,
    sessionId: transport.sessionId,
    driverId: driverId || undefined,
  });
  if (r.status !== 201 || !r.body?.runId) {
    log(`启动 Runtime 失败：${r.body?.error?.message || r.status}`);
    return;
  }
  driverRunId = r.body.runId;
  running = true;
  status('Runtime 运行中', true);
  dom.setInput('');
  log(`Runtime run 已启动：${driverRunId}（${r.body.mode || ''}）`);
  pollRun(driverRunId);
}

async function pollRun(runId) {
  for (;;) {
    await sleep(1500);
    if (driverRunId !== runId) return;
    let s;
    try {
      s = await transport.agentState(runId);
    } catch {
      continue;
    }
    const run = s?.run;
    if (!run) continue;
    if (panel && panel.setRunState) panel.setRunState(run);
    const terminal = ['done', 'failed', 'aborted', 'interrupted', 'rewound', 'paused'].includes(run.status);
    if (terminal) {
      running = false;
      driverRunId = '';
      status(run.status === 'done' ? 'Runtime 完成' : run.status === 'paused' ? 'Runtime 已暂停' : `Runtime ${run.status}`, run.status === 'done');
      log(run.status === 'paused' ? `Runtime 已暂停：${run.lastError?.code || ''}；可在 Dashboard 点恢复` : `Runtime 结束：${run.status}，${run.step} 步`);
      cardRenderer && setTimeout(() => cardRenderer.scan(), 120);
      return;
    }
  }
}

async function startAgent(explicitText, opts = {}) {
  if (running) {
    log('已在运行，忽略本次触发');
    return;
  }
  const request = (typeof explicitText === 'string' ? explicitText : dom.readInput()).trim();
  if (!request) {
    log('输入框为空：请先在元宝输入框里写下你的请求');
    return;
  }
  if (!token) {
    log('缺少 token：请展开面板粘贴 token');
    return;
  }
  if (!GM.xhr) {
    log('GM_xmlhttpRequest 不可用：请检查 Tampermonkey 权限');
    return;
  }
  if (!opts.forceLegacy && engine === 'runtime') {
    await startRuntime(request);
    return;
  }
  try {
    const h = await transport.health();
    if (h.status === 401) {
      log('本地服务未授权（401）：token 失效或服务重启过，请在面板重新粘贴 token');
      status('未授权', false);
      return;
    }
    if (h.status !== 200) {
      log(`本地服务异常（HTTP ${h.status}）：请确认 npm start 仍在运行`);
      status('本地服务异常', false);
      return;
    }
  } catch (err) {
    log(`本地服务不可用：${err.message}；请确认 npm start 仍在运行、端口未变`);
    status('本地服务未启动', false);
    return;
  }
  if (!acquireLock()) {
    log('另一个标签页正在运行 Agent，本页已忽略');
    return;
  }

  running = true;
  status('运行中', true);
  resumableRun = null;
  panel && panel.setResumable(false);
  scriptStepSeen.clear();
  execSeen.clear();
  try {
    const toolsMeta = await transport.getToolsMeta();
    const tools = toolsMeta.tools;
    const wsMeta = toolsMeta.workspace || {};
    const localIntent = looksLikeLocalTask(request);
    const relayMode = engine !== 'legacy' && !opts.forceLegacy;
    // v5：full 只在"没注入过"或"超过 45 分钟"时用；其余每轮都带精简工具清单，
    // 避免长对话上下文被截断后模型忘记 run_shell/git 存在。
    const promptMode = relayMode
      ? chooseRelayPromptMode({ hasFullProtocol: dom.hasRelayProtocol(), lastFullAt: lastFullProtocolAt })
      : choosePromptMode({ hasFullProtocol: dom.hasFullProtocol(), localIntent });
    let head;
    let toolNudgeText;
    if (relayMode) {
      head = promptMode === 'full' ? buildRelayPrompt(tools, wsMeta) : buildRelayCatalog(tools, wsMeta);
      if (promptMode === 'full') lastFullProtocolAt = Date.now();
      toolNudgeText = buildRelayNudge();
    } else {
      head = promptMode === 'full' ? buildProtocolPrompt(tools, wsMeta) : buildCompactPrompt();
      toolNudgeText =
        promptMode === 'full'
          ? ''
          : `${buildProtocolPrompt(tools, wsMeta)}\n\n---\n（补：上一条只是提醒）请立刻针对用户请求调用工具，不要只聊天。`;
    }
    const initial = `${head}\n\n---\n用户请求：${request}`;
    const usableTools = relayMode ? tools.filter((t) => !t.orchestrationOnly) : tools;
    const runTimeoutMin = Number(GM.getValue('yba_run_timeout_min', 0)) || 0;

    const common = {
      send: sendAndWait,
      exec: (call) => transport.exec(call),
      poll: (id) => transport.approval(id, 10),
      pollExec: (id) => transport.execution(id, 10),
      taskText: request,
      activeWorkspace: wsMeta.activeWorkspace || '',
      toolNudgeText,
      toolNames: usableTools.map((t) => t.name),
      limits: runTimeoutMin > 0 ? { runTimeoutMs: runTimeoutMin * 60000 } : {},
      onEvent: (ev) => {
        if (ev.type === 'tool') log(`→ ${ev.name} ${JSON.stringify(ev.args).slice(0, 80)}`);
        else if (ev.type === 'tool_result') {
          log(`← ${ev.name} ${ev.ok ? `ok ${ev.summary || ''}`.trim() : ev.code || '失败'}`);
          if (ev.ok && ev.data?.snapshot_id && panel) panel.setLastSnapshot(ev.data.snapshot_id);
        } else if (ev.type === 'awaiting_approval') {
          log(`等待面板确认：${ev.confirmId}`);
          if (panel && ev.summary) {
            panel.setPendingApproval({
              confirm_id: ev.confirmId,
              riskLevel: ev.riskLevel,
              summary: ev.summary,
              diff: ev.diff,
            });
          }
        } else if (ev.type === 'awaiting_execution') {
          if (!execSeen.has(ev.execId)) {
            execSeen.add(ev.execId);
            log(`命令运行中：${ev.execId}`);
          }
          const steps = ev.progress?.steps || [];
          const seen = scriptStepSeen.get(ev.execId) || 0;
          for (let i = seen; i < steps.length; i++) {
            const st = steps[i];
            log(`↳ 脚本步骤 ${i + 1}/${steps.length} ${st.tool} ${st.ok ? 'ok' : st.code || '失败'} ${st.ms || 0}ms`);
          }
          if (steps.length) scriptStepSeen.set(ev.execId, steps.length);
        } else if (ev.type === 'nudge_tool') {
          log('模型只聊天没动手，已催它调用工具');
        } else if (ev.type === 'nudge_refusal') {
          log('模型声称访问不到本机，已强制纠正一次（附工具名）');
        } else if (ev.type === 'protocol_rejected') {
          log('模型把协议当成伪造调用，已解释一次；再拒绝将停止');
        } else if (ev.type === 'bridge_down') {
          log(`本地桥接不可用：${ev.error?.message || ev.error?.code || '未知'}（已立即停止）`);
        } else if (ev.type === 'bad_protocol') {
          const codes = (ev.errors || []).map((e) => e.code).join(',');
          log(`协议解析失败（${codes || 'BAD_PROTOCOL'}）：${String(ev.text || '').slice(0, 120)}`);
        } else if (ev.type === 'tool_errors_limit') {
          log(`连续 ${ev.count} 次工具失败，已停止自动执行`);
        }
      },
    };
    controller = relayMode ? createRelay(common) : createController(common);
    const result = await controller.run(initial);
    log(`结束：${result.status}，${result.steps ?? 0} 步`);
    if (result.status === 'loop_detected') log('检测到重复调用，已中止');
    if (result.status === 'max_steps') log('达到最大步数，已中止；可点「继续上一次任务」续跑');
    if (result.status === 'run_timeout') log('达到单次运行时长上限，已中止；可点「继续上一次任务」续跑');
    if (result.status === 'tool_errors') log(`工具连续失败已熔断：${result.error?.code || ''}`);
    if (result.status === 'no_reply') log(`等待回复失败：${result.error || '超时'}`);
    if (result.status === 'bridge_down') {
      log(`本地桥接不可用：${result.error?.message || ''}；修复 npm start / token 后点「继续上一次任务」`);
    }
    if (result.status === 'model_refused') {
      log('模型拒绝本地执行协议（认为代码块是伪标记）：请换一个模型或新开对话后重试');
    }
    const resumable = ['max_steps', 'run_timeout', 'tool_errors', 'bridge_down'].includes(result.status);
    resumableRun = resumable ? request : null;
    panel && panel.setResumable(resumable);
    panel && panel.setPendingApproval(null);
    cardRenderer && setTimeout(() => cardRenderer.scan(), 120);
    const refused = result.status === 'model_refused';
    status(resumable ? '需继续' : refused ? '模型拒绝' : '待命', resumable || refused ? undefined : true);
  } catch (err) {
    log(`错误：${err.message}`);
    status('出错', false);
  } finally {
    running = false;
    controller = null;
    releaseLock();
  }
}

function stopAgent() {
  if (driverRunId) {
    const rid = driverRunId;
    driverRunId = '';
    transport.agentStop(rid).catch(() => {});
  }
  if (controller) controller.abort();
  abortCurrentSend();
  transport.cancel();
  panel && panel.setPendingApproval(null);
  running = false;
  status('已停止', true);
  log('已停止');
}

function resumeLastRun() {
  if (running) {
    log('正在运行，忽略继续');
    return;
  }
  const req = resumableRun;
  if (!req) {
    log('没有可继续的任务');
    return;
  }
  resumableRun = null;
  panel && panel.setResumable(false);
  log('继续上一次任务（重新注入协议与工具清单）');
  startAgent(req);
}

async function selfTest() {
  if (running) {
    log('正在运行，稍后再自检');
    return null;
  }
  if (!acquireLock()) {
    log('另一个标签页正在运行 Agent，本页跳过自检');
    return null;
  }
  running = true;
  try {
    capture.begin();
    const ping = 'ping（元宝本地 Agent 自检消息，可忽略）';
    const info = await dom.sendMessage(ping);
    lastSend = { at: Date.now(), ...info };
    log(`自检发送：气泡 ${info.n0}→${info.bubblesNow}，方式 ${info.attempts.join('>')}，输入框${info.cleared ? '已清空' : '未清空'}`);

    let reply = '';
    if (info.sent) {
      const got = await capture.waitFirstChunk(8000);
      if (got) {
        await capture.waitDone({ timeoutMs: 60000, idleMs: 1500 });
        reply = capture.state.buffer;
        log(`自检通道 A(${capture.state.mode}) 收到 ${capture.state.chars} 字`);
      } else {
        log('自检：通道 A 8s 无数据，转 DOM 通道');
        reply = await dom.waitForReply({ baseline: info.baseline, timeoutMs: 60000, excludeText: ping });
        log(`自检 DOM 收到 ${reply.length} 字`);
      }
    }
    capture.disarm();
    lastSelfTest = {
      at: Date.now(),
      send: info,
      captureMode: capture.state.mode,
      chunks: capture.state.chunks,
      chars: capture.state.chars,
      replyPreview: reply.slice(0, 200),
    };
    log(`自检完成：模式 ${lastSelfTest.captureMode}，块 ${lastSelfTest.chunks}，回复 ${reply.length} 字`);
    return lastSelfTest;
  } catch (err) {
    lastSelfTest = { at: Date.now(), error: err.message };
    log(`自检失败：${err.message}`);
    return lastSelfTest;
  } finally {
    running = false;
    releaseLock();
  }
}

async function probe() {
  const out = {
    url: location.href,
    running,
    tokenConfigured: Boolean(token),
    captureMode: capture.state.mode,
    captureArmed: capture.state.armed,
    captureProven,
    captureInstalled: { ...capture.state.installed },
    lastSseChunks: capture.state.chunks,
    lastSseChars: capture.state.chars,
    recentRequests: capture.state.recent.slice(-20),
    recentLogs: panel ? panel.getTail(40) : [],
    lastSend,
    lastSelfTest,
    lastBubbles: dom.bubbleDiagnostics(3),
    lastConversation: capture.state.lastConversation || null,
    generating: dom.isGenerating(),
    agentMode,
    workspace: transport.getWorkspaceContext(),
    selectors: dom.probe(),
    inputProbe: { readBackOk: Boolean(dom.inputEl()) },
  };
  log(`诊断：${JSON.stringify(out).slice(0, 400)}`);
  return out;
}

async function copyProbe() {
  const data = await probe();
  const text = JSON.stringify(data, null, 2);
  try {
    if (!navigator.clipboard) throw new Error('no clipboard');
    await navigator.clipboard.writeText(text);
    log('诊断 JSON 已复制到剪贴板');
  } catch {
    log('剪贴板不可用，请点「诊断」从日志里复制');
  }
}

function stopDriver(reason) {
  if (!driverActive && !driverHeartbeatTimer) return;
  driverActive = false;
  driverRunId = '';
  if (driverHeartbeatTimer) {
    clearInterval(driverHeartbeatTimer);
    driverHeartbeatTimer = null;
  }
  log(`${reason}，Runtime Driver 已停止`);
}

function saveToken(v) {
  token = v;
  if (GM.getValue('yba_persist_token', true)) GM.setValue('yba_token', v);
  transport.setToken(v);
  if (panel) panel.clearTokenInput();
  log(GM.getValue('yba_persist_token', true) ? 'token 已保存（已持久化）' : 'token 已保存（仅本次会话）');
  refreshBridgeState();
  if (engine === 'runtime') {
    driverAttachAttempts = 0;
    attachDriver();
  }
}

function cycleEngine() {
  engine = engine === 'relay' ? 'runtime' : engine === 'runtime' ? 'legacy' : 'relay';
  GM.setValue('yba_engine', engine);
  log(`引擎切换为 ${engine}（relay=页面直连中继 v5，runtime=本机 Runtime 驱动，legacy=旧 [[TOOL]] 循环）`);
  if (engine === 'runtime' && token) {
    driverAttachAttempts = 0;
    attachDriver();
  } else if (engine !== 'runtime') {
    stopDriver('已切换引擎');
  }
}

function togglePersist() {
  const next = !GM.getValue('yba_persist_token', true);
  GM.setValue('yba_persist_token', next);
  if (next) GM.setValue('yba_token', token);
  else GM.setValue('yba_token', '');
  log(next ? '已开启 token 持久化' : '已关闭 token 持久化');
}

function toggleDebug() {
  const next = !GM.getValue('yba_debug', false);
  GM.setValue('yba_debug', next);
  const tip = `调试模式已${next ? '开启' : '关闭'}，刷新页面后生效。`;
  try { alert(`[元宝本地 Agent] ${tip}`); } catch { console.info(`[yba] ${tip}`); }
}

function setRunTimeout() {
  const cur = Number(GM.getValue('yba_run_timeout_min', 0)) || 0;
  let v;
  try {
    v = prompt('单次运行超时（分钟，留空或 0 用默认 20）：', cur ? String(cur) : '');
  } catch {
    return;
  }
  if (v === null) return;
  const n = Math.max(0, Math.min(600, Number(v) || 0));
  GM.setValue('yba_run_timeout_min', n);
  log(n ? `单次运行超时设为 ${n} 分钟` : '单次运行超时恢复默认 20 分钟');
}

function cycleAgentMode() {
  agentMode = agentMode === 'auto' ? 'always' : agentMode === 'always' ? 'off' : 'auto';
  GM.setValue('yba_agent_mode', agentMode);
  log(`接管模式切换为 ${agentMode}`);
}

function setCapturePattern() {
  const current = GM.getValue('yba_capture_pattern', '');
  let v;
  try {
    v = prompt('输入匹配流式接口的正则（留空恢复默认 /api/chat/）：', current || '');
  } catch {
    return;
  }
  if (v === null) return;
  GM.setValue('yba_capture_pattern', v.trim());
}

function isSendTarget(node) {
  const el = node && node.nodeType === 1 ? node : node && node.parentElement;
  if (!el) return false;
  return Boolean(el.closest('#yuanbao-send-btn, [class*="SendButton_sendButton"], .icon-send'));
}

function installTakeover() {
  document.addEventListener(
    'click',
    (e) => {
      if (!e.isTrusted || running) return;
      if (!isSendTarget(e.target)) return;
      const text = dom.readInput();
      if (!shouldTakeOver(text)) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      log('已接管发送：自动注入协议前言');
      startAgent(text);
    },
    true,
  );

  document.addEventListener(
    'keydown',
    (e) => {
      if (!e.isTrusted || running) return;
      if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
      const input = dom.inputEl();
      if (!input) return;
      const p = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (!p.includes(input) && !input.contains(e.target)) return;
      const text = dom.readInput();
      if (!shouldTakeOver(text)) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      log('已接管发送（Enter）：自动注入协议前言');
      startAgent(text);
    },
    true,
  );
}

function showFallback(err) {
  if (!document.body) {
    setTimeout(() => showFallback(err), 500);
    return;
  }
  if (document.getElementById('yba-fallback')) return;
  const box = document.createElement('div');
  box.id = 'yba-fallback';
  box.style.cssText =
    'position:fixed;right:16px;bottom:16px;z-index:2147483647;max-width:340px;padding:10px 12px;' +
    'background:#2b1113;color:#ffd7d7;border:1px solid #ff6b6b;border-radius:8px;' +
    'font:12px/1.5 -apple-system,"Segoe UI",sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.4)';
  box.textContent = `元宝本地 Agent 面板加载失败：${err && err.message ? err.message : '未知错误'}。按 F12 查看 [yba] 日志。`;
  document.body.appendChild(box);
}

let mounted = false;
let mountFailedOnce = false;

function mount() {
  if (mounted) return;
  try {
    panel = createPanel({
      onStart: startAgent,
      onStop: stopAgent,
      onResume: resumeLastRun,
      onProbe: probe,
      onCopyProbe: copyProbe,
      onSelfTest: selfTest,
      onSaveToken: saveToken,
      onSelectWorkspace: async (dir) => {
        if (running) {
          log('运行中不可切换工作区；请先停止当前任务');
          return;
        }
        const r = await transport.selectWorkspace(dir, { persist: true, addFavorite: true });
        if (r.status === 200) {
          log(
            `已切换工作区：${r.body.activeWorkspace} (epoch ${r.body.workspaceEpoch})` +
              `${r.body.persisted ? '，已写回配置' : '，未写回配置'}${r.body.favoriteAdded ? '，已加入收藏' : ''}`,
          );
          if (r.body.outsideAllowedRoots) log('提示：该目录不在 allowedRoots 内，guarded 模式下将不可用');
          await refreshBridgeState();
        } else {
          log(`切换工作区失败：${r.body?.error?.message || r.status}`);
        }
      },
      onBrowseWorkspace: async () => {
        if (running) {
          log('运行中不可切换工作区；请先停止当前任务');
          return '';
        }
        const r = await transport.browseWorkspace();
        if (r.status === 200 && r.body?.path) return r.body.path;
        if (r.status === 200 && r.body?.canceled) return '';
        log(`浏览目录失败：${r.body?.error?.message || r.status}`);
        return '';
      },
      onRiskModeChange: async (mode) => {
        const r = await transport.setRiskMode(mode);
        if (r.status === 200) {
          panel.setRiskMode(r.body.mode);
          log(`权限模式已切为 ${r.body.mode}`);
        }
      },
      onDecision: async (confirmId, decision) => {
        const r = await transport.decideApproval(confirmId, decision);
        if (r.status === 200) log(`已提交决策：${decision}`);
        else log(`决策提交失败：${r.body?.error?.message || r.status}`);
      },
      onResetGrants: async () => {
        await transport.resetGrants();
        log('已重置当前会话 L1 授权');
      },
      onRollback: handleRollback,
      onToggleRaw: (raw) => cardRenderer && cardRenderer.setShowRaw(raw),
    });
    panel.setTokenConfigured(Boolean(token));
    if (!panel.mount()) {
      setTimeout(mount, 300);
      return;
    }
    mounted = true;
    cardRenderer = createCardRenderer({ dom, onRollback: handleRollback });
    cardRenderer.start();

    console.info('[yba] panel mounted');
    GM.menu && GM.menu('元宝本地 Agent：发送当前输入', startAgent);
    GM.menu && GM.menu('元宝本地 Agent：诊断', probe);
    GM.menu && GM.menu('元宝本地 Agent：发送自检', selfTest);
    GM.menu && GM.menu('元宝本地 Agent：停止', stopAgent);
    GM.menu && GM.menu('元宝本地 Agent：切换 token 持久化', togglePersist);
    GM.menu && GM.menu('元宝本地 Agent：切换调试模式（刷新生效）', toggleDebug);
    GM.menu && GM.menu('元宝本地 Agent：切换发送接管模式', cycleAgentMode);
    GM.menu && GM.menu('元宝本地 Agent：切换引擎（relay/runtime/legacy）', cycleEngine);
    GM.menu && GM.menu('元宝本地 Agent：设置单次运行超时（分钟）', setRunTimeout);
    GM.menu && GM.menu('元宝本地 Agent：设置流式接口匹配正则', setCapturePattern);

    refreshBridgeState();
    if (engine === 'runtime') attachDriver();
    document.addEventListener(
      'keydown',
      (e) => {
        if (!e.isTrusted) return;
        if (e.altKey && e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          startAgent();
        }
      },
      true,
    );
    installTakeover();
  } catch (err) {
    console.error('[yba] mount failed', err);
    showFallback(err);
    if (!mountFailedOnce) {
      mountFailedOnce = true;
      setTimeout(mount, 2000);
    }
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mount, { once: true });
  setTimeout(mount, 5000);
} else {
  mount();
}

if (GM.getValue('yba_debug', false)) {
  g.__yba = {
    ready: true,
    probe,
    start: (text) => startAgent(text, { forceLegacy: true }),
    startRuntime,
    stop: stopAgent,
    saveToken,
    attachDriver,
    state: () => ({
      engine,
      driverActive,
      driverRunId,
      driverId,
      agentSessionId,
      captureMode: capture.state.mode,
      chunks: capture.state.chunks,
      chars: capture.state.chars,
      running,
    }),
  };
}
