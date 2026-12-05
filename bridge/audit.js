// 审计日志：JSONL，路径脱敏为"根内相对路径 + 哈希前缀"，不含正文/token/确认码。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { homeDir } from './config.js';

function hash8(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 8);
}

export function createAudit({ file = path.join(homeDir(), 'audit.jsonl'), roots = [] } = {}) {
  const canonRoots = roots.map((r) => r.toLowerCase());

  function relativize(p) {
    if (typeof p !== 'string') return undefined;
    const lower = p.toLowerCase();
    const root = canonRoots.find((r) => lower === r || lower.startsWith(r + '\\'));
    if (!root) return { outside: true, hash: hash8(p) };
    return { rel: p.slice(root.length + 1), root: hash8(root) };
  }

  function write(entry) {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n';
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, line);
    } catch {
      process.stderr.write(`[audit] 写入失败：${line.trim()}\n`);
    }
  }

  return {
    file,
    path: relativize,
    tool({ run_id, step, id, name, decision, ms, args, error, riskMode, sessionId }) {
      const argsHash = hash8(JSON.stringify(args || {}));
      let target;
      if (args && (args.path || args.from)) target = relativize(args.path || args.from);
      write({
        run_id,
        step,
        id,
        name,
        decision,
        ms,
        argsHash,
        target,
        error,
        riskMode,
        sessionHash: sessionId ? hash8(sessionId) : undefined,
      });
    },
    event(type, detail) {
      write({ type, detail });
    },
  };
}
