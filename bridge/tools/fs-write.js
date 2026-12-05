// write_file：原子写（overwrite / create / append），支持 mkdirs 自动建目录与写前快照。
import fs from 'node:fs';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import {
  atomicWriteSync,
  decodeText,
  fail,
  fingerprint,
  readSmall,
  relDisplay,
  resolveToolPath,
  sameFingerprint,
  sha256Buf,
} from './common.js';

export const writeFile = {
  name: 'write_file',
  risk: 'write',
  description: '写入文本文件（支持 create / overwrite / append 与自动建目录）',
  params: { path: 'string', content: 'string', mode: 'overwrite|create|append?', mkdirs: 'boolean?' },
  prepare(args, ctx) {
    if (typeof args.content !== 'string') fail('BAD_REQUEST', 'content 必须是字符串');
    const mode = args.mode || 'overwrite';
    if (!['overwrite', 'create', 'append'].includes(mode)) {
      fail('BAD_REQUEST', `mode 非法：${mode}`);
    }
    const mkdirs = args.mkdirs !== false;
    const target = resolveToolPath(ctx, args.path, { write: true, mkdirs });
    const pre = fingerprint(target.abs);
    if (mode === 'create' && pre.exists) {
      fail('DEST_EXISTS', `目标已存在（mode=create）：${target.abs}`);
    }
    if (pre.exists && pre.isDir) fail('NOT_A_FILE', `目标是目录：${target.abs}`);
    if (!mkdirs && !fs.existsSync(path.dirname(target.abs))) {
      fail('NOT_FOUND', `父目录不存在：${path.dirname(target.abs)}`);
    }

    const contentBuf = Buffer.from(args.content, 'utf8');
    const prevBuf = pre.exists && !pre.isDir ? readSmall(target.abs) : null;
    const prevText = prevBuf ? decodeText(prevBuf).text : '';
    const rel = relDisplay(ctx, target.abs);
    const diff = createTwoFilesPatch(rel, rel, prevText, mode === 'append' ? prevText + args.content : args.content, 'before', 'after', { context: 2 });

    const summary = {
      action: `write_file(${mode})`,
      path: target.abs,
      rel,
      exists: pre.exists,
      overwrite: mode !== 'create' && pre.exists,
      oldSize: pre.exists ? pre.size : 0,
      newSize: contentBuf.length,
      bytesDelta: `${pre.exists ? contentBuf.length - pre.size : contentBuf.length}`,
      preSha256_8: prevBuf ? sha256Buf(prevBuf).slice(0, 8) : null,
      contentSha256_8: sha256Buf(contentBuf).slice(0, 8),
      diff,
    };

    return {
      args: { path: target.abs, content: args.content, mode, mkdirs },
      targets: [{ role: 'target', path: target.abs, pre }],
      summary,
      display: [
        `动作：写入文件（${mode}）`,
        `目标：${target.abs}`,
        pre.exists
          ? `现状：已存在 ${pre.size} 字节，sha256[0:8]=${summary.preSha256_8}`
          : '现状：不存在（将新建）',
        `变更：${contentBuf.length} 字节（${summary.bytesDelta}）`,
      ],
    };
  },
  run(prepared, ctx) {
    const { path: abs, content, mode, mkdirs } = prepared.args;
    const pre = prepared.targets[0].pre;
    if (!sameFingerprint(fingerprint(abs), pre)) {
      fail('STATE_CHANGED', '文件在确认后发生变化，已取消写入');
    }

    if (mkdirs) fs.mkdirSync(path.dirname(abs), { recursive: true });
    const buf = Buffer.from(content, 'utf8');
    const prevBuf = pre.exists ? readSmall(abs) : null;
    const rel = relDisplay(ctx, abs);

    if (mode === 'append' && pre.exists) {
      const fd = fs.openSync(abs, 'a');
      try {
        fs.writeSync(fd, buf);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      const after = fs.statSync(abs);
      const afterBuf = after.size <= 8 * 1024 * 1024 ? fs.readFileSync(abs) : null;
      const digest = afterBuf ? sha256Buf(afterBuf) : undefined;
      const snap = ctx.snapshots && prevBuf ? ctx.snapshots.captureBeforeWrite({ absPath: abs, existed: true, preBuf: prevBuf, postSha256: digest }) : null;
      return {
        path: rel,
        bytes: buf.length,
        created: false,
        size: after.size,
        sha256: digest,
        snapshot_id: snap?.snapshot_id,
      };
    }

    if (pre.exists && (mode === 'overwrite' || mode === 'append')) {
      const postSha = sha256Buf(buf);
      const snap = ctx.snapshots
        ? ctx.snapshots.captureBeforeWrite({ absPath: abs, existed: true, preBuf: prevBuf || fs.readFileSync(abs), postSha256: postSha })
        : null;
      if (!sameFingerprint(fingerprint(abs), pre)) {
        fail('STATE_CHANGED', '文件在写入过程中发生变化，已取消');
      }
      atomicWriteSync(abs, buf);
      return {
        path: rel,
        bytes: buf.length,
        created: false,
        sha256: postSha,
        snapshot_id: snap?.snapshot_id,
        snapshot_skipped: snap?.snapshotSkipped,
      };
    }

    const postSha = sha256Buf(buf);
    const snap = ctx.snapshots
      ? ctx.snapshots.captureBeforeWrite({ absPath: abs, existed: false, preBuf: null, postSha256: postSha })
      : null;

    const fd = fs.openSync(abs, 'wx');
    try {
      fs.writeSync(fd, buf);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return {
      path: rel,
      bytes: buf.length,
      created: true,
      sha256: postSha,
      snapshot_id: snap?.snapshot_id,
    };
  },
};
