// 配置加载与默认值。测试通过 YBA_HOME 指向临时目录，避免污染真实用户配置。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BRIDGE_DIR = HERE;
export const REPO_ROOT = path.dirname(HERE);
export const CONFIG_VERSION = 4;

export function homeDir() {
  if (process.env.YBA_HOME) return path.resolve(process.env.YBA_HOME);
  return path.join(os.homedir(), '.yuanbao-local-agent');
}

export function configPath() {
  return path.join(homeDir(), 'config.json');
}

export const DEFAULT_RISK = {
  mode: 'full',
  allowSelfModify: false,
  autoApproveL1Write: false,
  autoApproveL1Shell: false,
  sessionGrantTtlMinutes: 120,
  approvalTtlSeconds: 120,
  l2ConfirmDelayMs: 500,
};

export const DEFAULT_SHELL = {
  defaultShell: 'powershell',
  fastWaitMs: 2000,
  defaultTimeoutMs: 60000,
  maxTimeoutMs: 300000,
  maxBackgroundJobs: 4,
  maxBackgroundTtlMs: 1800000,
};

export const DEFAULT_LIMITS = {
  maxResultCharsPerMessage: 10000,
  maxReadChars: 6000,
  maxReadFileBytes: 16 * 1024 * 1024,
  maxLineChars: 1000,
  maxCmdOutputBytes: 65536,
  maxListEntries: 300,
  maxInputChars: 10000,
  maxStepsPerRun: 20,
  stepTimeoutMs: 360000,
  runTimeoutMs: 1200000,
  rateLimitPerMinute: 120,
  controlRateLimitPerMinute: 300,
  maxInflight: 8,
  maxPending: 3,
  maxSnapshots: 50,
  maxSnapshotBytes: 8 * 1024 * 1024,
  maxRequestBodyBytes: 2 * 1024 * 1024,
};

export const DEFAULT_AGENT = {
  enabled: true,
  maxSteps: 40,
  maxRunMs: 14400000,
  maxConcurrentRuns: 1,
  defaultMode: 'auto',
  requirePlanBeforeWrite: true,
  requireRewindableWrites: true,
  planNudgeLimit: 2,
  maxCallsPerTurn: 3,
  maxConsecutiveSame: 3,
  steerEnabled: true,
  stopSettleMs: 2000,
};

export const DEFAULT_DRIVER = {
  pollWaitSeconds: 20,
  controlWaitSeconds: 20,
  leaseTtlMs: 30000,
  heartbeatMs: 10000,
  maxReplyBytes: 524288,
  commandTimeoutMs: 360000,
  maxSendRetriesBeforeSend: 1,
};

export const DEFAULT_CONTEXT = {
  promptBudgetChars: 9000,
  deltaBudgetChars: 2500,
  refreshEverySteps: 6,
  refreshBudgetChars: 6000,
  handoverAtChars: 90000,
  handoverBudgetChars: 7500,
  toolDigestChars: 2200,
  inlineResultChars: 2500,
  spoolPreviewChars: 600,
  keepRecentTurns: 12,
  guardrailMaxChars: 16000,
  handleThreshold: 20,
  handleLimit: 150,
  handleTtlMinutes: 30,
};

export const DEFAULT_PRIVACY = { redactSecrets: true, denyGlobs: [] };

export const DEFAULT_WEB = {
  enabled: true,
  maxBytes: 2097152,
  timeoutMs: 20000,
  maxRedirects: 3,
  allowedPorts: [80, 443, 8080, 8443],
  domainAllowlist: [],
};

export const DEFAULT_GIT = { enabled: true, maxOutputChars: 12000, timeoutMs: 20000 };

export const DEFAULT_MEMORY = {
  projectFile: '',
  globalFile: '',
  legacyProjectFile: '.yba/MEMORY.md',
  injectChars: 2000,
  maxChars: 8000,
};

export const DEFAULT_SKILLS = { dir: '.yba/skills', maxSkills: 50, maxContentChars: 8000 };

export const DEFAULT_HOOKS = { runStart: [], preTool: [], postTool: [], runEnd: [] };

export function defaultDeniedPaths() {
  const sysDrive = process.env.SystemDrive || 'C:';
  const home = os.homedir();
  const localApp = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const out = [
    path.join(sysDrive + '\\', 'Windows'),
    path.join(sysDrive + '\\', 'Program Files'),
    path.join(sysDrive + '\\', 'Program Files (x86)'),
    path.join(home, '.ssh'),
    path.join(home, '.aws'),
    path.join(localApp, 'Google', 'Chrome', 'User Data'),
    path.join(localApp, 'Microsoft', 'Edge', 'User Data'),
  ];
  return out;
}

export function defaults() {
  return {
    configVersion: CONFIG_VERSION,
    port: 8765,
    token: crypto.randomBytes(16).toString('hex'),
    allowedRoots: [],
    workspaces: [],
    defaultWorkspace: '',
    deniedPaths: [
      path.join((process.env.SystemDrive || 'C:') + '\\', 'Windows'),
      path.join((process.env.SystemDrive || 'C:') + '\\', 'Program Files'),
      path.join((process.env.SystemDrive || 'C:') + '\\', 'Program Files (x86)'),
    ],
    risk: { ...DEFAULT_RISK },
    shell: { ...DEFAULT_SHELL },
    limits: { ...DEFAULT_LIMITS },
    agent: { ...DEFAULT_AGENT },
    driver: { ...DEFAULT_DRIVER },
    context: { ...DEFAULT_CONTEXT },
    privacy: { ...DEFAULT_PRIVACY },
    web: { ...DEFAULT_WEB },
    git: { ...DEFAULT_GIT },
    memory: { ...DEFAULT_MEMORY },
    skills: { ...DEFAULT_SKILLS },
    hooks: { ...DEFAULT_HOOKS },
    dashboard: { enabled: true },
    allowExtensionOrigins: true,
  };
}

/** 检测旧版 v2.1 配置字段并生成可读迁移提示。 */
export function detectLegacyConfig(raw) {
  if (!raw || typeof raw !== 'object') return [];
  const legacy = [];
  if (typeof raw.configVersion !== 'number' || raw.configVersion < CONFIG_VERSION) {
    legacy.push(`configVersion 缺失或低于 ${CONFIG_VERSION}`);
  }
  if ('approval' in raw) legacy.push('approval -> risk');
  if ('runCmd' in raw) legacy.push('runCmd -> shell / risk');
  if ('trashRoot' in raw) legacy.push('trashRoot（v3 固定使用同卷 .yba-trash）');
  return legacy;
}

/** 把用户配置合并到默认值上（深合并嵌套对象，数组保持显式覆盖）。 */
export function mergeConfig(base, patch) {
  if (!patch || typeof patch !== 'object') return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      base[k] &&
      typeof base[k] === 'object' &&
      !Array.isArray(base[k])
    ) {
      out[k] = mergeConfig(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  out.risk = { ...DEFAULT_RISK, ...(out.risk || {}) };
  out.shell = { ...DEFAULT_SHELL, ...(out.shell || {}) };
  out.limits = { ...DEFAULT_LIMITS, ...(out.limits || {}) };
  out.agent = { ...DEFAULT_AGENT, ...(out.agent || {}) };
  out.driver = { ...DEFAULT_DRIVER, ...(out.driver || {}) };
  out.context = { ...DEFAULT_CONTEXT, ...(out.context || {}) };
  out.privacy = { ...DEFAULT_PRIVACY, ...(out.privacy || {}) };
  out.web = { ...DEFAULT_WEB, ...(out.web || {}) };
  out.git = { ...DEFAULT_GIT, ...(out.git || {}) };
  out.memory = { ...DEFAULT_MEMORY, ...(out.memory || {}) };
  out.skills = { ...DEFAULT_SKILLS, ...(out.skills || {}) };
  out.hooks = { ...DEFAULT_HOOKS, ...(out.hooks || {}) };
  out.dashboard = { enabled: true, ...(out.dashboard || {}) };
  out.deniedPaths = Array.isArray(out.deniedPaths) ? out.deniedPaths : [];
  out.allowedRoots = Array.isArray(out.allowedRoots) ? out.allowedRoots : [];
  out.workspaces = Array.isArray(out.workspaces) ? out.workspaces : [];
  if (!['full', 'guarded'].includes(out.risk.mode)) out.risk.mode = 'full';
  return out;
}

export function loadConfig({ create = false, warnLegacy = true } = {}) {
  const file = configPath();
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new Error(`配置文件解析失败：${file}\n${err.message}`);
    }
  }
  if (raw && warnLegacy) {
    const legacy = detectLegacyConfig(raw);
    if (legacy.length) {
      process.stderr.write(
        `[yba] 检测到旧版 v2.x 配置文件（${file}）：${legacy.join('；')}。已保留 token/port/allowedRoots/deniedPaths 并以 v3 默认值运行，建议运行 npm run init -- --force 重建 v3 配置。\n`,
      );
    }
  }
  const cfg = mergeConfig(defaults(), raw);
  if (!raw && create) {
    saveConfig(cfg);
  }
  return cfg;
}

export function saveConfig(cfg) {
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

/** 内建硬拒绝（用于 guarded 模式）：系统敏感目录、配置目录，以及未允许自举时的 BRIDGE_DIR。 */
export function builtinDenies(cfg) {
  const list = [...defaultDeniedPaths(), homeDir()];
  if (cfg?.trashRoot) list.push(cfg.trashRoot);
  if (!cfg?.risk?.allowSelfModify) list.push(BRIDGE_DIR);
  return [...new Set(list)];
}
