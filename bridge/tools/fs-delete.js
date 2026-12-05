// delete_file：移入同卷 .yba-trash 回收站并写 manifest.jsonl（同目录暂存复验 dev+ino）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fail, fingerprint, readSmall, resolveToolPath, sameFingerprint, sha256Buf } from './common.js';

function isoStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function rand4() {
  return crypto.randomBytes(2).toString('hex');
}

export const deleteFile = {
  name: 'delete_file',
  risk: 'write',
  description: '删除文件/目录（移入同卷 .yba-trash 回收站，可恢复）',
  params: { path: 'string' },
  prepare(args, ctx) {
    const target = resolveToolPath(ctx, args.path, { write: true });
    const pre = fingerprint(target.abs);
    if (!pre.exists) fail('NOT_FOUND', `目标不存在：${target.abs}`);
    const root = ctx.policy.rootFor(target.canonical);
    if (!root) fail('PATH_OUTSIDE_ROOTS', '无法定位所属允许根');

    const buf = pre.isDir ? null : readSmall(target.abs);
    const summary = {
      action: 'delete_file',
      path: target.abs,
      isDir: pre.isDir,
      size: pre.size,
      mtimeMs: pre.mtimeMs,
      sha256_8: buf ? sha256Buf(buf).slice(0, 8) : null,
      trashRoot: path.join(root, '.yba-trash'),
    };
    return {
      args: { path: target.abs },
      targets: [{ role: 'target', path: target.abs, pre }],
      summary,
      display: [
        `动作：删除${pre.isDir ? '目录' : '文件'}（移入回收站，可 restore）`,
        `目标：${target.abs}`,
        `现状：${pre.isDir ? '目录' : `${pre.size} 字节`}，${summary.sha256_8 ? `sha256[0:8]=${summary.sha256_8}` : ''}`,
        `回收位置：${summary.trashRoot}`,
      ],
    };
  },
  run(prepared, ctx) {
    const abs = prepared.args.path;
    const pre = prepared.targets[0].pre;
    const root = ctx.policy.rootFor(abs.replace(/\//g, '\\').toLowerCase());
    if (!root) fail('PATH_OUTSIDE_ROOTS', '无法定位所属允许根');

    if (!sameFingerprint(fingerprint(abs), pre)) fail('STATE_CHANGED', '目标在确认后发生变化，已取消删除');

    const dir = path.join(root, '.yba-trash', `${isoStamp()}-${rand4()}`);
    fs.mkdirSync(dir, { recursive: true });

    const staging = path.join(path.dirname(abs), `.${path.basename(abs)}.${rand4()}.yba-del`);
    try {
      fs.renameSync(abs, staging);
    } catch (err) {
      if (err.code === 'EXDEV') fail('CROSS_VOLUME_UNSUPPORTED', '跨卷删除不支持');
      throw err;
    }
    const after = fingerprint(staging);
    if (!sameFingerprint(after, pre)) {
      try {
        fs.renameSync(staging, abs);
      } catch {}
      fail('STATE_CHANGED', '目标在删除过程中被替换，已回滚');
    }
    const dest = path.join(dir, path.basename(abs));
    try {
      fs.renameSync(staging, dest);
    } catch (err) {
      if (err.code === 'EXDEV') {
        try {
          fs.renameSync(staging, abs);
        } catch {}
        fail('CROSS_VOLUME_UNSUPPORTED', '跨卷删除不支持');
      }
      throw err;
    }
    fs.appendFileSync(
      path.join(root, '.yba-trash', 'manifest.jsonl'),
      JSON.stringify({
        ts: new Date().toISOString(),
        original: abs,
        trashedTo: dest,
        isDir: pre.isDir,
        size: pre.size,
        mtimeMs: pre.mtimeMs,
      }) + '\n',
    );
    return { trashed_to: dest, bytes: pre.size };
  },
};
