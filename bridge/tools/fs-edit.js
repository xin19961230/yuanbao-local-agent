// edit_file：多 hunk 偏移并发原子局部替换（BOM + CRLF/LF 保留 + Unified Diff + 写前快照）。
import fs from 'node:fs';
import { createTwoFilesPatch } from 'diff';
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

function normalizeEdits(args) {
  if (Array.isArray(args.edits) && args.edits.length > 0) {
    return args.edits.map((e, i) => {
      if (!e || typeof e.old_str !== 'string' || typeof e.new_str !== 'string') {
        fail('BAD_REQUEST', `edits[${i}] 必须含字符串 old_str 和 new_str`);
      }
      if (e.old_str.length === 0) fail('BAD_REQUEST', `edits[${i}].old_str 不能为空`);
      return { old_str: e.old_str, new_str: e.new_str };
    });
  }
  if (typeof args.old_str === 'string' && typeof args.new_str === 'string') {
    if (!args.old_str.length) fail('BAD_REQUEST', 'old_str 不能为空');
    return [{ old_str: args.old_str, new_str: args.new_str }];
  }
  fail('BAD_REQUEST', '缺少 edits（或 old_str/new_str）');
}

function detectEol(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  const lfOnly = (text.match(/(?<!\r)\n/g) || []).length;
  return crlf > lfOnly ? '\r\n' : '\n';
}

function applyHunks(normText, edits) {
  const spans = [];
  for (let i = 0; i < edits.length; i++) {
    const oldNorm = edits[i].old_str.replace(/\r\n/g, '\n');
    const newNorm = edits[i].new_str.replace(/\r\n/g, '\n');
    const first = normText.indexOf(oldNorm);
    if (first < 0) {
      fail('PATCH_NOT_FOUND', `edits[${i}] 未在文件中找到匹配内容`, '请用 read_file 查看最新行号与原文后再重试');
    }
    const second = normText.indexOf(oldNorm, first + 1);
    if (second >= 0) {
      fail('PATCH_AMBIGUOUS', `edits[${i}] 在文件中匹配到多处`, '请扩大 old_str 上下文行数使其唯一');
    }
    spans.push({ start: first, end: first + oldNorm.length, newNorm, idx: i });
  }

  spans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i].start < spans[i - 1].end) {
      fail('BAD_REQUEST', `edits[${spans[i - 1].idx}] 与 edits[${spans[i].idx}] 匹配区间重叠`);
    }
  }

  let out = normText;
  for (let i = spans.length - 1; i >= 0; i--) {
    const s = spans[i];
    out = out.slice(0, s.start) + s.newNorm + out.slice(s.end);
  }
  return out;
}

function computePatchPlan(absPath, edits, expectedSha256, ctx) {
  const pre = fingerprint(absPath);
  if (!pre.exists) fail('NOT_FOUND', `文件不存在：${absPath}`, parentHint(absPath));
  if (pre.isDir) fail('NOT_A_FILE', `目标是目录：${absPath}`);

  const rawBuf = fs.readFileSync(absPath);
  if (rawBuf.subarray(0, Math.min(rawBuf.length, 8192)).includes(0)) {
    fail('BINARY_FILE', '无法编辑二进制文件');
  }
  const actualSha = sha256Buf(rawBuf);
  if (expectedSha256 && actualSha !== expectedSha256) {
    fail('STATE_CHANGED', `expected_sha256 不匹配（实际 ${actualSha.slice(0, 8)}）`);
  }

  const decoded = decodeText(rawBuf);
  const eol = detectEol(decoded.text);
  const normBefore = decoded.text.replace(/\r\n/g, '\n');
  const normAfter = applyHunks(normBefore, edits);

  const restoredBody = eol === '\r\n' ? normAfter.replace(/\n/g, '\r\n') : normAfter;
  const outBuf = decoded.hasBom
    ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(restoredBody, 'utf8')])
    : Buffer.from(restoredBody, 'utf8');

  const rel = relDisplay(ctx, absPath);
  const diff = createTwoFilesPatch(rel, rel, normBefore, normAfter, 'before', 'after', { context: 3 });

  return {
    pre,
    rawBuf,
    outBuf,
    diff,
    hunks: edits.length,
    encodingChanged: decoded.encoding === 'gbk' ? 'gbk->utf-8' : undefined,
    postSha256: sha256Buf(outBuf),
    rel,
  };
}

export const editFile = {
  name: 'edit_file',
  risk: 'write',
  description: '局部精准替换代码（支持多 hunk 原子应用与 BOM/CRLF 保留）',
  params: { path: 'string', edits: 'array', expected_sha256: 'string?' },
  prepare(args, ctx) {
    const edits = normalizeEdits(args);
    const target = resolveToolPath(ctx, args.path, { write: true });
    const plan = computePatchPlan(target.abs, edits, args.expected_sha256, ctx);

    return {
      args: { path: target.abs, edits, expected_sha256: args.expected_sha256 },
      targets: [{ role: 'target', path: target.abs, pre: plan.pre }],
      summary: {
        action: 'edit_file',
        path: target.abs,
        rel: plan.rel,
        hunks: plan.hunks,
        diff: plan.diff,
        preSha256_8: sha256Buf(plan.rawBuf).slice(0, 8),
        postSha256_8: plan.postSha256.slice(0, 8),
      },
      display: [
        `动作：局部编辑（edit_file，${plan.hunks} 处）`,
        `目标：${target.abs}`,
        plan.diff.slice(0, 1200),
      ],
    };
  },
  run(prepared, ctx) {
    const { path: abs, edits, expected_sha256 } = prepared.args;
    const pre = prepared.targets[0].pre;
    if (!sameFingerprint(fingerprint(abs), pre)) {
      fail('STATE_CHANGED', '文件在确认后发生变化，已取消编辑');
    }
    const plan = computePatchPlan(abs, edits, expected_sha256, ctx);
    let snap = null;
    if (ctx.snapshots) {
      snap = ctx.snapshots.captureBeforeWrite({
        absPath: abs,
        existed: true,
        preBuf: plan.rawBuf,
        postSha256: plan.postSha256,
      });
    }
    atomicWriteSync(abs, plan.outBuf);
    return {
      path: plan.rel,
      hunks: plan.hunks,
      bytes: plan.outBuf.length,
      sha256: plan.postSha256,
      diff: plan.diff,
      snapshot_id: snap ? snap.snapshot_id : undefined,
      snapshot_skipped: snap?.snapshotSkipped,
      encoding_changed: plan.encodingChanged,
    };
  },
};
