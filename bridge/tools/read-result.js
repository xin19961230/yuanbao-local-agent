// read_result：分页读取句柄/大结果（hnd_ 列表句柄或 res_ run spool）。
import { fail } from './common.js';

export const readResult = {
  name: 'read_result',
  risk: 'read',
  description: '分页读取被句柄化的大列表或暂存的大结果，支持 offset/limit/filter。',
  digestHint: '分页读取大结果/句柄',
  capabilities: { fsRead: true },
  params: { result_id: 'string', offset: 'number?', limit: 'number?', filter: 'string|object?' },
  schema: {
    result_id: { type: 'string', required: true },
    offset: { type: 'number', required: false, min: 0 },
    limit: { type: 'number', required: false, min: 1, max: 8000 },
  },
  run(args, ctx) {
    const id = String(args.result_id || '');
    if (/^hnd_[A-Za-z0-9_]+$/i.test(id)) {
      if (!ctx.handles) fail('HANDLE_EXPIRED', `找不到句柄：${id}`, '句柄只在当前进程内有效；请重新运行原工具');
      const out = ctx.handles.read(id, { offset: args.offset, limit: args.limit, filter: args.filter });
      if (!out) fail('HANDLE_EXPIRED', `找不到或已过期句柄：${id}`, '请重新运行原工具生成新句柄');
      return out;
    }
    if (!/^res_[a-f0-9]{8}$/i.test(id)) fail('BAD_ARGS', 'result_id 不合法（应为 hnd_... 或 res_...）');
    const spool = ctx.spool || (ctx.store && ctx.runId ? { read: (rid, o, l) => ctx.store.readSpool(ctx.runId, rid, o, l) } : null);
    const out = spool && spool.read ? spool.read(id, args.offset, args.limit) : null;
    if (!out) fail('SPOOL_NOT_FOUND', `找不到暂存结果：${id}`, '只能读取本 run 的 result_id');
    return out;
  },
};
