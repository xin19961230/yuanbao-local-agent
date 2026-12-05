// skill：读取项目 .yba/skills/*.md（只读，不执行脚本）。
import fs from 'node:fs';
import path from 'node:path';
import { fail, resolveToolPath } from './common.js';

function parseSkill(text, fallbackName) {
  const fm = /^---\s*([\s\S]*?)---/.exec(text);
  const body = fm ? text.slice(fm[0].length) : text;
  const nameM = fm && /(?:^|\n)name\s*:\s*(.+)/.exec(fm[1]);
  const descM = fm && /(?:^|\n)description\s*:\s*(.+)/.exec(fm[1]);
  const titleM = /^#\s+(.+)$/m.exec(body);
  return {
    name: (nameM ? nameM[1] : titleM ? titleM[1] : fallbackName).trim().slice(0, 80),
    description: (descM ? descM[1] : '').trim().slice(0, 200),
  };
}

export const skillTool = {
  name: 'skill',
  risk: 'read',
  description: '列出或读取项目技能（.yba/skills/*.md）；只读，不执行脚本。',
  digestHint: '列出/读取项目技能',
  capabilities: { fsRead: true },
  params: { action: 'list|read', name: 'string?' },
  schema: {
    action: { type: 'string', required: true },
    name: { type: 'string', required: false, max: 64 },
  },
  run(args, ctx) {
    const ws = ctx.workspace?.activeWorkspace;
    if (!ws) fail('NO_ACTIVE_WORKSPACE', '未设置 workspace');
    const action = String(args.action || 'list');
    if (!['list', 'read'].includes(action)) fail('BAD_ARGS', 'action 必须是 list 或 read');
    const relDir = path.join('.yba', 'skills');
    let dir;
    try {
      dir = resolveToolPath(ctx, relDir, { write: false }).abs;
    } catch (err) {
      if (err.code === 'NOT_FOUND') return { skills: [] };
      throw err;
    }
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).slice(0, 50);
    } catch {
      return { skills: [] };
    }
    if (action === 'list') {
      const skills = names.map((f) => {
        let text = '';
        try {
          text = fs.readFileSync(path.join(dir, f), 'utf8');
        } catch {}
        const meta = parseSkill(text, f.replace(/\.md$/i, ''));
        return { ...meta, path: path.join(relDir, f).replace(/\\/g, '/') };
      });
      return { skills };
    }
    const name = String(args.name || '').replace(/\.md$/i, '');
    if (!/^[A-Za-z0-9_\-\u4e00-\u9fa5]{1,64}$/.test(name)) fail('BAD_ARGS', 'name 不合法');
    const file = resolveToolPath(ctx, path.join(relDir, `${name}.md`), { write: false }).abs;
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      fail('NOT_FOUND', `技能不存在：${name}`);
    }
    const cap = ctx.cfg?.skills?.maxContentChars || 8000;
    const meta = parseSkill(text, name);
    return { name: meta.name, description: meta.description, content: text.slice(0, cap), truncated: text.length > cap };
  },
};
