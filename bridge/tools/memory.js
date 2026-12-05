// memory：项目/全局 MEMORY.md 的读取与追加；固定路径，不允许任意路径。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteSync, fail, sha256Buf } from './common.js';

function memoryPath(scope, ctx) {
  if (scope === 'global') {
    const home = process.env.USERPROFILE || os.homedir();
    return { scope, file: path.join(home, '.yba-memory', 'MEMORY.md') };
  }
  const ws = ctx.workspace?.activeWorkspace;
  if (!ws) fail('NO_ACTIVE_WORKSPACE', '未设置 workspace');
  return { scope: 'project', file: path.join(ws, '.yba', 'MEMORY.md') };
}

export const memoryTool = {
  name: 'memory',
  risk: 'write',
  description: '读取/追加项目或全局 MEMORY.md；固定路径，不接受任意文件。',
  digestHint: '读写项目长期记忆',
  capabilities: { fsRead: true, fsWrite: true },
  params: { action: 'get|append|replace', scope: 'project|global?', content: 'string?' },
  schema: {
    action: { type: 'string', required: true },
    scope: { type: 'string', required: false },
    content: { type: 'string', required: false, max: 8000 },
  },
  run(args, ctx) {
    const action = String(args.action || 'get');
    if (!['get', 'append', 'replace'].includes(action)) fail('BAD_ARGS', 'action 必须是 get/append/replace');
    const scope = args.scope === 'global' ? 'global' : 'project';
    const { file } = memoryPath(scope, ctx);
    const cap = ctx.cfg?.memory?.maxChars || 8000;
    let before = '';
    let existed = false;
    try {
      before = fs.readFileSync(file, 'utf8');
      existed = true;
    } catch {}
    if (action === 'get') {
      return { scope, path: file, content: before.slice(0, cap), truncated: before.length > cap };
    }
    const content = String(args.content || '').slice(0, cap);
    if (!content.trim()) fail('BAD_ARGS', 'content 不能为空');
    let after;
    if (action === 'append') {
      const sep = before && !before.endsWith('\n') ? '\n' : '';
      after = `${before}${sep}- ${content}\n`;
    } else {
      after = content.endsWith('\n') ? content : `${content}\n`;
    }
    if (after.length > cap) fail('TOO_LARGE', `MEMORY.md 超过 ${cap} 字`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const out = Buffer.from(after, 'utf8');
    let snap = null;
    if (ctx.snapshots) {
      snap = ctx.snapshots.captureBeforeWrite({
        absPath: file,
        existed,
        preBuf: existed ? Buffer.from(before, 'utf8') : Buffer.alloc(0),
        postSha256: sha256Buf(out),
      });
    }
    atomicWriteSync(file, out);
    if (ctx.checkpoint?.addAction) {
      ctx.checkpoint.addAction({ kind: 'write', path: file, snapshotId: snap?.snapshot_id });
    }
    return {
      scope,
      path: file,
      bytes: out.length,
      sha256: sha256Buf(out),
      action,
      snapshot_id: snap?.snapshot_id,
    };
  },
};
