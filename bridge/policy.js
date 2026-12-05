// Windows 路径安全策略：预检 → 8步规范化 → realpath → full/guarded 双模式裁决。
// 所有工具必须通过 workspace/policy 拿到可操作路径，禁止直接用入参做 IO。
import fs from 'node:fs';
import path from 'node:path';

const DEVICE_NAMES = new Set([
  'con', 'prn', 'aux', 'nul', 'clock$',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

const SEP = path.sep;

function fail(code, message) {
  return { ok: false, code, message };
}

/**
 * 在 path.resolve(activeWorkspace, input) 之前执行的路径预检：
 * 拦截空串、NUL、UNC、设备命名空间、盘符相对路径（C:foo）、POSIX 根路径（/Windows）。
 */
export function precheckPathInput(input) {
  if (typeof input !== 'string' || input.length === 0) {
    return fail('BAD_REQUEST', 'path 必须是非空字符串');
  }
  if (input.includes('\0')) {
    return fail('PATH_DENIED', 'path 含 NUL 字节');
  }
  if (input.startsWith('\\\\') || input.startsWith('//')) {
    return fail('PATH_DENIED', '不接受 UNC / \\\\?\\ / \\\\.\\ 形式');
  }
  if (/^[A-Za-z]:(?![\\/])/.test(input)) {
    return fail('PATH_DENIED', '不接受盘符相对路径（如 C:foo.txt）');
  }
  if (/^[\\/]/.test(input)) {
    return fail('PATH_DENIED', '不接受无盘符的根路径（如 /Windows）');
  }
  return { ok: true, isAbsoluteWin: /^[A-Za-z]:[\\/]/.test(input) };
}

/**
 * 纯字符串级规范化：不触碰文件系统。
 * 顺序固定，任一失败即拒绝。
 */
export function normalizeWinPath(input) {
  const pre = precheckPathInput(input);
  if (!pre.ok) return pre;
  if (!pre.isAbsoluteWin) {
    return fail('PATH_DENIED', '只接受绝对盘符路径（如 D:\\dir\\file.txt）');
  }
  const win = input.replace(/\//g, '\\');
  if (win.startsWith('\\\\')) {
    return fail('PATH_DENIED', '不接受 UNC / \\\\?\\ / \\\\.\\ 形式');
  }

  const segments = win.split('\\');
  const drive = segments.shift(); // "D:"
  const cleaned = [drive];
  for (const raw of segments) {
    if (raw === '') continue; // 折叠重复分隔符
    if (raw === '.' || raw === '..') {
      cleaned.push(raw);
      continue;
    }
    if (raw.includes(':')) {
      return fail('PATH_DENIED', `不接受备用数据流（ADS）：${raw}`);
    }
    if (/[. ]$/.test(raw)) {
      return fail('PATH_DENIED', `路径段不得以点或空格结尾：${raw}`);
    }
    const base = raw.split('.')[0].toLowerCase();
    if (DEVICE_NAMES.has(base)) {
      return fail('PATH_DENIED', `不接受 Windows 设备名：${raw}`);
    }
    cleaned.push(raw);
  }
  if (cleaned.length === 1) cleaned.push(''); // 盘符根 D:\
  return { ok: true, path: cleaned.join('\\') };
}

/** 去掉 \\?\UNC\ 与 \\?\ 前缀。 */
export function stripExtendedPrefix(p) {
  if (/^\\\\\?\\UNC\\/i.test(p)) return '\\\\' + p.slice(8);
  if (/^\\\\\?\\/i.test(p)) return p.slice(4);
  return p;
}

export function canonicalish(p) {
  return stripExtendedPrefix(p).replace(/\//g, '\\').toLowerCase();
}

function realpathOrSelf(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

/**
 * 把路径解析为"可安全操作的真实绝对路径"。
 * - 已存在：realpath 本身
 * - mkdirs=false：校验直接父目录 realpath + basename
 * - mkdirs=true：沿父链向上寻找最近已存在祖先做 realpath，再拼回后缀段
 */
export function toRealPath(absPath, { mkdirs = false } = {}) {
  const real = realpathOrSelf(absPath);
  if (real) return { ok: true, path: stripExtendedPrefix(real), existed: true };

  if (!mkdirs) {
    const parent = path.dirname(absPath);
    const realParent = realpathOrSelf(parent);
    if (!realParent) {
      return fail('NOT_FOUND', `父目录不存在：${parent}`);
    }
    return {
      ok: true,
      path: path.join(stripExtendedPrefix(realParent), path.basename(absPath)),
      existed: false,
    };
  }

  const tail = [];
  let cur = absPath;
  for (;;) {
    const rp = realpathOrSelf(cur);
    if (rp) {
      return {
        ok: true,
        path: path.join(stripExtendedPrefix(rp), ...tail.reverse()),
        existed: false,
      };
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return fail('NOT_FOUND', `盘符或根目录不存在：${absPath}`);
    }
    tail.push(path.basename(cur));
    cur = parent;
  }
}

function hasSegment(absPath, segName) {
  const target = segName.toLowerCase();
  return absPath
    .replace(/\//g, '\\')
    .split('\\')
    .some((s) => s.toLowerCase() === target);
}

export function createPolicy({ allowedRoots = [], deniedPaths = [], builtinDeny = [], mode = 'guarded' } = {}) {
  let currentMode = mode === 'full' ? 'full' : 'guarded';
  const canon = (p) => canonicalish(p);

  const roots = [];
  for (const r of allowedRoots) {
    const n = normalizeWinPath(r);
    if (!n.ok) continue;
    const real = toRealPath(n.path);
    roots.push(canon(real.ok ? real.path : n.path));
  }

  const denies = [];
  for (const d of [...deniedPaths, ...builtinDeny]) {
    const n = normalizeWinPath(d);
    if (!n.ok) continue;
    const real = toRealPath(n.path);
    denies.push(canon(real.ok ? real.path : n.path));
  }

  function underRoots(c) {
    return roots.some((r) => c === r || c.startsWith(r + SEP) || c.startsWith(r + '/'));
  }

  function underDenies(c) {
    return denies.some((d) => c === d || c.startsWith(d + SEP) || c.startsWith(d + '/'));
  }

  /**
   * @param {string} input 绝对盘符路径
   * @param {{write?: boolean, mkdirs?: boolean}} [opts]
   */
  function resolve(input, opts = {}) {
    const n = normalizeWinPath(input);
    if (!n.ok) return n;

    const resolved = path.resolve(n.path);
    const cRaw = canon(resolved);
    if (currentMode === 'guarded' && (hasSegment(resolved, '.yba-trash') || underDenies(cRaw))) {
      return { ...fail('PATH_DENIED', `路径命中拒绝名单：${resolved}`) };
    }
    const real = toRealPath(resolved, { mkdirs: Boolean(opts.mkdirs) });
    if (!real.ok) return real;

    const c = canon(real.path);
    if (currentMode === 'guarded') {
      if (hasSegment(real.path, '.yba-trash') || underDenies(c)) {
        return { ...fail('PATH_DENIED', `路径命中拒绝名单：${real.path}`) };
      }
      if (!underRoots(c)) {
        return {
          ...fail('PATH_OUTSIDE_ROOTS', `路径不在允许目录内：${real.path}`),
          hint: '请在 ~/.yuanbao-local-agent/config.json 的 allowedRoots 中加入该目录，或切换至 full 模式',
        };
      }
    }

    if (!real.existed) {
      try {
        const st = fs.lstatSync(resolved);
        if (st.isSymbolicLink()) {
          return fail('PATH_DENIED', `目标是符号链接/junction：${resolved}`);
        }
      } catch {
        /* 目标尚不存在，安全 */
      }
    }
    return { ok: true, abs: real.path, existed: real.existed, canonical: c };
  }

  /** 返回命中的允许根（canonical）；full 模式下若不在 roots 内，回退盘符根 D:\ 供同卷回收站使用。 */
  function rootFor(canonicalPath) {
    const hit = roots.find((r) => canonicalPath === r || canonicalPath.startsWith(r + SEP) || canonicalPath.startsWith(r + '/'));
    if (hit) return hit;
    if (currentMode === 'full') {
      const m = /^([a-z]:)[\\/]/i.exec(canonicalPath);
      if (m) return `${m[1].toLowerCase()}\\`;
    }
    return null;
  }

  return {
    resolve,
    roots,
    denies,
    underRoots,
    underDenies,
    rootFor,
    getMode: () => currentMode,
    setMode: (m) => {
      currentMode = m === 'full' ? 'full' : 'guarded';
    },
  };
}
