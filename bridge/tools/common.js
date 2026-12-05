// 工具共享辅助：ToolError、路径解析封装、编码解码、指纹、gitignore 基础过滤与原子写。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class ToolError extends Error {
  constructor(code, message, hint) {
    super(message);
    this.code = code;
    this.hint = hint;
  }
}

export function fail(code, message, hint) {
  throw new ToolError(code, message, hint);
}

export function parentHint(absPath) {
  const parent = path.dirname(absPath);
  return (
    `父目录：${parent}；可以先用 list_files / glob_files 确认实际路径（只读场景允许尝试一次）。` +
    '如果本 run 前面已经 move_file / delete_file 过该路径，请改用新路径，不要对旧路径重复操作。'
  );
}

export function resolveToolPath(ctx, rawPath, opts = {}) {
  const r = ctx.workspace
    ? ctx.workspace.resolvePath(rawPath, opts)
    : ctx.policy.resolve(rawPath, opts);
  if (!r.ok) fail(r.code, r.message, r.hint);
  return r;
}

export function statSafe(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

export function fingerprint(p) {
  try {
    const st = fs.statSync(p, { bigint: true });
    return {
      exists: true,
      isDir: st.isDirectory(),
      size: Number(st.size),
      mtimeMs: Number(st.mtimeMs),
      dev: String(st.dev),
      ino: String(st.ino),
    };
  } catch {
    return { exists: false };
  }
}

export function sameFingerprint(a, b) {
  if (!a || !b) return false;
  if (a.exists !== b.exists) return false;
  if (!a.exists) return true;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    Math.abs(a.mtimeMs - b.mtimeMs) <= 1 &&
    Boolean(a.isDir) === Boolean(b.isDir)
  );
}

export function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(p) {
  return sha256Buf(fs.readFileSync(p));
}

export function readSmall(p, limit = 8 * 1024 * 1024) {
  const st = fs.statSync(p);
  if (!st.isFile() || st.size > limit) return null;
  return fs.readFileSync(p);
}

/** UTF-8（含 BOM）优先；非法 UTF-8 自动回退 GBK。 */
export function decodeText(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.subarray(3).toString('utf8'), encoding: 'utf-8-bom', hasBom: true };
  }
  for (let cut = 0; cut <= 3 && cut < buf.length; cut++) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, buf.length - cut));
      return { text, encoding: 'utf-8', hasBom: false };
    } catch {
      /* 继续尝试 */
    }
  }
  try {
    return { text: new TextDecoder('gbk').decode(buf), encoding: 'gbk', hasBom: false };
  } catch {
    return { text: buf.toString('utf8'), encoding: 'utf-8', hasBom: false };
  }
}

export function wildcardToRegExp(pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
}

/** 支持 `src/**\/*.ts` 与 `*.ts` 的路径 glob 匹配。 */
export function globToRegExp(pattern) {
  const norm = String(pattern || '*').replace(/\\/g, '/').replace(/^\.\//, '');
  let out = '';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      out += '\\' + ch;
    } else {
      out += ch;
    }
  }
  if (!norm.includes('/')) {
    return new RegExp(`(?:^|/)${out}$`, 'i');
  }
  return new RegExp(`^${out}$`, 'i');
}

export const DEFAULT_IGNORE_DIRS = new Set(['.git', 'node_modules', 'dist', '.yba-trash']);

export function relDisplay(ctx, absPath) {
  const base = ctx.workspace && ctx.workspace.activeWorkspace;
  if (base) {
    const rel = path.relative(base, absPath);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, '/');
    }
  }
  return absPath;
}

export function atomicWriteSync(absPath, buf) {
  const tmp = path.join(path.dirname(absPath), `.${path.basename(absPath)}.${crypto.randomBytes(3).toString('hex')}.yba-tmp`);
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, buf);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, absPath);
}
