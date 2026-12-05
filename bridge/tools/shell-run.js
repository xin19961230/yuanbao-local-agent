// run_shell：受控 PowerShell/cmd 执行，支持 L0 直通与 foreground 异步转 /executions/:id。
import fs from 'node:fs';
import { fail, parentHint, resolveToolPath, statSafe } from './common.js';

export const runShell = {
  name: 'run_shell',
  risk: 'exec',
  description: '在受控 PowerShell/cmd 中执行命令（支持管道与后台运行）',
  params: { command: 'string', cwd: 'string?', shell: 'powershell|cmd?', timeout_ms: 'number?', background: 'boolean?' },
  prepare(args, ctx) {
    if (typeof args.command !== 'string' || !args.command.trim()) {
      fail('BAD_REQUEST', 'command 必须是非空字符串');
    }
    if (args.command.includes('\0')) {
      fail('CMD_DENIED', 'command 含 NUL 字节');
    }
    const shell = args.shell || ctx.cfg?.shell?.defaultShell || 'powershell';
    if (!['powershell', 'cmd'].includes(shell)) {
      fail('BAD_REQUEST', `shell 非法：${shell}`);
    }
    const rawCwd = args.cwd === undefined || args.cwd === '' ? '.' : args.cwd;
    const resolvedCwd = resolveToolPath(ctx, rawCwd, { write: false });
    const st = statSafe(resolvedCwd.abs);
    if (!st) fail('NOT_FOUND', `cwd 不存在：${resolvedCwd.abs}`, parentHint(resolvedCwd.abs));
    if (!st.isDirectory()) fail('NOT_A_DIR', `cwd 不是目录：${resolvedCwd.abs}`);

    const maxCap = ctx.cfg?.shell?.maxTimeoutMs || 300000;
    const timeoutMs = Math.min(Math.max(Number(args.timeout_ms) || ctx.cfg?.shell?.defaultTimeoutMs || 60000, 1000), maxCap);
    const background = Boolean(args.background);
    const insideWorkspace = ctx.workspace ? ctx.workspace.isInsideActiveWorkspace(resolvedCwd.canonical) : true;

    return {
      args: {
        command: args.command,
        cwd: resolvedCwd.abs,
        cwdCanonical: resolvedCwd.canonical,
        insideWorkspace,
        shell,
        timeoutMs,
        background,
        l0Argv: null,
      },
      targets: [],
      summary: {
        action: background ? 'run_shell(background)' : 'run_shell',
        command: args.command,
        cwd: resolvedCwd.abs,
        shell,
        timeoutMs,
        background,
      },
      display: [
        `动作：执行命令（${shell}${background ? ' / 后台' : ''}）`,
        `目录：${resolvedCwd.abs}`,
        `命令：${args.command}`,
      ],
    };
  },
  async run(prepared, ctx) {
    const { command, cwd, shell, timeoutMs, background, l0Argv } = prepared.args;
    if (background) {
      return ctx.shell.runBackground({ command, cwd, shell });
    }
  const res = await ctx.shell.runForeground({ command, cwd, shell, timeoutMs, l0Argv });
  if (res.done) {
    if (res.result.status === 'ok') return res.result.data;
    const err = res.result.error || { code: 'INTERNAL', message: '命令执行失败' };
    fail(err.code, err.message, err.hint);
  }
    return {
      __asyncExec: true,
      exec_id: res.exec_id,
      startedAt: res.startedAt,
    };
  },
};
