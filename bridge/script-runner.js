// run_script 执行内核：临时 Node 脚本、子进程隔离、超时/停止杀进程树、实时步骤与幂等去重。
// 零外部依赖：只用 node 标准库。脚本内通过注入的 yba.call 回环到本机 /exec。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { killTreeSync } from './shell.js';

const MAX_OUT_BYTES = 64 * 1024;
const STEP_LIMIT = 100;
const DONE_TTL_MS = 5 * 60 * 1000;
// Windows 的 os.tmpdir() 常是 8.3 短路径（C:\Users\WUMING~1\...），会被模型误认成"路径被重映射"。
// 这里先取真实长路径，让脚本栈里的临时脚本路径保持正常。
function realDir(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}
const RUN_DIR = path.join(realDir(os.tmpdir()), 'yba-script-runs');

function capText(text, max = MAX_OUT_BYTES) {
  const s = String(text || '');
  if (Buffer.byteLength(s, 'utf8') <= max) return s;
  const head = s.slice(0, Math.floor(max * 0.72));
  const tail = s.slice(-Math.floor(max * 0.2));
  return `${head}\n... [已截断，原长 ${Buffer.byteLength(s, 'utf8')} 字节] ...\n${tail}`;
}

function tailText(text, max = 1500) {
  const s = String(text || '');
  return s.length <= max ? s : s.slice(-max);
}

/** 生成带 yba SDK 的 CommonJS 包装脚本。用户脚本原样嵌入 async IIFE。 */
function buildWrapper({ script, port, token, scriptId, sessionId, workspace, workspaceEpoch }) {
  const meta = JSON.stringify({ port, token, scriptId, sessionId, workspace, workspaceEpoch });
  return `'use strict';
// 由元宝本地 Agent 注入的 yba SDK；用户脚本从下一行开始。
const http = require('node:http');
const __yba = ${meta};

function __ybaRequest(method, pathname, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const headers = {
      Authorization: 'Bearer ' + __yba.token,
      'X-YBA': '1',
      'X-YBA-Session': __yba.sessionId,
      'X-YBA-Script': __yba.scriptId,
    };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { host: '127.0.0.1', port: __yba.port, path: pathname, method, headers, timeout: 300000 },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          let parsed;
          try { parsed = JSON.parse(data); } catch {
            return reject(Object.assign(new Error('工具服务返回非 JSON（HTTP ' + res.statusCode + '）'), { code: 'BAD_RESPONSE' }));
          }
          resolve({ statusCode: res.statusCode, body: parsed });
        });
      },
    );
    req.on('timeout', () => req.destroy(Object.assign(new Error('yba.call 超时'), { code: 'EXEC_TIMEOUT' })));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function __ybaWaitExec(execId) {
  const deadline = Date.now() + 300000;
  for (;;) {
    if (Date.now() > deadline) {
      throw Object.assign(new Error('等待异步工具完成超时'), { code: 'EXEC_TIMEOUT' });
    }
    const r = await __ybaRequest('GET', '/executions/' + encodeURIComponent(execId) + '?wait=10');
    const body = r.body || {};
    if (body.state === 'done') return body.result;
    if (body.state === 'unknown' || body.state === 'aborted') {
      throw Object.assign(new Error('异步工具句柄已失效'), { code: 'EXEC_LOST' });
    }
    await new Promise((res) => setTimeout(res, 200));
  }
}

async function __ybaCall(name, args) {
  const r = await __ybaRequest('POST', '/exec', { name, args: args || {} });
  const body = r.body || {};
  if (body.status === 'ok') return body.data;
  if (body.status === 'running' && body.exec_id) {
    const done = await __ybaWaitExec(body.exec_id);
    if (done && done.status === 'ok') return done.data;
    const e = (done && done.error) || {};
    throw Object.assign(new Error(e.message || '工具执行失败'), { code: e.code || 'EXEC_FAILED', hint: e.hint });
  }
  if (body.status === 'pending_confirmation' || body.status === 'queued') {
    throw Object.assign(new Error('脚本内调用不应等待审批'), { code: 'SCRIPT_APPROVAL_UNEXPECTED' });
  }
  const e = body.error || {};
  throw Object.assign(new Error(e.message || ('HTTP ' + r.statusCode)), { code: e.code || 'EXEC_FAILED', hint: e.hint });
}

globalThis.yba = {
  call: __ybaCall,
  log: (...args) => console.log(...args),
  workspace: __yba.workspace,
};

(async () => {
${script}
})().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exitCode = 1;
});
`;
}

/** 从 stderr 提取一行可读错误（Nexus 的自愈式 traceback 简化版）。 */
function cleanTraceback(stderr, exitCode) {
  const lines = String(stderr || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const key = lines.find((l) =>
    /^(?:Uncaught\s+)?(?:Error|TypeError|ReferenceError|SyntaxError|RangeError|RuntimeError|Exception|ERR_[A-Z_]+|Command failed)/i.test(l),
  );
  if (key) return key.slice(0, 800);
  const last = lines[lines.length - 1];
  if (last) return last.slice(0, 800);
  return `脚本退出码 ${exitCode ?? 'null'}`;
}

export function createScriptRunner({ cfg, now = Date.now } = {}) {
  const jobs = new Map(); // exec_id -> job
  const byScriptId = new Map(); // script_id -> job
  const activeByKey = new Map(); // dedupe key -> exec_id
  let closed = false;

  // 启动时清理 24h 前的残留临时脚本。
  try {
    if (fs.existsSync(RUN_DIR)) {
      const cutoff = now() - 24 * 60 * 60 * 1000;
      for (const name of fs.readdirSync(RUN_DIR)) {
        const p = path.join(RUN_DIR, name);
        try {
          if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true });
        } catch {}
      }
    }
  } catch {}

  function waitersOf(execId) {
    const job = jobs.get(execId);
    return job ? job.waiters : null;
  }

  function wake(execId) {
    const job = jobs.get(execId);
    if (!job) return;
    for (const fn of [...job.waiters]) {
      try {
        fn();
      } catch {}
    }
    job.waiters.clear();
  }

  function finish(job, { timedOut = false, canceled = false, spawnError = null } = {}) {
    if (job.state === 'done') return;
    job.state = 'done';
    job.finishedAt = now();
    job.timedOut = timedOut || job.timedOut;
    job.canceled = canceled || job.canceled;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    try {
      if (job.scriptPath && fs.existsSync(job.scriptPath)) fs.unlinkSync(job.scriptPath);
    } catch {}
    if (job.dedupeKey) activeByKey.delete(job.dedupeKey);
    byScriptId.delete(job.scriptId);

    if (spawnError) {
      job.result = {
        status: 'denied',
        error: { code: 'SCRIPT_SPAWN_FAILED', message: `脚本进程启动失败：${spawnError.message || spawnError}` },
      };
    } else {
      const exitCode = Number.isInteger(job.exitCode) ? job.exitCode : null;
      const stderr = capText(job.stderr);
      const data = {
        exitCode,
        ok: exitCode === 0 && !job.timedOut && !job.canceled,
        stdout: capText(job.stdout),
        stderr,
        timedOut: Boolean(job.timedOut),
        canceled: Boolean(job.canceled),
        elapsedMs: job.finishedAt - job.startedAt,
        steps: job.steps.slice(-STEP_LIMIT),
        script_sha256: job.sha,
        cwd: job.cwd,
        workspace: job.workspace,
        exec_id: job.execId,
      };
      if (!data.ok) {
        data.error = {
          code: job.timedOut ? 'SCRIPT_TIMEOUT' : job.canceled ? 'SCRIPT_CANCELED' : 'SCRIPT_FAILED',
          message: job.timedOut
            ? `脚本超过 ${job.timeoutMs}ms 未完成，进程树已终止`
            : cleanTraceback(stderr, exitCode),
          hint:
            '用 console.log 输出中间变量；用 yba.call 调 list_files/grep_search 确认路径与 API。' +
            '若 stderr 含 ENOENT：脚本内相对路径以 cwd 为基准，不要用 __dirname（那是临时目录）；' +
            '若文件刚被改名/删除，先用 list_files 重新定位。这是脚本自身路径问题，不代表本机通道断开。',
        };
      }
      job.result = { status: 'ok', data };
    }
    wake(job.execId);
  }

  function killJob(job, reason) {
    if (!job || job.state === 'done') return;
    if (reason === 'timeout') job.timedOut = true;
    if (reason === 'cancel') job.canceled = true;
    try {
      killTreeSync(job.pid);
    } catch {}
    // taskkill 之后再兜底一次，防止极短命子进程竞态。
    setTimeout(() => {
      if (job.state !== 'done') {
        try {
          killTreeSync(job.pid);
        } catch {}
      }
    }, 1200).unref();
    setTimeout(() => {
      if (job.state !== 'done') finish(job, { timedOut: job.timedOut, canceled: job.canceled });
    }, 3500).unref();
  }

  function start({
    script,
    cwd,
    timeoutMs = 30000,
    sessionId = 'anon',
    workspace = '',
    workspaceEpoch = 1,
    dedupeKey = '',
    port = cfg?.port || 8765,
    token = cfg?.token || '',
  }) {
    if (closed) {
      const err = new Error('script runner 已关闭');
      err.code = 'INTERNAL';
      throw err;
    }
    if (dedupeKey && activeByKey.has(dedupeKey)) {
      const active = jobs.get(activeByKey.get(dedupeKey));
      if (active && active.state === 'running') {
        return { exec_id: active.execId, script_id: active.scriptId, startedAt: active.startedAt, deduped: true };
      }
      activeByKey.delete(dedupeKey);
    }

    const execId = `sc-${crypto.randomBytes(4).toString('hex')}`;
    const scriptId = `s-${crypto.randomBytes(5).toString('hex')}`;
    const sha = crypto.createHash('sha256').update(String(script)).digest('hex');
    fs.mkdirSync(RUN_DIR, { recursive: true });
    const scriptPath = path.join(RUN_DIR, `${execId}.cjs`);
    const wrapper = buildWrapper({ script, port, token, scriptId, sessionId, workspace, workspaceEpoch });

    const job = {
      execId,
      scriptId,
      sha,
      sessionId,
      workspace,
      workspaceEpoch,
      cwd,
      scriptPath,
      timeoutMs,
      dedupeKey,
      state: 'running',
      startedAt: now(),
      finishedAt: null,
      timedOut: false,
      canceled: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      steps: [],
      waiters: new Set(),
      child: null,
      pid: null,
      timer: null,
      result: null,
    };
    jobs.set(execId, job);
    byScriptId.set(scriptId, job);
    if (dedupeKey) activeByKey.set(dedupeKey, execId);

    try {
      fs.writeFileSync(scriptPath, wrapper, 'utf8');
      job.child = spawn(process.execPath, [scriptPath], {
        cwd: cwd || undefined,
        env: { ...process.env, YBA_PORT: String(port), YBA_SCRIPT_ID: scriptId, YBA_SESSION: sessionId },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      job.pid = job.child.pid;
      job.child.stdout.setEncoding('utf8');
      job.child.stderr.setEncoding('utf8');
      job.child.stdout.on('data', (chunk) => {
        job.stdout = capText(job.stdout + chunk, MAX_OUT_BYTES * 2);
      });
      job.child.stderr.on('data', (chunk) => {
        job.stderr = capText(job.stderr + chunk, MAX_OUT_BYTES * 2);
      });
      job.child.on('error', (err) => finish(job, { spawnError: err }));
      job.child.on('close', (code) => {
        job.exitCode = Number.isInteger(code) ? code : null;
        finish(job, {});
      });
    } catch (err) {
      finish(job, { spawnError: err });
      return { exec_id: execId, script_id: scriptId, startedAt: job.startedAt };
    }

    job.timer = setTimeout(() => killJob(job, 'timeout'), Math.max(1000, Number(timeoutMs) || 30000));
    job.timer.unref();
    return { exec_id: execId, script_id: scriptId, startedAt: job.startedAt, deduped: false };
  }

  /** 记录脚本内部一次 yba.call，供 /executions 实时进度使用。 */
  function recordStep(scriptId, step) {
    const job = byScriptId.get(String(scriptId || ''));
    if (!job || job.state === 'done') return false;
    job.steps.push({ ...step, at: now() });
    if (job.steps.length > STEP_LIMIT * 2) job.steps = job.steps.slice(-STEP_LIMIT);
    wake(job.execId);
    return true;
  }

  function activeJob(scriptId) {
    const job = byScriptId.get(String(scriptId || ''));
    return job && job.state === 'running' ? job : null;
  }

  async function getExecution(execId, waitMs = 0) {
    const job = jobs.get(execId);
    if (!job) return { state: 'unknown' };
    if (job.state === 'done') return { state: 'done', result: job.result };
    if (waitMs <= 0) {
      return {
        state: 'running',
        progress: {
          steps: job.steps.slice(-STEP_LIMIT),
          elapsedMs: now() - job.startedAt,
          stdoutTail: tailText(job.stdout),
        },
      };
    }
    return new Promise((resolve) => {
      let done = false;
      const progress = () => ({
        steps: job.steps.slice(-STEP_LIMIT),
        elapsedMs: now() - job.startedAt,
        stdoutTail: tailText(job.stdout),
      });
      const finishWait = (val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        job.waiters.delete(onWake);
        resolve(val);
      };
      const onWake = () => {
        if (job.state === 'done') finishWait({ state: 'done', result: job.result });
        else finishWait({ state: 'running', progress: progress() });
      };
      const timer = setTimeout(() => finishWait({ state: 'running', progress: progress() }), Math.min(Math.max(waitMs, 200), 5000));
      job.waiters.add(onWake);
      if (job.state === 'done') onWake();
    });
  }

  function cancel(execId) {
    const job = jobs.get(execId);
    if (!job || job.state === 'done') return false;
    job.canceled = true;
    killJob(job, 'cancel');
    return true;
  }

  function cancelAll(sessionId = '') {
    let n = 0;
    for (const job of jobs.values()) {
      if (job.state !== 'running') continue;
      if (sessionId && job.sessionId !== sessionId) continue;
      job.canceled = true;
      killJob(job, 'cancel');
      n++;
    }
    return n;
  }

  function cleanupAll() {
    closed = true;
    for (const job of jobs.values()) {
      if (job.state === 'running') {
        job.canceled = true;
        try {
          killTreeSync(job.pid);
        } catch {}
      }
      try {
        if (job.scriptPath && fs.existsSync(job.scriptPath)) fs.unlinkSync(job.scriptPath);
      } catch {}
    }
  }

  const sweepTimer = setInterval(() => {
    const t = now();
    for (const [id, job] of jobs) {
      if (job.state === 'running' && t - job.startedAt > job.timeoutMs + 60000) {
        killJob(job, 'timeout');
      }
      if (job.state === 'done' && t - (job.finishedAt || t) > DONE_TTL_MS) jobs.delete(id);
    }
  }, 30000);
  sweepTimer.unref();

  return {
    start,
    recordStep,
    activeJob,
    getExecution,
    cancel,
    cancelAll,
    cleanupAll,
    list: () => [...jobs.values()].map((j) => ({ exec_id: j.execId, state: j.state, steps: j.steps.length })),
    close() {
      clearInterval(sweepTimer);
      cleanupAll();
    },
  };
}
