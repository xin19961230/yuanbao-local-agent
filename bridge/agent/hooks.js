// Hooks：用户配置的本地脚本钩子；失败可阻断工具（preTool），postTool 失败只告警。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

function normalize(h) {
  return typeof h === 'string' ? { command: h } : h && typeof h === 'object' ? h : null;
}

function matches(match, tool) {
  if (!match || match === '*') return true;
  return String(match)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(tool);
}

export function createHookRunner({ cfg, workspace } = {}) {
  async function run(event, context = {}) {
    const list = Array.isArray(cfg?.hooks?.[event]) ? cfg.hooks[event] : [];
    if (!list.length) return { ok: true, outputs: [] };
    const cwd = context.cwd || workspace?.activeWorkspace || process.cwd();
    const outputs = [];
    for (const raw of list) {
      const h = normalize(raw);
      if (!h || !h.command) continue;
      if ((event === 'preTool' || event === 'postTool') && !matches(h.match, context.tool)) continue;
      const timeout = Math.min(Math.max(Number(h.timeoutMs) || 10000, 1000), 60000);
      let stdout = '';
      let stderr = '';
      let code = 0;
      try {
        const r = await execFileP(
          'powershell.exe',
          ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', String(h.command)],
          {
            cwd,
            timeout,
            windowsHide: true,
            maxBuffer: 1024 * 1024,
            encoding: 'utf8',
            env: {
              ...process.env,
              YBA_EVENT: event,
              YBA_TOOL: context.tool || '',
              YBA_ARGS: JSON.stringify(context.args || {}).slice(0, 8000),
              YBA_RUN_ID: context.runId || '',
              YBA_WORKSPACE: cwd,
            },
          },
        );
        stdout = r.stdout || '';
        stderr = r.stderr || '';
      } catch (err) {
        stdout = err.stdout || '';
        stderr = err.stderr || '';
        code = err.killed ? 124 : Number(err.code) || 1;
      }
      const text = `${stdout}${stderr ? `\n${stderr}` : ''}`.trim().slice(0, 4000);
      outputs.push({ event, code, text });
      if (code !== 0 && h.blocking !== false) {
        return { ok: false, code: 'HOOK_DENIED', message: `${event} hook 失败（exit ${code}）`, output: text, outputs };
      }
    }
    return { ok: true, outputs };
  }

  return { run };
}
