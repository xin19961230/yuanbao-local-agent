// 写前轻量快照与一键回滚（支持跨卷同目录暂存写回与新建文件 Undo 移入回收站）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from './config.js';
import { ToolError } from './tools/common.js';

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isoStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export function createSnapshotManager({
  dir = path.join(homeDir(), 'snapshots'),
  maxSnapshots = 50,
  maxSnapshotBytes = 8 * 1024 * 1024,
  policy,
} = {}) {
  const records = []; // 最新在末尾
  const indexFile = path.join(dir, 'index.jsonl');

  function ensureDir() {
    fs.mkdirSync(dir, { recursive: true });
  }

  function appendIndex(rec) {
    try {
      ensureDir();
      const line = `${JSON.stringify(rec)}\n`;
      const fd = fs.openSync(indexFile, 'a');
      try {
        fs.writeSync(fd, line, null, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch {}
  }

  function rewriteIndex() {
    try {
      ensureDir();
      const tmp = `${indexFile}.tmp-${process.pid}`;
      const fd = fs.openSync(tmp, 'w');
      try {
        for (const r of records) fs.writeSync(fd, `${JSON.stringify(r)}\n`, null, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, indexFile);
    } catch {}
  }

  function loadIndex() {
    try {
      const text = fs.readFileSync(indexFile, 'utf8');
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line);
          if (!rec || !rec.snapshot_id) continue;
          if (rec.existed && rec.backupFile && !fs.existsSync(rec.backupFile)) {
            rec.unrecoverable = true;
          }
          records.push(rec);
        } catch {}
      }
    } catch {}
  }

  function prune() {
    let changed = false;
    while (records.length > maxSnapshots) {
      const old = records.shift();
      changed = true;
      if (old && old.backupFile) {
        try {
          fs.unlinkSync(old.backupFile);
        } catch {}
      }
    }
    if (changed) rewriteIndex();
  }

  loadIndex();

  /**
   * 写前抓拍（由 write_file / edit_file 在已锁区间内调用）。
   */
  function captureBeforeWrite({ absPath, existed, preBuf, postSha256 }) {
    const id = `snap-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const size = existed && preBuf ? preBuf.length : 0;
    const preSha256 = existed && preBuf ? sha256Buf(preBuf) : null;

    if (existed && size > maxSnapshotBytes) {
      const rec = {
        snapshot_id: id,
        path: absPath,
        existed: true,
        preSha256,
        postSha256,
        backupFile: null,
        size,
        snapshotSkipped: 'TOO_LARGE',
        createdAt: new Date().toISOString(),
      };
      records.push(rec);
      appendIndex(rec);
      prune();
      return rec;
    }

    let backupFile = null;
    if (existed && preBuf) {
      ensureDir();
      backupFile = path.join(dir, `${id}.bak`);
      const fd = fs.openSync(backupFile, 'w');
      try {
        fs.writeSync(fd, preBuf);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }

    const rec = {
      snapshot_id: id,
      path: absPath,
      existed: Boolean(existed),
      preSha256,
      postSha256,
      backupFile,
      size,
      createdAt: new Date().toISOString(),
    };
    records.push(rec);
    appendIndex(rec);
    prune();
    return rec;
  }

  function list() {
    return [...records]
      .reverse()
      .map(({ backupFile, ...rest }) => rest);
  }

  function get(snapshotId) {
    return records.find((r) => r.snapshot_id === snapshotId) || null;
  }

  /**
   * 回滚单次写入：
   * - 复验当前 sha256 === postSha256（除非 force: true）
   * - 原文件不存在（撤销 create）：移入同卷 .yba-trash
   * - 原文件存在：在目标同目录写暂存文件 + fsync + rename（跨卷安全）
   */
  function rollback(snapshotId, { force = false } = {}) {
    const snap = get(snapshotId);
    if (!snap) {
      throw new ToolError('NOT_FOUND', `找不到快照：${snapshotId}`);
    }
    if (snap.snapshotSkipped) {
      throw new ToolError('TOO_LARGE', `快照创建时因体积超限被跳过（${snap.snapshotSkipped}），无法回滚`);
    }
    if (snap.unrecoverable) {
      throw new ToolError('NOT_FOUND', `快照备份已丢失，无法回滚：${snapshotId}`);
    }

    const existsNow = fs.existsSync(snap.path);
    if (!force && snap.postSha256) {
      if (!existsNow) {
        throw new ToolError('STATE_CHANGED', '目标文件已被删除，无法校验回滚前状态（可传 force:true 强制）');
      }
      const curHash = sha256Buf(fs.readFileSync(snap.path));
      if (curHash !== snap.postSha256) {
        throw new ToolError('STATE_CHANGED', '目标文件在写入后又被修改，拒绝静默覆盖（可传 force:true 强制）');
      }
    }

    if (!snap.existed) {
      if (!existsNow) return { snapshot_id: snapshotId, path: snap.path, restored: 'already_absent' };
      const canon = snap.path.replace(/\//g, '\\').toLowerCase();
      const root = (policy && policy.rootFor(canon)) || `${path.parse(snap.path).root}`;
      const trashDir = path.join(root, '.yba-trash', `${isoStamp()}-${crypto.randomBytes(2).toString('hex')}`);
      fs.mkdirSync(trashDir, { recursive: true });
      const dest = path.join(trashDir, path.basename(snap.path));
      fs.renameSync(snap.path, dest);
      fs.appendFileSync(
        path.join(root, '.yba-trash', 'manifest.jsonl'),
        JSON.stringify({ ts: new Date().toISOString(), original: snap.path, trashedTo: dest, fromRollback: snapshotId }) + '\n',
      );
      return { snapshot_id: snapshotId, path: snap.path, restored: 'trashed', trashed_to: dest };
    }

    if (!snap.backupFile || !fs.existsSync(snap.backupFile)) {
      throw new ToolError('NOT_FOUND', `快照备份文件已丢失：${snapshotId}`);
    }
    const buf = fs.readFileSync(snap.backupFile);
    const parent = path.dirname(snap.path);
    fs.mkdirSync(parent, { recursive: true });
    const tmp = path.join(parent, `.${path.basename(snap.path)}.${crypto.randomBytes(3).toString('hex')}.yba-rollback`);
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, buf);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, snap.path);
    return { snapshot_id: snapshotId, path: snap.path, restored: 'reverted', bytes: buf.length, sha256: snap.preSha256 };
  }

  return { captureBeforeWrite, list, get, rollback };
}
