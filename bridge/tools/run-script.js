// run_script：一次调用执行一段 Node 脚本；脚本内用 await yba.call(name, args) 调本机工具。
// 适合多步工作流（读多个文件 → 改代码 → 跑测试 → 汇总），减少对话往返。
import crypto from 'node:crypto';
import { fail, parentHint, resolveToolPath, statSafe } from './common.js';

export const runScript = {
  name: 'run_script',
  risk: 'exec',
  description: '执行 Node 脚本；脚本内用 await yba.call(name, args) 调用本机工具，cwd 即工作区（相对路径以 cwd 为准，不要用 __dirname）',
  digestHint: '多步工作流：脚本内 yba.call 调工具',
  capabilities: { exec: true, fsRead: true, fsWrite: true },
  params: { script: 'string', cwd: 'string?', timeout_ms: 'number?', description: 'string?' },
  schema: {
    script: { type: 'string', required: true, max: 200000 },
    cwd: { type: 'string', required: false },
    timeout_ms: { type: 'number', required: false, min: 1000, max: 300000 },
    description: { type: 'string', required: false, max: 300 },
  },
  prepare(args, ctx) {
    const script = typeof args.script === 'string' ? args.script : '';
    if (!script.trim()) fail('BAD_REQUEST', 'script 必须是非空字符串');
    if (script.length > 200000) fail('BAD_REQUEST', 'script 超过 200000 字符');
    if (script.includes('\0')) fail('CMD_DENIED', 'script 含 NUL 字节');

    const rawCwd = args.cwd === undefined || args.cwd === '' ? '.' : args.cwd;
    const resolvedCwd = resolveToolPath(ctx, rawCwd, { write: true });
    const st = statSafe(resolvedCwd.abs);
    if (!st) fail('NOT_FOUND', `cwd 不存在：${resolvedCwd.abs}`, parentHint(resolvedCwd.abs));
    if (!st.isDirectory()) fail('NOT_A_DIR', `cwd 不是目录：${resolvedCwd.abs}`);

    const maxCap = ctx.cfg?.shell?.maxTimeoutMs || 300000;
    const timeoutMs = Math.min(Math.max(Number(args.timeout_ms) || 30000, 1000), maxCap);
    const sha = crypto.createHash('sha256').update(script).digest('hex');

    return {
      args: {
        script,
        cwd: resolvedCwd.abs,
        timeoutMs,
        sha,
        description: String(args.description || '').slice(0, 300),
      },
      targets: [],
      summary: {
        action: 'run_script',
        cwd: resolvedCwd.abs,
        sha256: sha,
        timeoutMs,
        lines: script.split('\n').length,
        description: String(args.description || '').slice(0, 300),
        scriptPreview: script.slice(0, 1200),
      },
      display: [
        `动作：执行 Node 脚本（${script.split('\n').length} 行，sha256 ${sha.slice(0, 12)}）`,
        `目录：${resolvedCwd.abs}`,
        `预览：${script.slice(0, 400).replace(/\n/g, ' ⏎ ')}`,
      ],
      riskLevel: 'L2',
    };
  },
  async run(prepared, ctx) {
    if (!ctx.scriptRunner) {
      fail('INTERNAL', 'script runner 未启用');
    }
    const { script, cwd, timeoutMs, sha } = prepared.args;
    const sessionId = ctx.sessionId || 'anon';
    const r = ctx.scriptRunner.start({
      script,
      cwd,
      timeoutMs,
      sessionId,
      workspace: ctx.workspace?.activeWorkspace || '',
      workspaceEpoch: ctx.workspace?.workspaceEpoch || 1,
      dedupeKey: `${sha}|${cwd.toLowerCase()}|${sessionId}`,
      port: typeof ctx.getPort === 'function' ? ctx.getPort() : ctx.cfg?.port || 8765,
      token: ctx.cfg?.token || '',
    });
    return {
      __asyncExec: true,
      exec_id: r.exec_id,
      startedAt: r.startedAt,
      script_id: r.script_id,
      deduped: r.deduped,
    };
  },
};
