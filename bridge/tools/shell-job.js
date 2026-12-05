// shell_job：查询后台任务状态/日志（兼容按 log_id 读命令完整临时日志），或结束后台任务。
import { fail } from './common.js';

export const shellJob = {
  name: 'shell_job',
  risk: 'job',
  description: '管理后台 Shell 任务（status/logs/kill）与读取完整命令日志',
  params: { job_id: 'string', action: 'status|logs|kill', tail_lines: 'number?', offset: 'number?', limit: 'number?' },
  prepare(args) {
    if (typeof args.job_id !== 'string' || !args.job_id.trim()) {
      fail('BAD_REQUEST', 'job_id 必须是非空字符串');
    }
    const action = args.action || 'status';
    if (!['status', 'logs', 'kill'].includes(action)) {
      fail('BAD_REQUEST', `action 非法：${action}`);
    }
    return {
      args: {
        job_id: args.job_id.trim(),
        action,
        tail_lines: args.tail_lines,
        offset: args.offset,
        limit: args.limit,
      },
      targets: [],
      summary: {
        action: `shell_job(${action})`,
        job_id: args.job_id.trim(),
      },
      display: [`动作：shell_job(${action})`, `任务 ID：${args.job_id.trim()}`],
    };
  },
  run(prepared, ctx) {
    const { job_id, action, tail_lines, offset, limit } = prepared.args;
    if (action === 'status') return ctx.shell.jobStatus(job_id);
    if (action === 'logs') return ctx.shell.jobLogs(job_id, { tail_lines, offset, limit });
    return ctx.shell.jobKill(job_id);
  },
};
