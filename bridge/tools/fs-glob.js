// glob_files：按 glob 快速定位文件路径与修改时间（优先 rg --files，缺失时 Node 递归回退）。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_IGNORE_DIRS, fail, globToRegExp, parentHint, resolveToolPath, statSafe } from './common.js';
import { resolveRgBinary } from './fs-grep.js';

export const globFiles = {
  name: 'glob_files',
  risk: 'read',
  description: '按 glob 快速定位文件路径与修改时间',
  params: { pattern: 'string', path: 'string?', max: 'number?' },
  run(args, ctx) {
    if (typeof args.pattern !== 'string' || !args.pattern.trim() || /[\0\r\n]/.test(args.pattern)) {
      fail('BAD_REQUEST', 'pattern 必须是非空单行字符串');
    }
    const rawPath = args.path === undefined || args.path === '' ? '.' : args.path;
    const target = resolveToolPath(ctx, rawPath, { write: false });
    const st = statSafe(target.abs);
    if (!st) fail('NOT_FOUND', `目录不存在：${target.abs}`, parentHint(target.abs));
    if (!st.isDirectory()) fail('NOT_A_DIR', `不是目录：${target.abs}`);

    const max = Math.min(Math.max(Number(args.max) || 200, 1), 500);
    const globPattern = args.pattern.trim();
    if (globPattern.startsWith('-')) fail('BAD_REQUEST', 'pattern 不能以 - 开头');

    const rgBin = resolveRgBinary();
    let relMatches = null;
    if (rgBin) {
      try {
        const rgArgs = ['--files', '--no-follow', `--glob=${globPattern}`];
        for (const ig of DEFAULT_IGNORE_DIRS) rgArgs.push(`--glob=!${ig}/**`);
        rgArgs.push('--', target.abs);
        const out = execFileSync(
          rgBin,
          rgArgs,
          { encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
        );
        relMatches = out
          .split(/\r?\n/)
          .filter(Boolean)
          .map((p) => path.relative(target.abs, p).replace(/\\/g, '/'));
      } catch (err) {
        if (err.status === 1) relMatches = [];
        else relMatches = null;
      }
    }

    if (!relMatches) {
      relMatches = [];
      const re = globToRegExp(globPattern);
      const walk = (dir, depth) => {
        if (depth > 16 || relMatches.length >= max * 4) return;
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
            const rel = path.relative(target.abs, full).replace(/\\/g, '/');
            if (re.test(rel)) relMatches.push(rel);
          }
        }
      };
      walk(target.abs, 0);
    }

    const filtered = [];
    for (const rel of relMatches) {
      if (rel.split('/').some((seg) => DEFAULT_IGNORE_DIRS.has(seg) || seg.toLowerCase() === '.yba-trash')) continue;
      const full = path.resolve(target.abs, rel);
      const checked = ctx.policy.resolve(full, { write: false });
      if (!checked.ok) continue;
      const s = statSafe(checked.abs);
      if (!s) continue;
      filtered.push({ path: rel, size: s.size, mtime: s.mtimeMs });
    }
    filtered.sort((a, b) => b.mtime - a.mtime);
    const truncated = filtered.length > max;
    return {
      dir: target.abs,
      pattern: globPattern,
      files: filtered.slice(0, max),
      truncated,
      more: truncated,
    };
  },
};
