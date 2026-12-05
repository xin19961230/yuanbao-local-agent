// 风险分级与双模式权限引擎：full（默认最高权限直通）| guarded（L0-L3 分级 + 会话二维授权）。
import path from 'node:path';

const META_CHARS_RE = /[;&|><$`(){}\r\n]/;

const L3_PATTERNS = [
  { re: /(?:^|[;&|\n])\s*format(?:\.com)?(?:\s|$)/i, reason: '禁止磁盘格式化命令 format' },
  { re: /\bdiskpart\b/i, reason: '禁止磁盘分区命令 diskpart' },
  { re: /\breg\s+delete\b/i, reason: '禁止删除注册表项 reg delete' },
  { re: /\bbcdedit\b/i, reason: '禁止修改启动配置 bcdedit' },
  { re: /\bshutdown\b/i, reason: '禁止关机/重启命令 shutdown' },
  { re: /\bstop-computer\b/i, reason: '禁止 Stop-Computer' },
  { re: /\bformat-volume\b/i, reason: '禁止 Format-Volume' },
  { re: /\bcipher\s+\/w\b/i, reason: '禁止安全擦除 cipher /w' },
  { re: /\b(?:remove-item|ri|rm)\b[^\n]*-r(?:ecurse)?[^\n]*[a-z]:\\(?:\s|$|["'])/i, reason: '禁止对盘符根目录递归删除' },
  { re: /\brd\s+\/s\b/i, reason: '禁止递归删除目录 rd /s' },
  { re: /\bdel\s+\/s\b/i, reason: '禁止递归删除 del /s' },
  { re: /(?:^|\s)(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b[^\n]*\s-(?:e|enc|encodedcommand)(?:\s|$)/i, reason: '禁止编码命令 -EncodedCommand' },
  { re: /(?:^|[;&|\s])(?:iex|invoke-expression)(?:\s|$)/i, reason: '禁止 Invoke-Expression / iex' },
  { re: /[\\/]\.yuanbao-local-agent(?:[\\/]|$|\s)/i, reason: '禁止命令访问 .yuanbao-local-agent 配置目录' },
  { re: /[\\/]\.(?:ssh|aws)(?:[\\/]|$|\s)/i, reason: '禁止命令访问敏感凭据目录' },
];

const GIT_DANGEROUS_FLAGS = [
  '-c',
  '--config-env',
  '--exec-path',
  '--git-dir',
  '--work-tree',
  '--ext-diff',
  '--paginate',
  '--output',
];

const GIT_BRANCH_SAFE_FLAGS = new Set(['-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--list', '--show-current']);

function splitSimpleTokens(cmd) {
  const s = String(cmd || '').trim();
  if (!s || META_CHARS_RE.test(s) || /["']/.test(s)) return null;
  return s.split(/\s+/).filter(Boolean);
}

function isSafeL0Command(tokens) {
  if (!tokens || tokens.length === 0) return false;
  const bin = path.basename(tokens[0]).toLowerCase().replace(/\.exe$/i, '');
  const rest = tokens.slice(1);

  if (bin === 'git') {
    if (rest.length === 0) return false;
    for (const a of rest) {
      const low = a.toLowerCase();
      for (const bad of GIT_DANGEROUS_FLAGS) {
        if (low === bad || low.startsWith(`${bad}=`)) return false;
      }
    }
    const sub = rest[0].toLowerCase();
    if (sub === 'status' || sub === 'rev-parse') return true;
    if (sub === 'diff' || sub === 'log') return true;
    if (sub === 'branch') {
      return rest.slice(1).every((a) => GIT_BRANCH_SAFE_FLAGS.has(a));
    }
    return false;
  }

  if (bin === 'node' || bin === 'npm' || bin === 'pnpm' || bin === 'yarn') {
    return rest.length === 1 && (rest[0] === '-v' || rest[0] === '--version');
  }
  if (bin === 'python' || bin === 'python3') {
    return rest.length === 1 && (rest[0] === '-V' || rest[0] === '--version');
  }
  if (bin === 'where') {
    return rest.length === 1 && /^[A-Za-z0-9_.-]+$/.test(rest[0]);
  }
  return false;
}

function isL1DevCommand(tokens, cwdInsideWorkspace) {
  if (!tokens || tokens.length === 0 || !cwdInsideWorkspace) return false;
  const bin = path.basename(tokens[0]).toLowerCase().replace(/\.(exe|cmd|bat)$/i, '');
  const rest = tokens.slice(1);
  if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn') {
    const s1 = (rest[0] || '').toLowerCase();
    const s2 = (rest[1] || '').toLowerCase();
    if (['test', 't', 'build', 'lint', 'check', 'format'].includes(s1)) return true;
    if (s1 === 'run' && ['test', 'build', 'lint', 'check', 'format', 'typecheck'].includes(s2)) return true;
    return false;
  }
  if (bin === 'pytest' || bin === 'tsc' || bin === 'eslint' || bin === 'prettier') return true;
  if (bin === 'cargo' && ['check', 'test', 'fmt', 'clippy', 'build'].includes((rest[0] || '').toLowerCase())) return true;
  if (bin === 'go' && ['test', 'vet', 'build'].includes((rest[0] || '').toLowerCase())) return true;
  if (bin === 'git') {
    for (const a of rest) {
      const low = a.toLowerCase();
      for (const bad of GIT_DANGEROUS_FLAGS) {
        if (low === bad || low.startsWith(`${bad}=`)) return false;
      }
    }
    const sub = (rest[0] || '').toLowerCase();
    if (sub === 'add' || sub === 'commit') return true;
    if (sub === 'checkout' && rest[1] === '-b') return true;
    if (sub === 'switch' && rest[1] === '-c') return true;
    return false;
  }
  if (bin === 'node' || bin === 'python' || bin === 'python3') {
    if (rest.length === 0) return false;
    const forbidden = new Set(['-e', '--eval', '-p', '--print', '-r', '--require', '--import', '--loader', '-c', '-m', '-i']);
    if (rest.some((a) => forbidden.has(a) || a.startsWith('--eval=') || a.startsWith('--require='))) return false;
    const script = rest.find((a) => !a.startsWith('-'));
    return Boolean(script && !path.isAbsolute(script) && !script.includes('..'));
  }
  return false;
}

/** 纯静态命令分级器：fail-safe 原则，未知或含复杂语法默认升为 L2。 */
export function classifyShellCommand(command, { cwdInsideWorkspace = true, background = false } = {}) {
  const s = String(command || '').trim();
  if (!s) return { level: 'L2', reason: '空命令' };

  for (const p of L3_PATTERNS) {
    if (p.re.test(s)) {
      return { level: 'L3', reason: p.reason };
    }
  }

  if (background) {
    return { level: 'L2', reason: '后台常驻任务需确认' };
  }

  const tokens = splitSimpleTokens(s);
  if (tokens && isSafeL0Command(tokens)) {
    return { level: 'L0', reason: '只读白名单命令', l0Argv: { exe: tokens[0], args: tokens.slice(1) } };
  }

  if (tokens && isL1DevCommand(tokens, cwdInsideWorkspace)) {
    return { level: 'L1', reason: '工作区内常规开发/测试命令' };
  }

  return { level: 'L2', reason: '含管道/重定向/未知参数或工作区外命令' };
}

export function createRiskEngine({ cfg, policy, now = Date.now } = {}) {
  let mode = cfg?.risk?.mode === 'guarded' ? 'guarded' : 'full';
  const grants = new Map(); // `${sessionId}|${workspaceEpoch}` -> { write: bool, shell: bool, updatedAt }
  const ttlMs = () => (cfg?.risk?.sessionGrantTtlMinutes || 120) * 60 * 1000;

  function setMode(next) {
    if (next !== 'full' && next !== 'guarded') return false;
    mode = next;
    if (policy && typeof policy.setMode === 'function') policy.setMode(next);
    grants.clear();
    return true;
  }

  function sweep() {
    const t = now();
    const ttl = ttlMs();
    for (const [k, v] of grants) {
      if (t - v.updatedAt > ttl) grants.delete(k);
    }
  }

  function getGrant(sessionId, workspaceEpoch) {
    sweep();
    if (!sessionId || sessionId === 'anon') return { write: false, shell: false };
    return grants.get(`${sessionId}|${workspaceEpoch}`) || { write: false, shell: false };
  }

  function grantSession(sessionId, workspaceEpoch, scope) {
    if (!sessionId || sessionId === 'anon') return false;
    if (scope !== 'write' && scope !== 'shell') return false;
    const key = `${sessionId}|${workspaceEpoch}`;
    const cur = grants.get(key) || { write: false, shell: false, updatedAt: now() };
    cur[scope] = true;
    cur.updatedAt = now();
    grants.set(key, cur);
    return true;
  }

  function resetGrants() {
    grants.clear();
  }

  function classifyTool({ name, args = {}, insideWorkspace = true, sessionId = 'anon', workspaceEpoch = 1, effectiveMode = null, prepared = null }) {
    const em = effectiveMode || (mode === 'full' ? 'bypass' : 'default');
    if (em === 'plan') {
      return { mode: 'plan', level: 'L3', denied: true, needsConfirmation: false, reason: 'plan 模式只允许本地只读', sessionScope: null };
    }
    if (em === 'bypass') {
      if (mode !== 'full') {
        return { mode: 'guarded', level: 'L2', denied: true, needsConfirmation: false, reason: 'bypass 需要 risk.mode=full', sessionScope: null };
      }
      return {
        mode: 'full',
        level: 'L0',
        needsConfirmation: false,
        sessionScope: null,
        l0Argv: null,
      };
    }

    const grant = getGrant(sessionId, workspaceEpoch);

    // 固定 L0 只读工具
    if (['list_files', 'glob_files', 'grep_search', 'read_file', 'read_doc', 'read_result', 'web_fetch', 'skill'].includes(name)) {
      return { mode: 'guarded', level: 'L0', needsConfirmation: false, sessionScope: null };
    }

    if (name === 'memory') {
      const action = args.action || 'get';
      if (action === 'get') return { mode: 'guarded', level: 'L0', needsConfirmation: false, sessionScope: null };
      const auto = Boolean(cfg?.risk?.autoApproveL1Write) || grant.write;
      return { mode: 'guarded', level: 'L1', needsConfirmation: !auto, sessionScope: 'write' };
    }

    if (name === 'shell_job') {
      const act = args.action || 'status';
      if (act === 'status' || act === 'logs') {
        return { mode: 'guarded', level: 'L0', needsConfirmation: false, sessionScope: null };
      }
      const auto = Boolean(cfg?.risk?.autoApproveL1Shell) || grant.shell;
      return { mode: 'guarded', level: 'L1', needsConfirmation: !auto, sessionScope: 'shell' };
    }

    if (name === 'edit_file' || name === 'write_file' || name === 'apply_patch') {
      if (!insideWorkspace) {
        return { mode: 'guarded', level: 'L2', needsConfirmation: true, sessionScope: null, reason: '工作区外允许根内写入' };
      }
      if (em === 'acceptEdits') {
        return { mode: 'guarded', level: 'L1', needsConfirmation: false, sessionScope: 'write', reason: 'acceptEdits 自动放行' };
      }
      const auto = Boolean(cfg?.risk?.autoApproveL1Write) || grant.write;
      return { mode: 'guarded', level: 'L1', needsConfirmation: !auto, sessionScope: 'write' };
    }

    if (name === 'move_file' || name === 'delete_file') {
      return { mode: 'guarded', level: 'L2', needsConfirmation: true, sessionScope: null };
    }

    if (name === 'git') {
      const level = prepared?.riskLevel || 'L2';
      if (level === 'L0') return { mode: 'guarded', level: 'L0', needsConfirmation: false, sessionScope: null };
      if (level === 'L1') {
        const auto = Boolean(cfg?.risk?.autoApproveL1Write) || grant.write;
        return { mode: 'guarded', level: 'L1', needsConfirmation: !auto, sessionScope: 'write' };
      }
      return { mode: 'guarded', level: 'L2', needsConfirmation: true, sessionScope: null };
    }

    if (name === 'run_shell') {
      const c = classifyShellCommand(args.command, {
        cwdInsideWorkspace: insideWorkspace,
        background: Boolean(args.background),
      });
      if (c.level === 'L3') {
        return { mode: 'guarded', level: 'L3', denied: true, reason: c.reason, sessionScope: null };
      }
      if (c.level === 'L0') {
        return { mode: 'guarded', level: 'L0', needsConfirmation: false, l0Argv: c.l0Argv, sessionScope: null };
      }
      if (c.level === 'L1') {
        const auto = Boolean(cfg?.risk?.autoApproveL1Shell) || grant.shell;
        return { mode: 'guarded', level: 'L1', needsConfirmation: !auto, sessionScope: 'shell', reason: c.reason };
      }
      return { mode: 'guarded', level: 'L2', needsConfirmation: true, sessionScope: null, reason: c.reason };
    }

    return { mode: 'guarded', level: 'L2', needsConfirmation: true, sessionScope: null };
  }

  return {
    getMode: () => mode,
    setMode,
    getGrant,
    grantSession,
    resetGrants,
    classifyTool,
  };
}
