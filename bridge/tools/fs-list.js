// list_files：列举目录树，默认跳过 .git / node_modules / dist / .yba-trash。
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_IGNORE_DIRS, fail, parentHint, resolveToolPath, statSafe, wildcardToRegExp } from './common.js';

export const listFiles = {
  name: 'list_files',
  risk: 'read',
  description: '列举目录树（默认跳过忽略目录）',
  params: { path: 'string?', depth: 'number?', include_ignored: 'boolean?', max: 'number?', pattern: 'string?', recursive: 'boolean?' },
  run(args, ctx) {
    const rawPath = args.path === undefined || args.path === '' ? '.' : args.path;
    const target = resolveToolPath(ctx, rawPath, { write: false });
    const st = statSafe(target.abs);
    if (!st) fail('NOT_FOUND', `目录不存在：${target.abs}`, parentHint(target.abs));
    if (!st.isDirectory()) fail('NOT_A_DIR', `不是目录：${target.abs}`);

    const limitMax = ctx.cfg?.limits?.maxListEntries || 300;
    const max = Math.min(Number(args.max) > 0 ? Number(args.max) : limitMax, limitMax);
    const maxDepth = args.recursive ? 8 : Math.min(Math.max(Number(args.depth) || 2, 1), 10);
    const includeIgnored = Boolean(args.include_ignored);
    const re = args.pattern ? wildcardToRegExp(args.pattern) : null;
    const files = [];
    let truncated = false;

    const walk = (dir, depth) => {
      if (truncated || depth > maxDepth) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return;
      }
      for (const ent of entries) {
        if (files.length >= max) {
          truncated = true;
          return;
        }
        if (ent.name === '.yba-trash') continue;
        if (!includeIgnored && DEFAULT_IGNORE_DIRS.has(ent.name)) continue;

        const full = path.join(dir, ent.name);
        const isDir = ent.isDirectory();
        if (!re || re.test(ent.name)) {
          const s = statSafe(full);
          files.push({
            name: ent.name,
            rel: path.relative(target.abs, full).replace(/\\/g, '/'),
            size: s ? s.size : 0,
            mtime: s ? s.mtimeMs : 0,
            isDir,
          });
        }
        if (isDir && depth < maxDepth) walk(full, depth + 1);
      }
    };

    walk(target.abs, 1);
    return {
      dir: target.abs,
      files,
      truncated,
      hint:
        files.length === 0
          ? '目录存在但没有匹配项：请确认 path、depth 或 pattern；不要据此推断环境不可达'
          : undefined,
    };
  },
};
