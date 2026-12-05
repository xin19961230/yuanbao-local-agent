// 会话存储：每个 run 一个 state.json + events.jsonl；单写者、原子写、可恢复。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from '../config.js';

function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function rand(n = 4) {
  return crypto.randomBytes(n).toString('hex');
}

function atomicWriteJson(file, obj) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${rand(3)}`;
  const body = JSON.stringify(obj, null, 2);
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, body, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
  } catch {}
  fs.renameSync(tmp, file);
}

function readJsonSafe(file) {
  for (const f of [file, `${file}.bak`]) {
    try {
      return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {}
  }
  return null;
}

function appendEvent(file, ev) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = `${JSON.stringify(ev)}\n`;
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, line, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function lastSeqOf(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.trim().split(/\r?\n/).filter(Boolean);
    if (!lines.length) return 0;
    const last = JSON.parse(lines[lines.length - 1]);
    return Number(last.seq) || 0;
  } catch {
    return 0;
  }
}

export function createSessionStore({ baseDir = path.join(homeDir(), 'sessions'), now = Date.now } = {}) {
  const runs = new Map();
  const queues = new Map();
  const seqs = new Map();

  function runDir(run) {
    return path.join(baseDir, run.agentSessionId || 'default', 'runs', run.runId);
  }

  function stateFile(run) {
    return path.join(runDir(run), 'state.json');
  }

  function eventsFile(run) {
    return path.join(runDir(run), 'events.jsonl');
  }

  function spoolDir(run) {
    return path.join(runDir(run), 'spool');
  }

  function checkpointDir(run) {
    return path.join(runDir(run), 'checkpoints');
  }

  function persist(run) {
    atomicWriteJson(stateFile(run), run);
  }

  function loadAll() {
    let sessions = [];
    try {
      sessions = fs.readdirSync(baseDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return [];
    }
    for (const sid of sessions) {
      const dir = path.join(baseDir, sid, 'runs');
      let ids = [];
      try {
        ids = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
      } catch {
        continue;
      }
      for (const id of ids) {
        const run = readJsonSafe(path.join(dir, id, 'state.json'));
        if (!run || !run.runId) continue;
        runs.set(run.runId, run);
        seqs.set(run.runId, lastSeqOf(path.join(dir, id, 'events.jsonl')));
      }
    }
    return [...runs.values()];
  }

  function createRun({
    agentSessionId,
    sessionId,
    driverId = '',
    conversationKey = '',
    chatEpoch = 1,
    goal,
    mode = 'default',
    workspace = '',
    workspaceEpoch = 1,
    maxSteps = 40,
    nonce = rand(6),
  }) {
    const id = `r_${stamp()}_${rand(2)}`;
    const t = new Date(now()).toISOString();
    const run = {
      runId: id,
      agentSessionId: agentSessionId || `as_${rand(4)}`,
      sessionId: sessionId || 'anon',
      driverId,
      conversationKey,
      chatEpoch,
      goal: String(goal || ''),
      status: 'running',
      mode,
      workspace,
      workspaceEpoch,
      step: 0,
      maxSteps,
      nonce,
      revision: 0,
      createdAt: t,
      updatedAt: t,
      startedAt: now(),
      endedAt: null,
      abortedAtStep: null,
      plan: null,
      todos: [],
      files: [],
      inflight: null,
      lastCompleted: null,
      ledger: { turns: [], older: [], chatChars: 0, totalChars: 0 },
      lastError: null,
      pendingQuestion: null,
      pendingApproval: null,
      steerQueue: [],
      budget: {},
      stats: { toolCalls: 0, failures: 0, compactions: 0, handovers: 0, recoveredInflight: 0 },
      flags: { forceRefresh: false },
    };
    runs.set(id, run);
    seqs.set(id, 0);
    persist(run);
    return run;
  }

  function get(runId) {
    return runs.get(runId) || null;
  }

  function list({ agentSessionId, limit = 20 } = {}) {
    return [...runs.values()]
      .filter((r) => !agentSessionId || r.agentSessionId === agentSessionId)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, Math.max(1, Math.min(Number(limit) || 20, 100)));
  }

  /** 单写者更新：同一 run 的写入串行化，mutator 返回 patch。 */
  function update(runId, mutator) {
    const prev = queues.get(runId) || Promise.resolve();
    const next = prev.then(async () => {
      const run = runs.get(runId);
      if (!run) throw new Error(`run 不存在：${runId}`);
      const patch = await mutator(run);
      if (patch && typeof patch === 'object') Object.assign(run, patch);
      run.revision = Number(run.revision || 0) + 1;
      run.updatedAt = new Date(now()).toISOString();
      persist(run);
      return run;
    });
    queues.set(runId, next.catch(() => {}));
    return next;
  }

  function appendEvent(runId, type, payload = {}) {
    const run = runs.get(runId);
    if (!run) throw new Error(`run 不存在：${runId}`);
    const seq = (seqs.get(runId) || 0) + 1;
    seqs.set(runId, seq);
    appendEventFile(eventsFile(run), {
      seq,
      ts: new Date(now()).toISOString(),
      type,
      runId,
      ...payload,
    });
    return seq;
  }

  function events(runId, { afterSeq = 0, limit = 200 } = {}) {
    const run = runs.get(runId);
    if (!run) return [];
    try {
      const text = fs.readFileSync(eventsFile(run), 'utf8');
      return text
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter((e) => e && Number(e.seq) > Number(afterSeq || 0))
        .slice(0, Math.max(1, Math.min(Number(limit) || 200, 1000)));
    } catch {
      return [];
    }
  }

  function writeSpool(runId, text) {
    const run = runs.get(runId);
    if (!run) throw new Error(`run 不存在：${runId}`);
    const id = `res_${rand(4)}`;
    const dir = spoolDir(run);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.txt`);
    fs.writeFileSync(file, String(text), 'utf8');
    try {
      fs.chmodSync(file, 0o600);
    } catch {}
    return id;
  }

  function readSpool(runId, resultId, offset = 0, limit = 8000) {
    const run = runs.get(runId);
    if (!run) return null;
    if (!/^res_[a-f0-9]{8}$/i.test(String(resultId || ''))) return null;
    const file = path.join(spoolDir(run), `${resultId}.txt`);
    try {
      const text = fs.readFileSync(file, 'utf8');
      const off = Math.max(0, Number(offset) || 0);
      const lim = Math.max(1, Math.min(Number(limit) || 8000, 8000));
      const content = text.slice(off, off + lim);
      return {
        result_id: resultId,
        content,
        offset: off,
        next: off + content.length < text.length ? off + content.length : undefined,
        total: text.length,
        truncated: off + content.length < text.length,
      };
    } catch {
      return null;
    }
  }

  function saveCheckpoint(runId, checkpoint) {
    const run = runs.get(runId);
    if (!run) throw new Error(`run 不存在：${runId}`);
    const dir = checkpointDir(run);
    fs.mkdirSync(dir, { recursive: true });
    atomicWriteJson(path.join(dir, `${checkpoint.checkpointId}.json`), checkpoint);
  }

  function getCheckpoint(runId, checkpointId) {
    const run = runs.get(runId);
    if (!run) return null;
    return readJsonSafe(path.join(checkpointDir(run), `${checkpointId}.json`));
  }

  function listCheckpoints(runId) {
    const run = runs.get(runId);
    if (!run) return [];
    try {
      return fs
        .readdirSync(checkpointDir(run))
        .filter((f) => f.endsWith('.json'))
        .map((f) => readJsonSafe(path.join(checkpointDir(run), f)))
        .filter(Boolean)
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    } catch {
      return [];
    }
  }

  function runDirOf(runId) {
    const run = runs.get(runId);
    return run ? runDir(run) : '';
  }

  return {
    baseDir,
    loadAll,
    createRun,
    get,
    list,
    update,
    appendEvent,
    events,
    writeSpool,
    readSpool,
    saveCheckpoint,
    getCheckpoint,
    listCheckpoints,
    runDirOf,
    _runs: runs,
  };
}

function appendEventFile(file, ev) {
  appendEvent(file, ev);
}
