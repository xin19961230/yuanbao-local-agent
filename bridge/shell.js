// 受控 Shell 执行引擎：PowerShell -EncodedCommand / cmd 临时脚本包装、两阶段异步执行、同步进程树清理、后台任务管理。
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ToolError } from './tools/common.js';

const ENV_ALLOW = [
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC',
  'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData',
  'NODE_PATH', 'NVM_HOME', 'NVM_SYMLINK', 'CARGO_HOME', 'RUSTUP_HOME', 'GOPATH', 'GOROOT', 'PYTHONPATH',
];

const MAX_TEMP_LOG_BYTES = 10 * 1024 * 1024;
const MAX_BG_RING_BYTES = 256 * 1024;
const LEASE_MS = 15000;
const EXEC_RESULT_TTL_MS = 60 * 60 * 1000;

function safeEnv() {
  const env = {};
  for (const k of ENV_ALLOW) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  env.GIT_PAGER = 'cat';
  env.GIT_TERMINAL_PROMPT = '0';
  env.CI = 'true';
  env.NO_COLOR = '1';
  return env;
}

function encodePsUtf16(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function headTailText(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, truncated: false };
  const headCap = Math.floor(maxBytes * 0.25);
  const tailCap = Math.max(0, maxBytes - headCap - 80);
  const head = buf.subarray(0, headCap).toString('utf8');
  const tail = buf.subarray(buf.length - tailCap).toString('utf8');
  return {
    text: `${head}\n\n... [已省略 ${buf.length - headCap - tailCap} 字节，可用 shell_job(action:"logs") 查看完整输出] ...\n\n${tail}`,
    truncated: true,
  };
}

export function killTreeSync(pid) {
  if (!pid) return;
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 5000,
    });
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
}

export function createShellManager({ cfg, now = Date.now } = {}) {
  const bridgeSessionId = `s-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const logRoot = path.join(os.tmpdir(), 'yba-logs');
  const sessionLogDir = path.join(logRoot, bridgeSessionId);

  // 启动时顺手清理超过 24h 的旧日志目录
  try {
    if (fs.existsSync(logRoot)) {
      const cutoff = now() - 24 * 60 * 60 * 1000;
      for (const name of fs.readdirSync(logRoot)) {
        const p = path.join(logRoot, name);
        try {
          const st = fs.statSync(p);
          if (st.isDirectory() && st.mtimeMs < cutoff) {
            fs.rmSync(p, { recursive: true, force: true });
          }
        } catch {}
      }
    }
  } catch {}

  const foreground = new Map(); // exec_id -> entry
  const background = new Map(); // job_id -> entry
  const cmdLogs = new Map(); // log_id -> { file, bytes, createdAt }
  const waiterSet = new Map(); // exec_id -> Set<fn>

  function wake(execId) {
    const set = waiterSet.get(execId);
    if (!set) return;
    for (const fn of [...set]) fn();
  }

  function writeTempLog(prefix, text) {
    fs.mkdirSync(sessionLogDir, { recursive: true });
    const logId = `${prefix}-${crypto.randomBytes(4).toString('hex')}`;
    const file = path.join(sessionLogDir, `${logId}.log`);
    let buf = Buffer.from(text, 'utf8');
    if (buf.length > MAX_TEMP_LOG_BYTES) {
      buf = buf.subarray(buf.length - MAX_TEMP_LOG_BYTES);
    }
    fs.writeFileSync(file, buf);
    cmdLogs.set(logId, { file, bytes: buf.length, createdAt: now() });
    return { logId, file, bytes: buf.length };
  }

  function spawnWrapped({ command, cwd, shell = 'powershell', l0Argv = null }) {
    let file;
    let args;
    let tempScript = null;

    if (l0Argv) {
      file = l0Argv.exe;
      args = l0Argv.args;
    } else if (shell === 'cmd') {
      fs.mkdirSync(sessionLogDir, { recursive: true });
      tempScript = path.join(sessionLogDir, `run-${crypto.randomBytes(4).toString('hex')}.cmd`);
      fs.writeFileSync(tempScript, `@echo off\r\nchcp 65001 >nul\r\n${command}\r\n`, 'utf8');
      file = process.env.COMSPEC || 'cmd.exe';
      args = ['/d', '/c', tempScript];
    } else {
      const wrapped = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8;\n${command}`;
      file = cfg?.shell?.powershellBin || 'powershell.exe';
      args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodePsUtf16(wrapped)];
    }

    const child = spawn(file, args, {
      cwd: cwd || undefined,
      env: safeEnv(),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const cleanupScript = () => {
      if (tempScript) {
        try {
          fs.unlinkSync(tempScript);
        } catch {}
        tempScript = null;
      }
    };

    return { child, cleanupScript };
  }

  function sweep() {
    const t = now();
    for (const [id, item] of foreground) {
      if (item.state === 'running' && t - item.lastSeen > LEASE_MS) {
        item.canceled = true;
        item.state = 'done';
        killTreeSync(item.pid);
        try {
          item.child.stdout?.destroy();
          item.child.stderr?.destroy();
        } catch {}
        item.cleanupScript();
        item.result = {
          status: 'denied',
          error: { code: 'CANCELED', message: '客户端断连超租约，已中止前台命令' },
        };
        item.finishedAt = t;
        wake(id);
      } else if (item.state === 'done' && t - (item.finishedAt || t) > EXEC_RESULT_TTL_MS) {
        foreground.delete(id);
      }
    }
    const bgTtl = cfg?.shell?.maxBackgroundTtlMs || 1800000;
    for (const [, job] of background) {
      if (job.running && t - job.startedAt > bgTtl) {
        job.running = false;
        job.killedReason = 'TTL_EXPIRED';
        killTreeSync(job.pid);
      }
    }
  }

  const scanTimer = setInterval(sweep, 1000);
  scanTimer.unref();

  /**
   * 前台执行：等待 fastWaitMs（默认 2s），快速完成直接返回结果；超时则返回 exec_id 异步句柄。
   */
  async function runForeground({ command, cwd, shell = 'powershell', timeoutMs = 60000, l0Argv = null }) {
    const maxCap = cfg?.shell?.maxTimeoutMs || 300000;
    const effectiveTimeout = Math.min(Math.max(Number(timeoutMs) || cfg?.shell?.defaultTimeoutMs || 60000, 1000), maxCap);
    const fastWaitMs = Math.min(cfg?.shell?.fastWaitMs ?? 2000, effectiveTimeout);
    const execId = `e-${crypto.randomBytes(4).toString('hex')}`;
    const maxOut = cfg?.limits?.maxCmdOutputBytes || 65536;

    let spawned;
    try {
      spawned = spawnWrapped({ command, cwd, shell, l0Argv });
    } catch (err) {
      throw new ToolError('CMD_DENIED', `命令启动失败：${err.message}`);
    }

    const { child, cleanupScript } = spawned;
    let rawOut = '';
    let rawErr = '';
    let totalBytes = 0;

    const appendCap = (cur, chunk) => {
      const s = chunk.toString('utf8');
      totalBytes += chunk.length;
      if (Buffer.byteLength(cur, 'utf8') >= MAX_TEMP_LOG_BYTES) return cur;
      return cur + s;
    };

    child.stdout.on('data', (c) => {
      rawOut = appendCap(rawOut, c);
    });
    child.stderr.on('data', (c) => {
      rawErr = appendCap(rawErr, c);
    });

    const entry = {
      exec_id: execId,
      pid: child.pid,
      child,
      cleanupScript,
      state: 'running',
      startedAt: now(),
      lastSeen: now(),
      finishedAt: null,
      result: null,
      canceled: false,
      timedOut: false,
    };
    foreground.set(execId, entry);

    const buildOk = ({ exitCode, timeout = false }) => {
      const combined = rawErr ? `${rawOut}${rawOut ? '\n' : ''}[stderr]\n${rawErr}` : rawOut;
      const outHT = headTailText(rawOut, Math.floor(maxOut * 0.75));
      const errHT = headTailText(rawErr, Math.floor(maxOut * 0.25));
      let log_id;
      if (outHT.truncated || errHT.truncated) {
        const logged = writeTempLog('cmd', combined);
        log_id = logged.logId;
      }
      return {
        status: 'ok',
        data: {
          exitCode,
          stdout: outHT.text,
          stderr: errHT.text,
          truncated: outHT.truncated || errHT.truncated,
          log_id,
          timeout: timeout || undefined,
          ms: now() - entry.startedAt,
        },
      };
    };

    const timer = setTimeout(() => {
      entry.timedOut = true;
      killTreeSync(child.pid);
      try {
        child.stdout.destroy();
        child.stderr.destroy();
      } catch {}
      const res = buildOk({ exitCode: null, timeout: true });
      finalize({
        status: 'denied',
        error: {
          code: 'TIMEOUT',
          message: `命令执行超时（${effectiveTimeout}ms）`,
          hint: res.data.log_id ? `完整截获输出见 log_id=${res.data.log_id}` : undefined,
        },
        data: res.data,
      });
    }, effectiveTimeout);
    timer.unref();

    let resolveDone = null;
    const finalize = (payload) => {
      if (entry.state === 'done') return;
      clearTimeout(timer);
      cleanupScript();
      entry.state = 'done';
      entry.finishedAt = now();
      entry.result = payload;
      wake(execId);
      if (resolveDone) resolveDone(payload);
    };

    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
      child.on('error', (err) => {
        finalize({ status: 'denied', error: { code: 'CMD_DENIED', message: `命令启动失败：${err.message}` } });
      });
      child.on('close', (code) => {
        if (entry.canceled || entry.timedOut) return;
        finalize(buildOk({ exitCode: code, timeout: false }));
      });
    });

    if (fastWaitMs <= 0) {
      return { done: false, exec_id: execId, startedAt: entry.startedAt };
    }

    // 若 fastWaitMs 接近 effectiveTimeout（如测试超时），给超时回调与 child close 留足收尾窗口
    const raceWaitMs = fastWaitMs >= effectiveTimeout ? effectiveTimeout + 2000 : fastWaitMs;
    const fast = await Promise.race([
      donePromise.then((r) => ({ done: true, result: r })),
      new Promise((r) => setTimeout(() => r({ done: false }), raceWaitMs).unref()),
    ]);

    if (fast.done) {
      return fast;
    }
    return { done: false, exec_id: execId, startedAt: entry.startedAt };
  }

  async function getExecution(execId, waitMs = 10000, { signal } = {}) {
    const item = foreground.get(execId);
    if (!item) return { state: 'unknown' };
    item.lastSeen = now();
    if (item.state === 'done') return { state: 'done', result: item.result };
    if (waitMs <= 0) return { state: 'running' };

    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = (val) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        const set = waiterSet.get(execId);
        if (set) {
          set.delete(onWake);
          if (set.size === 0) waiterSet.delete(execId);
        }
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(val);
      };
      const onWake = () => {
        const cur = foreground.get(execId);
        if (!cur) return done({ state: 'unknown' });
        if (cur.state === 'done') return done({ state: 'done', result: cur.result });
      };
      const onAbort = () => done({ state: 'aborted' });

      if (signal && signal.aborted) return onAbort();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      let set = waiterSet.get(execId);
      if (!set) {
        set = new Set();
        waiterSet.set(execId, set);
      }
      set.add(onWake);

      timer = setTimeout(() => {
        const cur = foreground.get(execId);
        if (cur && cur.state === 'running' && (!signal || !signal.aborted)) {
          cur.lastSeen = now();
        }
        done(cur && cur.state === 'done' ? { state: 'done', result: cur.result } : { state: 'running' });
      }, waitMs);
      timer.unref();
    });
  }

  function runBackground({ command, cwd, shell = 'powershell' }) {
    const alive = [...background.values()].filter((j) => j.running).length;
    const maxBg = cfg?.shell?.maxBackgroundJobs || 4;
    if (alive >= maxBg) {
      throw new ToolError('BUSY', `后台任务已达上限（${maxBg}），请先使用 shell_job(kill) 清理`);
    }
    const jobId = `j-${crypto.randomBytes(3).toString('hex')}`;
    const { child, cleanupScript } = spawnWrapped({ command, cwd, shell });
    const job = {
      job_id: jobId,
      pid: child.pid,
      command,
      cwd,
      running: true,
      exitCode: null,
      startedAt: now(),
      finishedAt: null,
      ring: '',
      ringBytes: 0,
      killedReason: null,
    };

    const pushLog = (prefix, chunk) => {
      const s = prefix ? `${prefix}${chunk.toString('utf8')}` : chunk.toString('utf8');
      job.ring += s;
      job.ringBytes = Buffer.byteLength(job.ring, 'utf8');
      if (job.ringBytes > MAX_BG_RING_BYTES) {
        const cut = Buffer.from(job.ring, 'utf8').subarray(-MAX_BG_RING_BYTES).toString('utf8');
        job.ring = cut;
        job.ringBytes = MAX_BG_RING_BYTES;
      }
    };
    child.stdout.on('data', (c) => pushLog('', c));
    child.stderr.on('data', (c) => pushLog('[stderr] ', c));
    child.on('close', (code) => {
      cleanupScript();
      job.running = false;
      job.exitCode = code;
      job.finishedAt = now();
    });
    child.on('error', (err) => {
      cleanupScript();
      job.running = false;
      pushLog('[error] ', Buffer.from(err.message));
      job.finishedAt = now();
    });

    background.set(jobId, job);
    return {
      job_id: jobId,
      pid: child.pid,
      running: true,
      cwd,
    };
  }

  function jobStatus(jobId) {
    const job = background.get(jobId);
    if (!job) throw new ToolError('NOT_FOUND', `找不到后台任务：${jobId}`);
    return {
      job_id: job.job_id,
      pid: job.pid,
      running: job.running,
      exitCode: job.exitCode,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      killedReason: job.killedReason,
      logBytes: job.ringBytes,
    };
  }

  function jobLogs(jobId, { tail_lines = 80, offset, limit } = {}) {
    if (cmdLogs.has(jobId)) {
      const entry = cmdLogs.get(jobId);
      if (!fs.existsSync(entry.file)) throw new ToolError('NOT_FOUND', `日志文件已清理：${jobId}`);
      const full = fs.readFileSync(entry.file, 'utf8');
      if (typeof offset === 'number' || typeof limit === 'number') {
        const start = Math.max(Number(offset) || 0, 0);
        const cap = Math.min(Math.max(Number(limit) || 4000, 1), 16000);
        const text = full.slice(start, start + cap);
        const truncated = start + text.length < full.length;
        return {
          job_id: jobId,
          source: 'cmd_log',
          text,
          offset: start,
          total_chars: full.length,
          truncated,
          more: truncated,
          next: truncated ? { offset: start + text.length } : undefined,
        };
      }
      const lines = full.split(/\r?\n/);
      const n = Math.min(Math.max(Number(tail_lines) || 80, 1), 500);
      const sliced = lines.slice(-n);
      return { job_id: jobId, source: 'cmd_log', text: sliced.join('\n'), lines: sliced.length, total_lines: lines.length };
    }

    const job = background.get(jobId);
    if (!job) throw new ToolError('NOT_FOUND', `找不到任务或日志：${jobId}`);
    if (typeof offset === 'number' || typeof limit === 'number') {
      const start = Math.max(Number(offset) || 0, 0);
      const cap = Math.min(Math.max(Number(limit) || 4000, 1), 16000);
      const text = job.ring.slice(start, start + cap);
      const truncated = start + text.length < job.ring.length;
      return {
        job_id: jobId,
        source: 'background',
        running: job.running,
        text,
        offset: start,
        total_chars: job.ring.length,
        truncated,
        more: truncated,
        next: truncated ? { offset: start + text.length } : undefined,
      };
    }
    const lines = job.ring.split(/\r?\n/);
    const n = Math.min(Math.max(Number(tail_lines) || 80, 1), 500);
    const sliced = lines.slice(-n);
    return {
      job_id: jobId,
      source: 'background',
      running: job.running,
      exitCode: job.exitCode,
      text: sliced.join('\n'),
      lines: sliced.length,
      total_lines: lines.length,
    };
  }

  function jobKill(jobId) {
    const job = background.get(jobId);
    if (!job) throw new ToolError('NOT_FOUND', `找不到后台任务：${jobId}`);
    if (job.running) {
      job.running = false;
      job.killedReason = 'USER_KILLED';
      job.finishedAt = now();
      killTreeSync(job.pid);
    }
    return { job_id: jobId, killed: true, running: false };
  }

  function cancelForegroundAll() {
    let count = 0;
    for (const [id, item] of foreground) {
      if (item.state === 'running') {
        item.canceled = true;
        item.state = 'done';
        killTreeSync(item.pid);
        try {
          item.child.stdout?.destroy();
          item.child.stderr?.destroy();
        } catch {}
        item.cleanupScript();
        item.result = { status: 'denied', error: { code: 'CANCELED', message: '用户已取消前台命令' } };
        item.finishedAt = now();
        wake(id);
        count++;
      }
    }
    return count;
  }

  function listBackground() {
    return [...background.values()].map((j) => ({
      job_id: j.job_id,
      pid: j.pid,
      command: j.command,
      running: j.running,
      exitCode: j.exitCode,
      startedAt: j.startedAt,
    }));
  }

  function cleanupAll() {
    clearInterval(scanTimer);
    cancelForegroundAll();
    for (const job of background.values()) {
      if (job.running) {
        job.running = false;
        job.killedReason = 'SHUTDOWN';
        killTreeSync(job.pid);
      }
    }
    try {
      fs.rmSync(sessionLogDir, { recursive: true, force: true });
    } catch {}
  }

  return {
    runForeground,
    getExecution,
    runBackground,
    jobStatus,
    jobLogs,
    jobKill,
    listBackground,
    cancelForegroundAll,
    cleanupAll,
  };
}
