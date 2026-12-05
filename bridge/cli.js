#!/usr/bin/env node
// CLI：init / serve / tools / workspaces / rotate-token / probe / restore / smoke
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRuntime } from './runtime.js';
import { configPath, defaults, homeDir, loadConfig, saveConfig } from './config.js';
import { resolveRgBinary } from './tools/fs-grep.js';
import { describeTools } from './tools/index.js';

function out(msg = '') {
  process.stdout.write(`${msg}\n`);
}

function readLine(timeoutMs) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    let buf = '';
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stdin.removeListener('data', onData);
      if (stdin.isTTY) stdin.pause();
      resolve(v);
    };
    const onData = (c) => {
      buf += c.toString('utf8');
      const i = buf.indexOf('\n');
      if (i >= 0) finish(buf.slice(0, i).replace(/\r$/, ''));
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref();
    stdin.resume();
    stdin.on('data', onData);
  });
}

async function cmdInit(args = []) {
  const force = args.includes('--force');
  const file = configPath();
  if (fs.existsSync(file) && !force) {
    out(`配置已存在：${file}`);
    out('如需重建为 v4 默认配置，请运行：npm run init -- --force');
    return 0;
  }
  const cfg = defaults();
  saveConfig(cfg);
  out(`已生成 v4 配置：${file}`);
  out(`Token（只显示这一次，也会写在配置文件里）：${cfg.token}`);
  out(`当前默认权限模式：risk.mode = "${cfg.risk.mode}"（个人自用免确认直通；可随时在面板或 config.json 改为 "guarded"）`);
  out('');
  out('可选：在 config.json 的 workspaces / defaultWorkspace 中预置常用项目收藏，然后运行：npm start');
  return 0;
}

async function cmdServe() {
  const cfg = loadConfig({ create: true });
  const runtime = createRuntime({ cfg });
  const { server, workspace, risk } = runtime;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  out(`本地服务已启动（v4）：http://127.0.0.1:${port}`);
  out(`配置：${configPath()}`);
  out(`权限模式：${risk.getMode()}`);
  out(`活动工作区：${workspace.activeWorkspace || '(未设置，支持传绝对路径或面板切换)'}`);
  out(`收藏工作区数：${workspace.info().workspaces.length}`);
  out('危险操作审批（guarded 模式）与快照撤销在元宝侧边面板完成；按 Ctrl+C 停止服务并回收子进程。');

  const stop = () => {
    out('\n正在关闭并回收所有子进程…');
    runtime.shell.cleanupAll();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return new Promise(() => {});
}

async function cmdTools() {
  const cfg = loadConfig({ create: false, warnLegacy: false });
  out(JSON.stringify({ tools: describeTools(), allowedRoots: cfg.allowedRoots, riskMode: cfg.risk.mode }, null, 2));
  return 0;
}

async function cmdWorkspaces(args = []) {
  const cfg = loadConfig({ create: true });
  const sub = args[0] || 'list';
  if (sub === 'list') {
    out(JSON.stringify({ defaultWorkspace: cfg.defaultWorkspace, workspaces: cfg.workspaces, allowedRoots: cfg.allowedRoots }, null, 2));
    return 0;
  }
  if (sub === 'add' && args[1]) {
    const abs = path.resolve(args[1]);
    const name = args[2] || path.basename(abs) || abs;
    if (!cfg.workspaces.some((w) => w.path.toLowerCase() === abs.toLowerCase())) {
      cfg.workspaces.push({ name, path: abs });
    }
    if (!cfg.defaultWorkspace) cfg.defaultWorkspace = abs;
    saveConfig(cfg);
    out(`已添加工作区：${name} (${abs})`);
    return 0;
  }
  if (sub === 'remove' && args[1]) {
    const abs = path.resolve(args[1]).toLowerCase();
    cfg.workspaces = cfg.workspaces.filter((w) => w.path.toLowerCase() !== abs);
    if ((cfg.defaultWorkspace || '').toLowerCase() === abs) cfg.defaultWorkspace = cfg.workspaces[0]?.path || '';
    saveConfig(cfg);
    out(`已移除工作区：${args[1]}`);
    return 0;
  }
  out('用法：npm run workspaces -- <list|add <dir> [name]|remove <dir>>');
  return 2;
}

async function cmdRotateToken() {
  const cfg = loadConfig({ create: true });
  cfg.token = crypto.randomBytes(16).toString('hex');
  saveConfig(cfg);
  out('已轮换 token。请在油猴脚本面板里重新粘贴新的 token。');
  return 0;
}

async function cmdProbe() {
  const cfg = loadConfig({ create: false });
  const runtime = createRuntime({ cfg });
  const rgBin = resolveRgBinary();
  const checks = [];
  checks.push(['配置文件', fs.existsSync(configPath()), configPath()]);
  checks.push(['配置版本', cfg.configVersion >= 4, `v${cfg.configVersion}`]);
  checks.push(['权限模式', ['full', 'guarded'].includes(runtime.risk.getMode()), runtime.risk.getMode()]);
  checks.push(['ripgrep', true, rgBin || 'Node 扫描回退']);
  checks.push(['工具数量', runtime.tools.size === 20, `${runtime.tools.size} (v4.1)`]);
  for (const [name, ok, detail] of checks) {
    out(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  }
  runtime.server.close();
  runtime.approval.close();
  runtime.shell.cleanupAll();
  return checks.every((c) => c[1]) ? 0 : 1;
}

async function cmdRestore(target) {
  if (!target) {
    out('用法：npm run restore -- "<回收站内的完整路径>"');
    return 2;
  }
  if (!process.stdin.isTTY) {
    out('拒绝：恢复是不可逆变更，必须在交互式终端里执行。');
    return 1;
  }
  const resolvedTarget = path.resolve(target);
  const lower = resolvedTarget.toLowerCase();
  const marker = '\\.yba-trash\\';
  const idx = lower.indexOf(marker);
  if (idx < 0 || !/^[a-z]:\\/i.test(resolvedTarget)) {
    out('拒绝：该路径不是合法的 .yba-trash 回收站条目。');
    return 1;
  }
  const trashBase = resolvedTarget.slice(0, idx + marker.length - 1);
  const manifest = path.join(trashBase, 'manifest.jsonl');
  if (!fs.existsSync(manifest)) {
    out(`没有找到 ${manifest}`);
    return 1;
  }
  const entry = fs
    .readFileSync(manifest, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .reverse()
    .find((e) => String(e.trashedTo || '').toLowerCase() === lower);
  if (!entry) {
    out('manifest 里没有这条记录，拒绝恢复。');
    return 1;
  }
  if (fs.existsSync(entry.original)) {
    out(`拒绝：原路径已存在（DEST_EXISTS）：${entry.original}`);
    return 1;
  }
  const code = crypto.randomBytes(3).toString('hex').toUpperCase();
  out('──────── 恢复确认 ────────');
  out(`  回收项：${entry.trashedTo}`);
  out(`  还原到：${entry.original}`);
  out(`  大小：${entry.size ?? 0} 字节`);
  out(`  确认码：${code}（60s 内有效）`);
  out(`  输入 "yes ${code}" 执行：`);
  const answer = (await readLine(60000)) || '';
  if (answer.trim().toLowerCase() !== `yes ${code}`.toLowerCase()) {
    out('已取消。');
    return 1;
  }
  fs.mkdirSync(path.dirname(entry.original), { recursive: true });
  fs.renameSync(entry.trashedTo, entry.original);
  out(`已恢复：${entry.original}`);
  return 0;
}

async function cmdSmoke() {
  const cfg = loadConfig({ create: true, warnLegacy: false });
  const runtime = createRuntime({ cfg });
  const { server } = runtime;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  const req = (method, p, body) =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? null : JSON.stringify(body);
      const r = http.request(
        base + p,
        {
          method,
          headers: {
            Authorization: `Bearer ${cfg.token}`,
            'X-YBA': '1',
            ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
          },
        },
        (res) => {
          let s = '';
          res.on('data', (c) => (s += c));
          res.on('end', () => resolve({ code: res.statusCode, body: s ? JSON.parse(s) : null }));
        },
      );
      r.on('error', reject);
      if (data) r.write(data);
      r.end();
    });

  let ok = true;
  const check = (name, pass, detail = '') => {
    out(`${pass ? 'OK  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
    if (!pass) ok = false;
  };

  const health = await req('GET', '/health');
  check('health', health.code === 200 && health.body.ok === true);
  check('health 需要 token', health.body.requiresToken === true);

  const noAuth = await new Promise((resolve) => {
    http
      .get(`${base}/tools`, (res) => resolve(res.statusCode))
      .on('error', () => resolve(0));
  });
  check('无 token 被拒', noAuth === 401, `status=${noAuth}`);

  const tl = await req('GET', '/tools');
  check('tools 数量为 20', tl.code === 200 && tl.body.tools.length === 20, `${tl.body?.tools?.length}`);

  const targetDir = cfg.defaultWorkspace || cfg.allowedRoots[0] || process.cwd();
  const r = await req('POST', '/exec', { id: 'smoke-1', name: 'list_files', args: { path: targetDir, depth: 1 } });
  check('list_files 正例', r.body.status === 'ok', r.body.error?.code || '');

  await req('POST', '/risk-mode', { mode: 'guarded' });
  const denied = await req('POST', '/exec', { id: 'smoke-2', name: 'read_file', args: { path: 'C:\\Windows\\win.ini' } });
  check(
    'guarded 模式越界路径被拒',
    denied.body.status === 'denied' && ['PATH_DENIED', 'PATH_OUTSIDE_ROOTS'].includes(denied.body.error?.code),
    denied.body.error?.code || '',
  );

  await new Promise((rClose) => server.close(rClose));
  out(ok ? '\nSMOKE PASS' : '\nSMOKE FAIL');
  return ok ? 0 : 1;
}

const [, , cmd, ...rest] = process.argv;

const commands = {
  init: () => cmdInit(rest),
  serve: cmdServe,
  tools: cmdTools,
  workspaces: () => cmdWorkspaces(rest),
  'rotate-token': cmdRotateToken,
  probe: cmdProbe,
  restore: () => cmdRestore(rest[0]),
  smoke: cmdSmoke,
};

if (!cmd || !commands[cmd]) {
  out('用法：node bridge/cli.js <init|serve|tools|workspaces|rotate-token|probe|restore|smoke>');
  out(`配置目录：${homeDir()}`);
  process.exit(cmd ? 2 : 0);
}

try {
  const code = await commands[cmd]();
  if (typeof code === 'number') process.exit(code);
} catch (err) {
  process.stderr.write(`错误：${err.message}\n`);
  process.exit(1);
}
