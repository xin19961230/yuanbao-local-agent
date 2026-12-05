// grep_search：基于 @vscode/ripgrep（优先系统 PATH rg，无 rg 时 Node 扫描回退）；固定 -e query -- target 防选项注入。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { rgPath as pkgRgPath } from '@vscode/ripgrep';
import { DEFAULT_IGNORE_DIRS, decodeText, fail, globToRegExp, parentHint, resolveToolPath, statSafe } from './common.js';

let cachedRg = undefined;

export function resolveRgBinary() {
  if (cachedRg !== undefined) return cachedRg;
  try {
    const out = execFileSync('where', ['rg'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first && fs.existsSync(first)) {
      cachedRg = first;
      return cachedRg;
    }
  } catch {}
  if (pkgRgPath && fs.existsSync(pkgRgPath)) {
    cachedRg = pkgRgPath;
    return cachedRg;
  }
  cachedRg = null;
  return null;
}

function fallbackSearch({ targetAbs, isFile, query, glob, regex, caseSensitive, maxMatches }) {
  let matcher;
  if (regex) {
    try {
      matcher = new RegExp(query, caseSensitive ? '' : 'i');
    } catch (e) {
      fail('BAD_REQUEST', `非法正则：${e.message}`);
    }
  }
  const needle = caseSensitive ? query : query.toLowerCase();
  const globRe = glob ? globToRegExp(glob) : null;
  const matches = [];
  let truncated = false;

  const scanFile = (fileAbs, relName) => {
    if (truncated) return;
    const st = statSafe(fileAbs);
    if (!st || !st.isFile() || st.size > 4 * 1024 * 1024) return;
    const buf = fs.readFileSync(fileAbs);
    if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) return;
    const lines = decodeText(buf).text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let col = -1;
      if (matcher) {
        const m = matcher.exec(line);
        if (m) col = m.index + 1;
      } else {
        const hay = caseSensitive ? line : line.toLowerCase();
        const idx = hay.indexOf(needle);
        if (idx >= 0) col = idx + 1;
      }
      if (col > 0) {
        matches.push({ file: relName, line: i + 1, col, text: line.slice(0, 400) });
        if (matches.length >= maxMatches) {
          truncated = true;
          return;
        }
      }
    }
  };

  if (isFile) {
    scanFile(targetAbs, path.basename(targetAbs));
  } else {
    const walk = (dir, depth) => {
      if (truncated || depth > 16) return;
      let ents;
      try {
        ents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of ents) {
        if (DEFAULT_IGNORE_DIRS.has(ent.name)) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full, depth + 1);
        else if (ent.isFile()) {
          const rel = path.relative(targetAbs, full).replace(/\\/g, '/');
          if (globRe && !globRe.test(rel)) continue;
          scanFile(full, rel);
        }
      }
    };
    walk(targetAbs, 0);
  }
  return { matches, truncated };
}

export const grepSearch = {
  name: 'grep_search',
  risk: 'read',
  description: '代码全文检索（基于 ripgrep，遵守 .gitignore）',
  params: {
    query: 'string',
    path: 'string?',
    glob: 'string?',
    regex: 'boolean?',
    case_sensitive: 'boolean?',
    context_lines: 'number?',
    max_matches: 'number?',
  },
  run(args, ctx) {
    if (typeof args.query !== 'string' || args.query.length === 0 || args.query.includes('\0')) {
      fail('BAD_REQUEST', 'query 必须是非空字符串');
    }
    if (args.glob !== undefined) {
      if (typeof args.glob !== 'string' || !args.glob.trim() || /[\0\r\n]/.test(args.glob)) {
        fail('BAD_REQUEST', 'glob 必须是非空单行字符串');
      }
    }
    const rawPath = args.path === undefined || args.path === '' ? '.' : args.path;
    const target = resolveToolPath(ctx, rawPath, { write: false });
    const st = statSafe(target.abs);
    if (!st) fail('NOT_FOUND', `路径不存在：${target.abs}`, parentHint(target.abs));

    const regex = Boolean(args.regex);
    const caseSensitive = Boolean(args.case_sensitive);
    const ctxLines = Math.min(Math.max(Number(args.context_lines) ?? 1, 0), 5);
    const maxMatches = Math.min(Math.max(Number(args.max_matches) || 100, 1), 300);

    const rgBin = resolveRgBinary();
    if (!rgBin) {
      const fb = fallbackSearch({
        targetAbs: target.abs,
        isFile: st.isFile(),
        query: args.query,
        glob: args.glob?.trim(),
        regex,
        caseSensitive,
        maxMatches,
      });
      return {
        root: target.abs,
        matches: fb.matches,
        truncated: fb.truncated,
        more: fb.truncated,
      };
    }

    const rgArgs = [
      '--json',
      '--no-follow',
      caseSensitive ? '--case-sensitive' : '--ignore-case',
    ];
    if (!regex) rgArgs.push('--fixed-strings');
    if (ctxLines > 0) rgArgs.push('-C', String(ctxLines));
    if (args.glob) rgArgs.push(`--glob=${args.glob.trim()}`);
    for (const ig of DEFAULT_IGNORE_DIRS) rgArgs.push(`--glob=!${ig}/**`);
    rgArgs.push('-e', args.query, '--', target.abs);

    let stdout = '';
    try {
      stdout = execFileSync(rgBin, rgArgs, {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 20000,
        maxBuffer: 12 * 1024 * 1024,
      });
    } catch (err) {
      if (err.status === 1) {
        stdout = '';
      } else if (err.status === 2) {
        fail('BAD_REQUEST', `检索失败：${String(err.stderr || err.message).slice(0, 300)}`);
      } else {
        const fb = fallbackSearch({
          targetAbs: target.abs,
          isFile: st.isFile(),
          query: args.query,
          glob: args.glob?.trim(),
          regex,
          caseSensitive,
          maxMatches,
        });
        return { root: target.abs, matches: fb.matches, truncated: fb.truncated, more: fb.truncated };
      }
    }

    const matches = [];
    let truncated = false;
    for (const line of stdout.split(/\r?\n/)) {
      if (!line) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.type !== 'match') continue;
      const absFile = ev.data?.path?.text;
      if (!absFile) continue;
      const checked = ctx.policy.resolve(absFile, { write: false });
      if (!checked.ok) continue;

      const rel = st.isFile() ? path.basename(target.abs) : path.relative(target.abs, checked.abs).replace(/\\/g, '/');
      const sub = ev.data.submatches && ev.data.submatches[0];
      const text = String(ev.data.lines?.text || '').replace(/\r?\n$/, '').slice(0, 400);
      matches.push({
        file: rel,
        line: ev.data.line_number,
        col: sub ? sub.start + 1 : 1,
        text,
      });
      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }
    }

    return {
      root: target.abs,
      matches,
      truncated,
      more: truncated,
    };
  },
};
