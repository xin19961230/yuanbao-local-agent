// HTTP 层：Host/Bearer/Origin/X-YBA 校验 → 数据面/控制面双通道限流并发隔离 → singleflight 幂等 → 路由。
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ToolError } from './tools/common.js';
import { configPath, saveConfig } from './config.js';

const execFileP = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'));
const UI_DIR = path.join(HERE, 'ui');

function pathInside(root, target) {
  const norm = (p) => {
    let abs = path.resolve(String(p || ''));
    try {
      abs = fs.realpathSync.native(abs);
    } catch {}
    return abs.replace(/[\\/]+$/, '').toLowerCase();
  };
  const r = norm(root);
  const t = norm(target);
  return Boolean(r) && (t === r || t.startsWith(`${r}${path.sep}`));
}

function canonicalKey(p) {
  let abs = path.resolve(String(p || ''));
  try {
    abs = fs.realpathSync.native(abs);
  } catch {}
  return abs.replace(/[\\/]+$/, '').toLowerCase();
}

function persistWorkspaceSelection(cfg, activePath, addFavorite) {
  let disk;
  try {
    disk = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch {
    disk = { ...cfg };
  }
  disk.token = disk.token || cfg.token;
  disk.port = disk.port || cfg.port;
  disk.defaultWorkspace = activePath;
  let favoriteAdded = false;
  if (addFavorite) {
    const list = Array.isArray(disk.workspaces) ? disk.workspaces : [];
    const exists = list.some((w) => canonicalKey(w && w.path ? w.path : '') === canonicalKey(activePath));
    if (!exists) {
      list.push({ name: path.basename(activePath) || activePath, path: activePath });
      favoriteAdded = true;
    }
    disk.workspaces = list;
  }
  saveConfig(disk);
  return { favoriteAdded };
}

function encodePowerShell(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function serveUi(res, p) {
  const file = p === '/' ? 'index.html' : p.replace(/^\/ui\//, '');
  if (!['index.html', 'app.js', 'style.css'].includes(file)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }
  let body;
  try {
    body = fs.readFileSync(path.join(UI_DIR, file));
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('missing ui asset');
    return;
  }
  const type = file.endsWith('.html') ? 'text/html; charset=utf-8' : file.endsWith('.js') ? 'application/javascript; charset=utf-8' : 'text/css; charset=utf-8';
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function tokenEquals(given, expected) {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > max) {
        const err = new Error('请求体过大');
        err.code = 'BAD_REQUEST';
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseWaitSeconds(raw, defaultSec = 10) {
  if (raw === null || raw === '') return defaultSec;
  const n = Number(raw);
  if (!Number.isFinite(n)) return defaultSec;
  return Math.min(Math.max(Math.floor(n), 0), 20);
}

async function readJsonOr(res, req, maxBody) {
  try {
    return JSON.parse(await readBody(req, maxBody));
  } catch {
    sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: '请求体不是合法 JSON' } });
    return null;
  }
}

function agentStatus(code) {
  if (!code) return 500;
  if (code === 'NOT_FOUND') return 404;
  if (['MODE_DENIED', 'MODE_IMMUTABLE', 'RUN_BINDING_MISMATCH'].includes(code)) return 403;
  if (['RUN_ACTIVE', 'RUN_QUEUE_FULL', 'DRIVER_BUSY', 'STATE_CHANGED'].includes(code)) return 409;
  if (['BAD_REQUEST', 'BAD_ARGS', 'NO_DRIVER', 'DRIVER_DEGRADED'].includes(code)) return 400;
  return 500;
}

function isDataPlaneRoute(method, p) {
  if (method === 'POST' && p === '/exec') return true;
  if (method === 'GET' && /^\/approvals\/[A-Za-z0-9-]+$/.test(p)) return true;
  if (method === 'GET' && /^\/executions\/[A-Za-z0-9-]+$/.test(p)) return true;
  return false;
}

export function createServer({
  cfg,
  executor,
  approval,
  workspace,
  risk,
  snapshots,
  shell,
  scriptRunner = null,
  guardrail = null,
  tools,
  audit,
  store,
  hub,
  orchestrator,
  allowedHosts,
} = {}) {
  const maxBody = cfg.limits.maxRequestBodyBytes;
  const windowMs = 60000;
  const dataHits = [];
  const ctrlHits = [];
  let dataInflight = 0;

  const hostsOf = typeof allowedHosts === 'function' ? allowedHosts : () => allowedHosts;
  const idem = new Map(); // body.id -> { argsHash, promise, body, at }
  const IDEM_TTL = 60000;

  function hashArgs(body) {
    return crypto
      .createHash('sha256')
      .update(JSON.stringify({ name: body.name, args: body.args || {} }))
      .digest('hex');
  }

  function sweepIdem() {
    const t = Date.now();
    for (const [k, v] of idem) {
      if (!v.promise && t - v.at > IDEM_TTL) idem.delete(k);
    }
  }

  function rateLimited(hits, limit) {
    const t = Date.now();
    while (hits.length && t - hits[0] > windowMs) hits.shift();
    if (hits.length >= limit) return true;
    hits.push(t);
    return false;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const hosts = new Set((hostsOf() || [`127.0.0.1:${cfg.port}`, `localhost:${cfg.port}`]).map((h) => String(h).toLowerCase()));
      if (!hosts.has(String(req.headers.host || '').toLowerCase())) {
        return sendJson(res, 403, { error: { code: 'BAD_HOST', message: `非法 Host：${req.headers.host}` } });
      }

      const url = new URL(req.url, 'http://127.0.0.1');
      const p = url.pathname;
      if (req.method === 'GET' && (p === '/' || p.startsWith('/ui/'))) {
        return serveUi(res, p);
      }
      const isDataPlane = isDataPlaneRoute(req.method, p);

      if (isDataPlane) {
        if (rateLimited(dataHits, cfg.limits.rateLimitPerMinute)) {
          return sendJson(res, 429, { error: { code: 'RATE_LIMITED', message: '请求过于频繁' } });
        }
        if (dataInflight >= cfg.limits.maxInflight) {
          return sendJson(res, 503, { error: { code: 'BUSY', message: '并发已满' } });
        }
      } else {
        if (rateLimited(ctrlHits, cfg.limits.controlRateLimitPerMinute || 300)) {
          return sendJson(res, 429, { error: { code: 'RATE_LIMITED', message: '控制面请求过于频繁' } });
        }
      }

      const auth = String(req.headers.authorization || '');
      const m = /^Bearer (.+)$/.exec(auth);
      if (!m || !tokenEquals(m[1], cfg.token)) {
        return sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: '缺少或错误的 token' } });
      }

      const origin = req.headers.origin;
      if (origin !== undefined) {
        const okExt = cfg.allowExtensionOrigins && /^chrome-extension:\/\/[a-z]{32,}$/i.test(origin);
        const sameHost = (() => {
          const m = /^http:\/\/(127\.0\.0\.1|localhost):(\d+)$/i.exec(String(origin));
          if (!m) return false;
          return hosts.has(`${m[1].toLowerCase()}:${m[2]}`);
        })();
        if (!okExt && !sameHost) {
          return sendJson(res, 403, { error: { code: 'FORBIDDEN_ORIGIN', message: `拒绝的 Origin：${origin}` } });
        }
      }
      if (String(req.headers['x-yba'] || '') !== '1') {
        return sendJson(res, 403, { error: { code: 'FORBIDDEN_ORIGIN', message: '缺少 X-YBA 头' } });
      }

      const sessionId = typeof req.headers['x-yba-session'] === 'string' && req.headers['x-yba-session'].trim()
        ? req.headers['x-yba-session'].trim().slice(0, 64)
        : 'anon';

      if (isDataPlane) dataInflight++;
      try {
        if (req.method === 'GET' && p === '/health') {
          return sendJson(res, 200, {
            ok: true,
            version: pkg.version,
            mode: 'extension-only',
            requiresToken: true,
            tools: tools.size,
            toolsCount: tools.size,
            toolsVersion: 4,
            features: { driver: true, runtime: true, dashboard: Boolean(cfg.dashboard?.enabled !== false), toolsVersion: 4 },
            activeWorkspace: workspace ? workspace.activeWorkspace : '',
            workspaceEpoch: workspace ? workspace.workspaceEpoch : 1,
            riskMode: risk ? risk.getMode() : 'full',
            pendingCount: approval.pending().length,
            activeRuns: orchestrator ? orchestrator.activeCount() : 0,
          });
        }

        if (req.method === 'GET' && p === '/tools') {
          return sendJson(res, 200, {
            toolsVersion: 4,
            tools: [...tools.values()].map((t) => ({
              name: t.name,
              description: t.description,
              risk: t.risk,
              params: t.params,
              schema: t.schema,
              capabilities: t.capabilities,
              digestHint: t.digestHint,
              orchestrationOnly: Boolean(t.orchestrationOnly),
              annotations: t.annotations || null,
            })),
            workspace: workspace
              ? {
                  activeWorkspace: workspace.activeWorkspace,
                  workspaceEpoch: workspace.workspaceEpoch,
                  git: workspace.gitSummary(),
                  treeSummary: workspace.treeSummary(),
                }
              : undefined,
          });
        }

        if (req.method === 'GET' && p === '/workspaces') {
          return sendJson(res, 200, workspace ? workspace.info() : { allowedRoots: [], workspaces: [], activeWorkspace: '', workspaceEpoch: 1 });
        }

        if (req.method === 'POST' && p === '/workspaces/select') {
          let body;
          try {
            body = JSON.parse(await readBody(req, maxBody));
          } catch {
            return sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: '请求体不是合法 JSON' } });
          }
          if (!body || typeof body.path !== 'string') {
            return sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: '缺少 path' } });
          }

          const activeScripts = scriptRunner ? scriptRunner.list().some((x) => x.state === 'running') : false;
          const activeRuns = orchestrator ? orchestrator.activeCount() > 0 : false;
          if (activeScripts || activeRuns) {
            return sendJson(res, 409, {
              error: {
                code: 'WORKSPACE_BUSY',
                message: '有运行中的任务/脚本，暂不能切换工作区',
                hint: '先停止当前任务，或等它完成后再切换',
              },
            });
          }

          const r = workspace.select(body.path);
          if (!r.ok) {
            return sendJson(res, 400, { error: { code: r.code, message: r.message, hint: r.hint } });
          }

          const roots = workspace.info().allowedRoots || [];
          const outsideAllowedRoots = !roots.some((root) => pathInside(root, r.activeWorkspace));
          let persisted = false;
          let favoriteAdded = false;
          let persistError = null;
          if (body.persist === true) {
            try {
              const p = persistWorkspaceSelection(cfg, r.activeWorkspace, body.add_favorite !== false);
              persisted = true;
              favoriteAdded = p.favoriteAdded;
            } catch (err) {
              persistError = err.message || String(err);
            }
          }
          return sendJson(res, 200, {
            ...r,
            persisted,
            favoriteAdded,
            persistError,
            outsideAllowedRoots,
          });
        }

        if (req.method === 'POST' && p === '/workspaces/browse') {
          if (process.env.YBA_DISABLE_GUI === '1' || process.platform !== 'win32') {
            return sendJson(res, 501, {
              error: {
                code: 'BROWSE_UNAVAILABLE',
                message: '当前环境不支持本机文件夹选择器，请直接输入绝对路径',
              },
            });
          }
          const script = `
Add-Type -AssemblyName System.Windows.Forms
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = '选择元宝本地 Agent 工作区'
$d.ShowNewFolderButton = $true
$f = New-Object System.Windows.Forms.Form
$f.TopMost = $true
$f.ShowInTaskbar = $false
$f.WindowState = 'Minimized'
$f.Show()
$r = $d.ShowDialog($f)
$f.Close()
if ($r -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }
`;
          try {
            const { stdout } = await execFileP(
              cfg?.shell?.powershellBin || 'powershell.exe',
              ['-NoProfile', '-STA', '-EncodedCommand', encodePowerShell(script)],
              { timeout: 120000, windowsHide: true, maxBuffer: 64 * 1024 },
            );
            const selected = String(stdout || '').trim();
            if (!selected) return sendJson(res, 200, { canceled: true });
            let st;
            try {
              st = fs.statSync(selected);
            } catch {
              return sendJson(res, 400, {
                error: { code: 'BROWSE_INVALID', message: `目录不存在：${selected}` },
              });
            }
            if (!st.isDirectory()) {
              return sendJson(res, 400, {
                error: { code: 'BROWSE_INVALID', message: `不是目录：${selected}` },
              });
            }
            return sendJson(res, 200, { path: selected });
          } catch (err) {
            if (err && (err.killed || err.signal)) {
              return sendJson(res, 408, {
                error: { code: 'BROWSE_TIMEOUT', message: '等待选择目录超时' },
              });
            }
            return sendJson(res, 500, {
              error: {
                code: 'BROWSE_FAILED',
                message: String((err && (err.stderr || err.message)) || err).slice(0, 500),
              },
            });
          }
        }

        if (req.method === 'POST' && p === '/exec') {
          let body;
          try {
            body = JSON.parse(await readBody(req, maxBody));
          } catch {
            return sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: '请求体不是合法 JSON' } });
          }
          if (!body || typeof body.name !== 'string') {
            return sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: '缺少 name' } });
          }

          // 脚本内部 yba.call：校验脚本会话，使用脚本绑定的 session/workspace，并跳过逐条审批。
          const scriptHdr = String(req.headers['x-yba-script'] || '').trim();
          const scriptJob = scriptHdr && scriptRunner ? scriptRunner.activeJob(scriptHdr) : null;
          if (scriptHdr && !scriptJob) {
            return sendJson(res, 403, { error: { code: 'SCRIPT_SESSION_INVALID', message: '脚本会话不存在或已结束' } });
          }
          if (scriptJob && body.name === 'run_script') {
            return sendJson(res, 403, { error: { code: 'SCRIPT_RECURSION', message: '脚本内不允许再调用 run_script' } });
          }
          const effSessionId = scriptJob ? scriptJob.sessionId : sessionId;
          const effWorkspace = scriptJob ? scriptJob.workspace : body.workspace;
          const effWorkspaceEpoch = scriptJob ? scriptJob.workspaceEpoch : body.workspaceEpoch;
          const execStartedAt = Date.now();

          // v4：带 run_id 的 HTTP /exec 仅允许只读诊断；模式来自服务端 RunState，永不接受 runMode。
          let effectiveMode = null;
          if (body.run_id) {
            const run = orchestrator ? orchestrator.getRun(body.run_id) : null;
            if (!run) {
              return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `run 不存在：${body.run_id}` } });
            }
            if (run.sessionId !== sessionId) {
              return sendJson(res, 403, { error: { code: 'RUN_BINDING_MISMATCH', message: 'sessionId 与 run 不匹配' } });
            }
            const tool = tools.get(body.name);
            const cap = tool?.capabilities || {};
            if (cap.fsWrite || cap.exec || cap.net) {
              return sendJson(res, 403, {
                error: { code: 'RUN_BINDING_MISMATCH', message: '带 run_id 的 HTTP /exec 只允许只读诊断' },
              });
            }
            effectiveMode = run.mode;
          }

          const hasId = typeof body.id === 'string' && body.id.length > 0;
          const allowIdem = hasId && !(body.name === 'write_file' && body.args?.mode === 'append');
          const argsHash = allowIdem ? hashArgs(body) : null;

          if (allowIdem) {
            sweepIdem();
            const hit = idem.get(body.id);
            if (hit) {
              if (hit.argsHash !== argsHash) {
                return sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: '重复 id 对应的工具或参数不一致' } });
              }
              if (hit.promise) {
                const payload = await hit.promise;
                return sendJson(res, 200, payload);
              }
              if (Date.now() - hit.at < IDEM_TTL && hit.body) {
                return sendJson(res, 200, hit.body);
              }
              idem.delete(body.id);
            }
          }

          const runExec = async () => {
            try {
              const out = await executor.exec({
                id: body.id,
                name: body.name,
                args: body.args,
                run_id: body.run_id,
                step: body.step,
                sessionId: effSessionId,
                reqWorkspace: effWorkspace,
                reqWorkspaceEpoch: effWorkspaceEpoch,
                mode: effectiveMode,
                scriptApproved: Boolean(scriptJob),
                scriptId: scriptHdr,
              });
              // 脚本内部的 yba.call 面向代码而非模型，不经过 Guardrail；最终 run_script 结果在 /executions 统一处理。
              const guarded =
                guardrail && !scriptJob && out.status === 'ok' && out.data !== undefined
                  ? { ...out, data: guardrail.apply(out.data, { sourceTool: body.name }) }
                  : out;
              if (scriptJob) {
                scriptRunner.recordStep(scriptHdr, {
                  tool: body.name,
                  ok: guarded.status === 'ok',
                  ms: Date.now() - execStartedAt,
                  code: guarded.status === 'running' ? 'RUNNING' : undefined,
                });
              }
              return { okToCache: true, payload: { id: body.id, ...guarded } };
            } catch (err) {
              if (scriptJob) {
                scriptRunner.recordStep(scriptHdr, {
                  tool: body.name,
                  ok: false,
                  ms: Date.now() - execStartedAt,
                  code: err.code || 'INTERNAL',
                });
              }
              if (err instanceof ToolError) {
                const transient = err.code === 'BUSY';
                return {
                  okToCache: !transient,
                  payload: {
                    id: body.id,
                    status: 'denied',
                    error: { code: err.code, message: err.message, hint: err.hint },
                  },
                };
              }
              audit.event('internal_error', { message: err.message, name: body.name });
              return {
                okToCache: false,
                payload: {
                  id: body.id,
                  status: 'error',
                  error: { code: err.code || 'INTERNAL', message: err.message },
                },
              };
            }
          };

          if (allowIdem) {
            const pExec = runExec().then((r) => r.payload);
            const entry = { argsHash, promise: pExec, body: null, at: Date.now() };
            idem.set(body.id, entry);
            const result = await runExecDirectCache(pExec, entry, idem, body.id);
            return sendJson(res, 200, result);
          }
          const result = await runExec();
          return sendJson(res, 200, result.payload);
        }

        const am = /^\/approvals\/([A-Za-z0-9-]+)$/.exec(p);
        if (req.method === 'GET' && am) {
          const waitSec = parseWaitSeconds(url.searchParams.get('wait'), 10);
          const ac = new AbortController();
          const onClose = () => {
            if (!res.writableEnded) ac.abort();
          };
          res.on('close', onClose);
          try {
            const out = await approval.get(am[1], waitSec * 1000, { signal: ac.signal, sessionId });
            if (!res.writableEnded) return sendJson(res, 200, out);
            return;
          } finally {
            res.removeListener('close', onClose);
          }
        }

        const adm = /^\/approvals\/([A-Za-z0-9-]+)\/decision$/.exec(p);
        if (req.method === 'POST' && adm) {
          let body;
          try {
            body = JSON.parse(await readBody(req, maxBody));
          } catch {
            return sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: '请求体不是合法 JSON' } });
          }
          try {
            const out = approval.decide(adm[1], {
              decision: body?.decision,
              workspaceEpoch: body?.workspaceEpoch,
              onAllowSession: ({ sessionId: sid, workspaceEpoch: ep, scope }) => {
                if (risk) risk.grantSession(sid, ep, scope);
              },
            });
            return sendJson(res, 200, out);
          } catch (err) {
            const code = err.httpStatus || 400;
            return sendJson(res, code, { error: { code: err.code || 'BAD_REQUEST', message: err.message } });
          }
        }

        const em = /^\/executions\/([A-Za-z0-9-]+)$/.exec(p);
        if (req.method === 'GET' && em) {
          const waitSec = parseWaitSeconds(url.searchParams.get('wait'), 10);
          const ac = new AbortController();
          const onClose = () => {
            if (!res.writableEnded) ac.abort();
          };
          res.on('close', onClose);
          try {
            let out = await shell.getExecution(em[1], waitSec * 1000, { signal: ac.signal });
            if (out.state === 'unknown' && scriptRunner) {
              out = await scriptRunner.getExecution(em[1], waitSec * 1000);
            }
            if (
              guardrail &&
              out &&
              out.state === 'done' &&
              out.result &&
              out.result.status === 'ok' &&
              out.result.data !== undefined
            ) {
              out = {
                ...out,
                result: { ...out.result, data: guardrail.apply(out.result.data, { sourceTool: 'async' }) },
              };
            }
            if (!res.writableEnded) return sendJson(res, 200, out);
            return;
          } finally {
            res.removeListener('close', onClose);
          }
        }

        if (req.method === 'GET' && p === '/pending') {
          return sendJson(res, 200, { pending: approval.pending() });
        }

        if (req.method === 'GET' && p === '/snapshots') {
          return sendJson(res, 200, { snapshots: snapshots ? snapshots.list() : [] });
        }

        if (req.method === 'POST' && p === '/rollback') {
          let body;
          try {
            body = JSON.parse(await readBody(req, maxBody));
          } catch {
            return sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: '请求体不是合法 JSON' } });
          }
          if (!body || typeof body.snapshot_id !== 'string') {
            return sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: '缺少 snapshot_id' } });
          }
          try {
            const out = snapshots.rollback(body.snapshot_id, { force: Boolean(body.force) });
            return sendJson(res, 200, { ok: true, data: out });
          } catch (err) {
            return sendJson(res, 400, { error: { code: err.code || 'INTERNAL', message: err.message } });
          }
        }

        if (req.method === 'POST' && p === '/grants/reset') {
          if (risk) risk.resetGrants();
          return sendJson(res, 200, { ok: true });
        }

        if (req.method === 'POST' && p === '/risk-mode') {
          let body;
          try {
            body = JSON.parse(await readBody(req, maxBody));
          } catch {
            return sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: '请求体不是合法 JSON' } });
          }
          if (!risk || !risk.setMode(body?.mode)) {
            return sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: 'mode 必须是 full 或 guarded' } });
          }
          return sendJson(res, 200, { ok: true, mode: risk.getMode(), persisted: false });
        }

        if (req.method === 'POST' && p === '/cancel') {
          const canceledApprovals = approval.cancelAll();
          const canceledCommands = shell ? shell.cancelForegroundAll() : 0;
          const canceledScripts = scriptRunner ? scriptRunner.cancelAll() : 0;
          return sendJson(res, 200, { canceled: canceledApprovals, canceledCommands, canceledScripts });
        }

        // ---------------- v4 Driver Hub ----------------
        if (p.startsWith('/driver/')) {
          if (!hub) return sendJson(res, 503, { error: { code: 'INTERNAL', message: 'Driver Hub 未启用' } });

          if (p === '/driver/attach' && req.method === 'POST') {
            const body = await readJsonOr(res, req, maxBody);
            if (body === null) return;
            const out = hub.attach(body);
            if (!out.ok) {
              return sendJson(res, out.code === 'DRIVER_BUSY' ? 409 : 400, { error: { code: out.code, message: out.message } });
            }
            const active = orchestrator
              ? orchestrator.runs(50).find((r) => r.agentSessionId === out.agentSessionId && ['interrupted', 'paused', 'running', 'waiting_driver'].includes(r.status))
              : null;
            return sendJson(res, 200, {
              ...out,
              nonce: active ? active.nonce : undefined,
              activeRun: active ? { runId: active.runId, status: active.status, goal: active.goal } : undefined,
            });
          }

          if (p === '/driver/heartbeat' && req.method === 'POST') {
            const body = await readJsonOr(res, req, maxBody);
            if (body === null) return;
            const out = hub.heartbeat(body.driverId, body.state || {});
            if (out.ok && body.state?.conversationKey && orchestrator) {
              const active = orchestrator
                .runs(20)
                .find((r) => r.driverId === body.driverId && ['running', 'waiting_approval', 'waiting_user'].includes(r.status));
              if (active) {
                const changed = await orchestrator.notifyConversationChanged(active.runId, body.state.conversationKey);
                if (!changed.ok) out.conversationChanged = true;
              }
            }
            return sendJson(res, out.ok ? 200 : 409, out);
          }

          if (p === '/driver/next' && req.method === 'GET') {
            const driverId = url.searchParams.get('driverId') || '';
            const lane = url.searchParams.get('lane') === 'control' ? 'control' : 'command';
            const waitSec = Math.min(Math.max(Number(url.searchParams.get('wait')) || 20, 0), 20);
            const ac = new AbortController();
            const onClose = () => {
              if (!res.writableEnded) ac.abort();
            };
            res.on('close', onClose);
            try {
              const out = await hub.next(driverId, lane, { waitSeconds: waitSec, signal: ac.signal });
              if (!res.writableEnded) return sendJson(res, 200, out);
              return;
            } finally {
              res.removeListener('close', onClose);
            }
          }

          if (p === '/driver/progress' && req.method === 'POST') {
            const body = await readJsonOr(res, req, maxBody);
            if (body === null) return;
            return sendJson(res, 200, hub.progress(body));
          }

          if (p === '/driver/ack' && req.method === 'POST') {
            const body = await readJsonOr(res, req, maxBody);
            if (body === null) return;
            const out = hub.ack(body);
            const code =
              out.ok ? 200 : out.code === 'NOT_FOUND' ? 404 : out.code === 'STALE_DRIVER' || out.code === 'STALE_EPOCH' || out.code === 'CONVERSATION_CHANGED' ? 409 : 400;
            return sendJson(res, code, out);
          }

          if (p === '/driver/detach' && req.method === 'POST') {
            const body = await readJsonOr(res, req, maxBody);
            if (body === null) return;
            return sendJson(res, 200, hub.detach(body.driverId));
          }

          if (p === '/driver/state' && req.method === 'GET') {
            const d = hub.state(url.searchParams.get('driverId') || '');
            return sendJson(res, d ? 200 : 404, d || { error: { code: 'NOT_FOUND', message: 'driver 不存在' } });
          }

          return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `未知 driver 路径：${p}` } });
        }

        // ---------------- v4 Agent Runtime ----------------
        if (p.startsWith('/agent/') || p === '/api/overview' || p.startsWith('/api/runs/')) {
          if (!orchestrator) return sendJson(res, 503, { error: { code: 'INTERNAL', message: 'Agent Runtime 未启用' } });

          if (p === '/agent/start' && req.method === 'POST') {
            const body = await readJsonOr(res, req, maxBody);
            if (body === null) return;
            try {
              const run = await orchestrator.start({
                goal: body.goal,
                mode: body.mode,
                workspace: body.workspace,
                agentSessionId: body.agentSessionId,
                sessionId,
                driverId: body.driverId,
                maxSteps: body.maxSteps,
              });
              return sendJson(res, 201, { ok: true, runId: run.runId, status: run.status, mode: run.mode });
            } catch (err) {
              return sendJson(res, agentStatus(err.code), { error: { code: err.code || 'INTERNAL', message: err.message, hint: err.hint } });
            }
          }

          if (p === '/agent/state' && req.method === 'GET') {
            const runId = url.searchParams.get('runId') || '';
            const run = runId ? await orchestrator.getState(runId) : orchestrator.runs(1)[0];
            if (!run) return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'run 不存在' } });
            return sendJson(res, 200, { ok: true, run });
          }

          if (p === '/agent/events' && req.method === 'GET') {
            const runId = url.searchParams.get('runId') || '';
            if (!orchestrator.getRun(runId)) return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'run 不存在' } });
            const events = orchestrator.events(runId, {
              afterSeq: Number(url.searchParams.get('afterSeq')) || 0,
              limit: Number(url.searchParams.get('limit')) || 200,
            });
            return sendJson(res, 200, { ok: true, events });
          }

          if (p === '/agent/runs' && req.method === 'GET') {
            return sendJson(res, 200, { ok: true, runs: orchestrator.runs(Number(url.searchParams.get('limit')) || 20) });
          }

          if (p === '/agent/stop' && req.method === 'POST') {
            const body = await readJsonOr(res, req, maxBody);
            if (body === null) return;
            try {
              const run = await orchestrator.stop(body.runId);
              return sendJson(res, 200, { ok: true, run });
            } catch (err) {
              return sendJson(res, agentStatus(err.code), { error: { code: err.code || 'INTERNAL', message: err.message } });
            }
          }

          if (p === '/agent/resume' && req.method === 'POST') {
            const body = await readJsonOr(res, req, maxBody);
            if (body === null) return;
            try {
              const run = await orchestrator.resume(body.runId);
              return sendJson(res, 200, { ok: true, run });
            } catch (err) {
              return sendJson(res, agentStatus(err.code), { error: { code: err.code || 'INTERNAL', message: err.message } });
            }
          }

          if (p === '/agent/steer' && req.method === 'POST') {
            const body = await readJsonOr(res, req, maxBody);
            if (body === null) return;
            try {
              return sendJson(res, 200, await orchestrator.steer(body.runId, body.text));
            } catch (err) {
              return sendJson(res, agentStatus(err.code), { error: { code: err.code || 'INTERNAL', message: err.message } });
            }
          }

          if (p === '/agent/answer' && req.method === 'POST') {
            const body = await readJsonOr(res, req, maxBody);
            if (body === null) return;
            try {
              return sendJson(res, 200, await orchestrator.answer(body.runId, body.questionId, body.answer));
            } catch (err) {
              return sendJson(res, agentStatus(err.code), { error: { code: err.code || 'INTERNAL', message: err.message } });
            }
          }

          if (p === '/agent/handover' && req.method === 'POST') {
            const body = await readJsonOr(res, req, maxBody);
            if (body === null) return;
            try {
              return sendJson(res, 200, await orchestrator.handover(body.runId));
            } catch (err) {
              return sendJson(res, agentStatus(err.code), { error: { code: err.code || 'INTERNAL', message: err.message } });
            }
          }

          if (p === '/agent/rewind' && req.method === 'POST') {
            const body = await readJsonOr(res, req, maxBody);
            if (body === null) return;
            try {
              return sendJson(res, 200, await orchestrator.rewind(body.runId, body.checkpointId, { force: Boolean(body.force) }));
            } catch (err) {
              return sendJson(res, agentStatus(err.code), { error: { code: err.code || 'INTERNAL', message: err.message } });
            }
          }

          if (p === '/agent/approve-plan' && req.method === 'POST') {
            const body = await readJsonOr(res, req, maxBody);
            if (body === null) return;
            try {
              return sendJson(res, 200, await orchestrator.approvePlan(body.runId, body.planHash));
            } catch (err) {
              return sendJson(res, agentStatus(err.code), { error: { code: err.code || 'INTERNAL', message: err.message } });
            }
          }

          if (p === '/api/overview' && req.method === 'GET') {
            const activeDriver = hub ? hub.activeDriver() : null;
            return sendJson(res, 200, {
              ok: true,
              health: {
                version: pkg.version,
                tools: tools.size,
                toolsVersion: 4,
                riskMode: risk ? risk.getMode() : 'full',
                workspace: workspace ? workspace.activeWorkspace : '',
              },
              driver: activeDriver ? hub.state(activeDriver.driverId) : null,
              runs: orchestrator.runs(10),
              pending: approval.pending(),
              canStart: {
                ok: orchestrator.activeCount() < (cfg.agent?.maxConcurrentRuns || 1),
                reason: orchestrator.activeCount() >= (cfg.agent?.maxConcurrentRuns || 1) ? '已有运行中的任务' : '',
              },
            });
          }

          const rm = /^\/api\/runs\/([A-Za-z0-9_-]+)$/.exec(p);
          if (rm && req.method === 'GET') {
            const run = await orchestrator.getState(rm[1]);
            if (!run) return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'run 不存在' } });
            const events = orchestrator.events(rm[1], {
              afterSeq: Number(url.searchParams.get('afterSeq')) || 0,
              limit: Number(url.searchParams.get('limit')) || 200,
            });
            const checkpoints = store ? store.listCheckpoints(rm[1]) : [];
            return sendJson(res, 200, { ok: true, run, events, checkpoints });
          }

          return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `未知 agent 路径：${p}` } });
        }

        return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `未知路径：${p}` } });
      } finally {
        if (isDataPlane) dataInflight--;
      }
    } catch (err) {
      audit.event('unhandled', { message: err.message });
      if (!res.headersSent) sendJson(res, 500, { error: { code: 'INTERNAL', message: err.message } });
    }
  });

  server.timeout = 0;
  server.requestTimeout = 30000;
  server.keepAliveTimeout = 65000;
  server.maxConnections = 32;
  server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  return server;
}

async function runExecDirectCache(pExec, entry, idem, id) {
  const payload = await pExec;
  entry.promise = null;
  entry.at = Date.now();
  const isTransient =
    payload &&
    ((payload.status === 'error') || (payload.status === 'denied' && payload.error?.code === 'BUSY'));
  if (isTransient) {
    idem.delete(id);
  } else {
    entry.body = payload;
  }
  return payload;
}
