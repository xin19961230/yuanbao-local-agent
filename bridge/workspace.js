// 多项目工作区管理：activeWorkspace、workspaceEpoch、相对路径解析与 Git/目录摘要。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalish, precheckPathInput } from './policy.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.yba-trash']);

function pickInitialWorkspace(cfg, policy) {
  const candidates = [];
  if (cfg.defaultWorkspace) candidates.push(cfg.defaultWorkspace);
  for (const w of cfg.workspaces || []) {
    if (w && typeof w.path === 'string') candidates.push(w.path);
  }
  for (const r of cfg.allowedRoots || []) candidates.push(r);
  for (const c of candidates) {
    const res = policy.resolve(c, { write: false });
    if (res.ok && res.abs) {
      try {
        if (fs.statSync(res.abs).isDirectory()) return res.abs;
      } catch {}
    }
  }
  return '';
}

/**
 * 文件夹选择器脚本：路径以 base64(UTF-16LE) 回传。
 * Windows PowerShell 5.1 把 [Console]::Out 重定向到管道时用 OEM 代码页（中文机器为 GBK），
 * Node 却按 UTF-8 解码，中文目录会变成乱码，随后 statSync 报"目录不存在"。
 * base64 只含 ASCII，彻底绕开代码页。
 */
export function buildBrowseScript() {
  return `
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
if ($r -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.Write([Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($d.SelectedPath)))
}
`;
}

/** 解码选择器输出；兼容旧版直接输出的裸路径。 */
export function decodePowerShellPath(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return '';
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(raw) && raw.length % 4 === 0) {
    try {
      const text = Buffer.from(raw, 'base64').toString('utf16le').replace(/\u0000+$/g, '').trim();
      if (text) return text;
    } catch {}
  }
  return raw;
}

export function createWorkspaceManager({ cfg, policy, onChange = () => {} } = {}) {
  let activeWorkspace = pickInitialWorkspace(cfg, policy);
  let workspaceEpoch = 1;

  function listWorkspaces() {
    const seen = new Set();
    const out = [];
    const add = (name, rawPath) => {
      if (!rawPath) return;
      const key = canonicalish(rawPath);
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ name: name || path.basename(rawPath) || rawPath, path: rawPath });
    };
    for (const w of cfg.workspaces || []) {
      if (w && w.path) add(w.name, w.path);
    }
    for (const r of cfg.allowedRoots || []) add(path.basename(r) || r, r);
    if (activeWorkspace) add(path.basename(activeWorkspace) || activeWorkspace, activeWorkspace);
    return out;
  }

  /**
   * 相对路径优先解析：先预检，相对路径需有 activeWorkspace；绝对路径直接走 policy。
   */
  function resolvePath(input, opts = {}) {
    const pre = precheckPathInput(input);
    if (!pre.ok) return pre;
    if (pre.isAbsoluteWin) {
      return policy.resolve(input, opts);
    }
    if (!activeWorkspace) {
      return {
        ok: false,
        code: 'NO_ACTIVE_WORKSPACE',
        message: '未选定活动工作区，无法解析相对路径',
        hint: '请在侧边面板选择 activeWorkspace 或传完整 Windows 盘符路径',
      };
    }
    const joined = path.resolve(activeWorkspace, input);
    return policy.resolve(joined, opts);
  }

  function isInsideActiveWorkspace(canonicalPath) {
    if (!activeWorkspace || !canonicalPath) return false;
    const base = canonicalish(activeWorkspace).replace(/[\\/]+$/, '');
    const c = canonicalish(canonicalPath);
    return c === base || c.startsWith(`${base}\\`) || c.startsWith(`${base}/`);
  }

  function select(targetPath) {
    const res = resolvePath(targetPath, { write: false });
    if (!res.ok) return res;
    let st;
    try {
      st = fs.statSync(res.abs);
    } catch {
      return { ok: false, code: 'NOT_FOUND', message: `工作区目录不存在：${res.abs}` };
    }
    if (!st.isDirectory()) {
      return { ok: false, code: 'NOT_A_DIR', message: `不是目录：${res.abs}` };
    }
    activeWorkspace = res.abs;
    workspaceEpoch++;
    onChange({ activeWorkspace, workspaceEpoch });
    return {
      ok: true,
      activeWorkspace,
      workspaceEpoch,
      git: gitSummary(activeWorkspace),
    };
  }

  function gitSummary(dir = activeWorkspace) {
    if (!dir) return null;
    try {
      const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: dir,
        timeout: 1500,
        windowsHide: true,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const statusOut = execFileSync('git', ['status', '--porcelain'], {
        cwd: dir,
        timeout: 1500,
        windowsHide: true,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const dirtyCount = statusOut ? statusOut.split(/\r?\n/).filter(Boolean).length : 0;
      return { branch, dirtyCount };
    } catch {
      return null;
    }
  }

  function treeSummary(maxDepth = 2, maxEntries = 80) {
    if (!activeWorkspace) return '';
    const lines = [];
    function walk(dir, depth, prefix) {
      if (depth > maxDepth || lines.length >= maxEntries) return;
      let ents;
      try {
        ents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return;
      }
      for (const ent of ents) {
        if (lines.length >= maxEntries) return;
        if (SKIP_DIRS.has(ent.name)) continue;
        const isDir = ent.isDirectory();
        lines.push(`${prefix}${ent.name}${isDir ? '/' : ''}`);
        if (isDir && depth < maxDepth) {
          walk(path.join(dir, ent.name), depth + 1, `${prefix}  `);
        }
      }
    }
    walk(activeWorkspace, 1, '');
    return lines.join('\n');
  }

  function info() {
    return {
      allowedRoots: cfg.allowedRoots || [],
      workspaces: listWorkspaces(),
      activeWorkspace,
      workspaceEpoch,
      git: gitSummary(),
    };
  }

  return {
    get activeWorkspace() {
      return activeWorkspace;
    },
    get workspaceEpoch() {
      return workspaceEpoch;
    },
    resolvePath,
    isInsideActiveWorkspace,
    select,
    gitSummary,
    treeSummary,
    info,
  };
}
