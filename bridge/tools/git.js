// git：结构化 git 操作，execFile 无 shell；只读/本地变更分级，危险子命令拒绝。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fail, relDisplay, resolveToolPath } from './common.js';

const execFileP = promisify(execFile);

const READ_SUBS = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame', 'grep']);
const WRITE_SUBS = new Set(['add', 'commit', 'restore', 'checkout', 'switch', 'stash']);
const DENIED_SUBS = new Set([
  'push',
  'reset',
  'clean',
  'config',
  'remote',
  'filter-branch',
  'gc',
  'submodule',
  'rebase',
  'merge',
  'cherry-pick',
]);
const DANGEROUS_FLAGS = new Set([
  '-c',
  '--config-env',
  '--exec-path',
  '--git-dir',
  '--work-tree',
  '--ext-diff',
  '--paginate',
  '--output',
  '-O',
  '--open-files-in-pager',
  '--no-index',
]);

function checkArgs(sub, args) {
  for (const a of args) {
    const low = String(a).toLowerCase();
    const key = low.split('=')[0];
    if (DANGEROUS_FLAGS.has(key)) fail('GIT_DENIED', `git 参数被拒绝：${a}`);
    if (low === '--amend') fail('GIT_DENIED', 'git commit --amend 被拒绝');
  }
  if (sub === 'commit' && !args.some((a) => a === '-m' || a === '--message' || a === '-F' || a === '--file')) {
    fail('BAD_ARGS', 'git commit 必须带 -m 或 -F');
  }
  if (sub === 'checkout' && !(args[0] === '-b' || args[0] === '-B')) {
    fail('GIT_DENIED', 'git checkout 只允许 -b/-B 创建分支，不允许 pathspec');
  }
  if (sub === 'switch' && !(args[0] === '-c' || args[0] === '-C')) {
    fail('GIT_DENIED', 'git switch 只允许 -c/-C 创建分支');
  }
  if (sub === 'branch') {
    const safe = new Set(['-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--list', '--show-current']);
    if (args.some((a) => !safe.has(a))) fail('GIT_DENIED', 'git branch 只允许列表参数');
  }
}

function riskLevel(sub, args) {
  if (READ_SUBS.has(sub)) return 'L0';
  if (sub === 'restore') return 'L2';
  if (sub === 'stash' && args[0] && !['list', 'push', 'pop'].includes(args[0])) return 'L2';
  return 'L1';
}

export const gitTool = {
  name: 'git',
  risk: 'exec',
  description: '结构化执行 git 只读/本地变更命令；push/reset/clean 等拒绝。',
  digestHint: 'git status/diff/log/add/commit',
  capabilities: { exec: true, fsRead: true },
  params: { subcommand: 'string', args: 'array?', cwd: 'string?', timeout_ms: 'number?', max_output: 'number?' },
  schema: {
    subcommand: { type: 'string', required: true },
    args: { type: 'array', required: false, max: 30 },
    cwd: { type: 'string', required: false },
    timeout_ms: { type: 'number', required: false, max: 120000 },
    max_output: { type: 'number', required: false, max: 30000 },
  },
  prepare(args, ctx) {
    const sub = String(args.subcommand || '').toLowerCase();
    if (!sub) fail('BAD_ARGS', 'subcommand 不能为空');
    if (DENIED_SUBS.has(sub)) fail('GIT_DENIED', `git ${sub} 被拒绝；如需高危操作请用 run_shell 并走审批`);
    if (!READ_SUBS.has(sub) && !WRITE_SUBS.has(sub)) fail('GIT_DENIED', `不支持的 git 子命令：${sub}`);
    const argv = Array.isArray(args.args) ? args.args.map((x) => String(x)) : [];
    checkArgs(sub, argv);
    const cwd = resolveToolPath(ctx, args.cwd || '.', { write: sub !== 'status' && sub !== 'diff' && sub !== 'log' && sub !== 'show' });
    const level = riskLevel(sub, argv);
    return {
      args: {
        subcommand: sub,
        argv,
        cwd: cwd.abs,
        timeoutMs: Math.min(Math.max(Number(args.timeout_ms) || 20000, 1000), 120000),
        maxOutput: Math.min(Math.max(Number(args.max_output) || 12000, 1000), 30000),
        riskLevel: level,
      },
      targets: [],
      summary: { action: `git ${sub}`, cwd: cwd.abs, args: argv, riskLevel: level },
      display: [`动作：git ${sub}`, `目录：${cwd.abs}`, `参数：${argv.join(' ') || '(无)'}`],
      riskLevel: level,
    };
  },
  async run(prepared, ctx) {
    const { subcommand, argv, cwd, timeoutMs, maxOutput } = prepared.args;
    let stdout = '';
    let stderr = '';
    let exitCode = 0;
    try {
      const res = await execFileP('git', [subcommand, ...argv], {
        cwd,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
        env: { ...process.env, GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' },
      });
      stdout = res.stdout || '';
      stderr = res.stderr || '';
    } catch (err) {
      if (err.code === 'ENOENT') fail('BAD_REQUEST', '未找到 git 可执行文件');
      if (err.killed || err.signal) fail('TIMEOUT', `git ${subcommand} 超时`);
      stdout = err.stdout || '';
      stderr = err.stderr || '';
      exitCode = Number(err.code) || 1;
    }
    const merged = `${stdout}${stderr ? `\n[stderr]\n${stderr}` : ''}`;
    const truncated = merged.length > maxOutput;
    return {
      subcommand,
      exitCode,
      stdout: truncated ? merged.slice(0, maxOutput) : merged,
      truncated,
      cwd: relDisplay(ctx, cwd),
    };
  },
};
