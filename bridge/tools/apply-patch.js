// apply_patch：统一 diff 多文件应用；两阶段（全部解析成功才写），失败逆序回滚。
import fs from 'node:fs';
import path from 'node:path';
import { applyPatch, createTwoFilesPatch } from 'diff';
import {
  atomicWriteSync,
  decodeText,
  fail,
  fingerprint,
  parentHint,
  relDisplay,
  resolveToolPath,
  sameFingerprint,
  sha256Buf,
} from './common.js';

const MAX_FILES = 10;
const MAX_PATCH_CHARS = 200000;

function cleanPath(raw) {
  let s = String(raw || '').trim();
  const tab = s.indexOf('\t');
  if (tab >= 0) s = s.slice(0, tab);
  s = s.replace(/^"(.*)"$/, '$1');
  return s.replace(/^[ab]\//, '');
}

function splitPatch(patch) {
  const lines = String(patch).replace(/\r\n/g, '\n').split('\n');
  const starts = [];
  for (let i = 0; i < lines.length - 1; i++) {
    if (/^---\s+/.test(lines[i]) && /^\+\+\+\s+/.test(lines[i + 1])) starts.push(i);
  }
  if (!starts.length) fail('PATCH_PARSE_FAILED', '未找到 ---/+++ 文件头');
  const files = [];
  for (let i = 0; i < starts.length; i++) {
    const from = starts[i];
    const to = i + 1 < starts.length ? starts[i + 1] : lines.length;
    const seg = lines.slice(from, to).join('\n').replace(/\n+$/, '\n');
    const oldPath = cleanPath(lines[from].replace(/^---\s+/, ''));
    const newPath = cleanPath(lines[from + 1].replace(/^\+\+\+\s+/, ''));
    if (newPath === '/dev/null') {
      fail('DELETE_NOT_SUPPORTED', 'apply_patch 不支持删除文件', '请用 delete_file（软删除，可恢复）');
    }
    if (!/^@@/m.test(seg)) fail('PATCH_PARSE_FAILED', `${newPath || oldPath} 缺少 @@ hunk`);
    files.push({ oldPath, newPath, segment: seg });
  }
  return files;
}

function readTarget(target, ctx) {
  const st = fs.statSync(target.abs);
  if (!st.isFile()) fail('NOT_A_FILE', `不是文件：${target.abs}`);
  const raw = fs.readFileSync(target.abs);
  if (raw.subarray(0, Math.min(raw.length, 8192)).includes(0)) fail('BINARY_FILE', '无法 patch 二进制文件');
  const decoded = decodeText(raw);
  return { raw, decoded, size: st.size };
}

function applyOne(file, baseAbs, ctx, prePlans) {
  const rel = file.newPath.replace(/\\/g, '/');
  const absCandidate = path.isAbsolute(rel) ? rel : path.resolve(baseAbs, rel);
  const target = resolveToolPath(ctx, absCandidate, { write: true });
  const isCreate = file.oldPath === '/dev/null';
  let before = '';
  let rawBefore = Buffer.alloc(0);
  let eol = '\n';
  let hasBom = false;
  if (!isCreate) {
    const st = fs.statSync(target.abs);
    const maxSnap = ctx.cfg?.limits?.maxSnapshotBytes || 8 * 1024 * 1024;
    if (ctx.mode !== 'bypass' && st.size > maxSnap) {
      fail('PATCH_TOO_LARGE', `${rel} 超过可回滚大小上限（${Math.round(maxSnap / 1024 / 1024)} MiB）`, '请拆分文件或改用 write_file');
    }
    const r = readTarget(target, ctx);
    rawBefore = r.raw;
    before = r.decoded.text;
    hasBom = r.decoded.hasBom;
    eol = /\r\n/.test(before) ? '\r\n' : '\n';
    const expected = file.expectedSha || null;
    if (expected && sha256Buf(rawBefore) !== expected) {
      fail('STATE_CHANGED', `${rel} 的 expected_sha256 不匹配`);
    }
  } else if (fs.existsSync(target.abs)) {
    fail('DEST_EXISTS', `${rel} 已存在，不能按新建应用补丁`);
  }

  const normBefore = before.replace(/\r\n/g, '\n');
  let normAfter;
  try {
    normAfter = applyPatch(normBefore, file.segment, { fuzzFactor: 0 });
  } catch (err) {
    fail('PATCH_FAILED', `${rel} 应用失败：${err.message}`);
  }
  if (normAfter === false || normAfter === undefined) {
    fail('PATCH_FAILED', `${rel} 的上下文与文件不匹配`, '请重新 read_file 后再生成补丁');
  }
  const body = eol === '\r\n' ? String(normAfter).replace(/\n/g, '\r\n') : String(normAfter);
  const out = hasBom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body, 'utf8')]) : Buffer.from(body, 'utf8');
  const pre = fingerprint(target.abs);
  const plan = {
    abs: target.abs,
    rel,
    isCreate: isCreate || !pre.exists,
    before,
    rawBefore,
    out,
    pre,
    sha256: sha256Buf(out),
    diff: createTwoFilesPatch(rel, rel, normBefore, String(normAfter), 'before', 'after', { context: 3 }),
    hunks: (file.segment.match(/^@@/gm) || []).length,
  };
  prePlans.push(plan);
  return plan;
}

function normalizeExpected(args) {
  const map = args.expected_sha256;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return {};
  const out = {};
  for (const [k, v] of Object.entries(map)) out[String(k).replace(/\\/g, '/')] = String(v);
  return out;
}

export const applyPatchTool = {
  name: 'apply_patch',
  risk: 'write',
  description: '应用 unified diff 修改/新建多个文件；全部成功才写盘，失败零写入。',
  digestHint: '应用多文件 unified diff',
  capabilities: { fsWrite: true },
  params: { patch: 'string', base_path: 'string?', dry_run: 'boolean?', expected_sha256: 'object?' },
  schema: {
    patch: { type: 'string', required: true, max: MAX_PATCH_CHARS },
    base_path: { type: 'string', required: false },
    dry_run: { type: 'boolean', required: false },
    expected_sha256: { type: 'object', required: false },
  },
  prepare(args, ctx) {
    const patch = String(args.patch || '');
    if (!patch.trim()) fail('BAD_ARGS', 'patch 不能为空');
    if (patch.length > MAX_PATCH_CHARS) fail('PATCH_TOO_LARGE', `patch 超过 ${MAX_PATCH_CHARS} 字符`);
    const files = splitPatch(patch);
    if (files.length > MAX_FILES) fail('PATCH_TOO_LARGE', `一次最多 ${MAX_FILES} 个文件`);
    const base = args.base_path ? resolveToolPath(ctx, args.base_path, { write: false }).abs : ctx.workspace?.activeWorkspace;
    if (!base) fail('NO_ACTIVE_WORKSPACE', '未设置 workspace，无法解析相对路径');
    const expected = normalizeExpected(args);
    const plans = [];
    for (const f of files) {
      const rel = f.newPath.replace(/\\/g, '/');
      const plan = applyOne({ ...f, expectedSha: expected[rel] }, base, ctx, plans);
      plans[plans.length - 1] = plan;
    }
    const mergedDiff = plans.map((p) => p.diff).join('\n');
    return {
      args: { files: plans, dry_run: Boolean(args.dry_run) },
      targets: plans.map((p) => ({ role: 'target', path: p.abs, pre: p.pre })),
      summary: {
        action: 'apply_patch',
        files: plans.map((p) => ({ path: p.rel, create: p.isCreate, hunks: p.hunks })),
        diff: mergedDiff,
      },
      display: [`动作：应用补丁（${plans.length} 个文件）`, mergedDiff.slice(0, 1600)],
    };
  },
  run(prepared, ctx) {
    const { files, dry_run } = prepared.args;
    if (dry_run) {
      return { dry_run: true, applied: false, files: files.map((p) => ({ path: p.rel, create: p.isCreate, hunks: p.hunks, diff: p.diff, sha256: p.sha256 })) };
    }
    const written = [];
    try {
      for (const p of files) {
        if (!sameFingerprint(fingerprint(p.abs), p.pre)) {
          fail('STATE_CHANGED', `${p.rel} 在确认后发生变化，已取消补丁`);
        }
        fs.mkdirSync(path.dirname(p.abs), { recursive: true });
        let snap = null;
        if (ctx.snapshots) {
          snap = ctx.snapshots.captureBeforeWrite({
            absPath: p.abs,
            existed: Boolean(p.pre.exists),
            preBuf: p.rawBefore,
            postSha256: p.sha256,
          });
        }
        atomicWriteSync(p.abs, p.out);
        p.snapshotId = snap?.snapshot_id;
        written.push(p);
        if (ctx.checkpoint && ctx.checkpoint.addAction) {
          ctx.checkpoint.addAction({ kind: 'write', path: p.abs, snapshotId: snap?.snapshot_id, preSha256: snap?.preSha256 });
        }
      }
      return {
        applied: true,
        files: files.map((p) => ({
          path: relDisplay(ctx, p.abs),
          created: p.isCreate,
          hunks: p.hunks,
          bytes: p.out.length,
          sha256: p.sha256,
          diff: p.diff,
          snapshot_id: written.find((w) => w.abs === p.abs)?.snapshotId,
        })),
      };
    } catch (err) {
      const rolled = [];
      for (const p of written.reverse()) {
        try {
          if (ctx.snapshots && p.snapshotId) {
            ctx.snapshots.rollback(p.snapshotId, { force: true });
            rolled.push(p.rel);
          }
        } catch {}
      }
      const e = new Error(`${err.message}；已回滚：${rolled.length ? rolled.join(', ') : '无'}`);
      e.code = err.code === 'STATE_CHANGED' ? 'STATE_CHANGED' : 'REWIND_FAILED';
      e.rolledBack = rolled;
      throw e;
    }
  },
};
