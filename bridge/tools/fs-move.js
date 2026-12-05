// move_file：移动/重命名（目标已存在一律报 DEST_EXISTS）。
import fs from 'node:fs';
import path from 'node:path';
import { fail, fingerprint, relDisplay, resolveToolPath, sameFingerprint } from './common.js';

export const moveFile = {
  name: 'move_file',
  risk: 'write',
  description: '移动/重命名文件或目录（目标已存在则拒绝）',
  params: { from: 'string', to: 'string' },
  prepare(args, ctx) {
    const from = resolveToolPath(ctx, args.from, { write: true });
    const to = resolveToolPath(ctx, args.to, { write: true });

    const preFrom = fingerprint(from.abs);
    if (!preFrom.exists) fail('NOT_FOUND', `源不存在：${from.abs}`);
    const preTo = fingerprint(to.abs);
    if (preTo.exists) fail('DEST_EXISTS', `目标已存在，拒绝覆盖：${to.abs}`);
    if (!fs.existsSync(path.dirname(to.abs))) {
      fail('NOT_FOUND', `目标父目录不存在：${path.dirname(to.abs)}`);
    }

    return {
      args: { from: from.abs, to: to.abs },
      targets: [
        { role: 'source', path: from.abs, pre: preFrom },
        { role: 'dest', path: to.abs, pre: preTo },
      ],
      summary: {
        action: 'move_file',
        from: from.abs,
        to: to.abs,
        overwrite: false,
        size: preFrom.size,
      },
      display: [`动作：移动/重命名`, `源：${from.abs}`, `目标：${to.abs}（不存在，不覆盖）`, `大小：${preFrom.size} 字节`],
    };
  },
  run(prepared, ctx) {
    const { from, to } = prepared.args;
    const [src, dst] = prepared.targets;
    if (!sameFingerprint(fingerprint(from), src.pre)) fail('STATE_CHANGED', '源在确认后发生变化，已取消移动');
    if (fingerprint(to).exists) fail('DEST_EXISTS', `目标已存在，拒绝覆盖：${to}`);
    try {
      fs.renameSync(from, to);
    } catch (err) {
      if (err.code === 'EXDEV') fail('CROSS_VOLUME_UNSUPPORTED', '跨卷移动不支持');
      if (err.code === 'EEXIST' || err.code === 'ENOTEMPTY') fail('DEST_EXISTS', `目标已存在：${to}`);
      throw err;
    }
    return { from: relDisplay(ctx, from), to: relDisplay(ctx, to), bytes: dst.pre.exists ? 0 : src.pre.size };
  },
};
