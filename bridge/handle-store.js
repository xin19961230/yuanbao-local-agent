// 大结果句柄仓库：内存 LRU（默认 150 个）+ TTL（默认 30 分钟），支持 offset/limit/filter 分页。
// 句柄用于 list_files / grep_search / git log 这类大列表，避免一次性灌进模型上下文。
import crypto from 'node:crypto';

function matchFilter(item, filter) {
  if (filter === undefined || filter === null || filter === '') return true;
  if (typeof filter === 'string') {
    const q = filter.trim().toLowerCase();
    if (!q) return true;
    return String(typeof item === 'string' ? item : JSON.stringify(item)).toLowerCase().includes(q);
  }
  if (typeof filter === 'object' && !Array.isArray(filter)) {
    const entries = Object.entries(filter);
    if (!entries.length) return true;
    if (!item || typeof item !== 'object') return false;
    return entries.every(([k, v]) => {
      const val = item[k];
      if (val === undefined) return false;
      if (typeof v === 'string') return String(val).toLowerCase().includes(v.toLowerCase());
      if (typeof v === 'number' || typeof v === 'boolean') return val === v || String(val) === String(v);
      return JSON.stringify(val) === JSON.stringify(v);
    });
  }
  return true;
}

export function createHandleStore({ limit = 150, ttlMs = 30 * 60 * 1000, now = Date.now } = {}) {
  const map = new Map(); // id -> { id, sourceTool, items, createdAt, lastUsed }

  function sweep() {
    const t = now();
    for (const [id, entry] of map) {
      if (t - entry.lastUsed > ttlMs) map.delete(id);
    }
  }

  function create(sourceTool, items) {
    sweep();
    const id = `hnd_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    map.set(id, {
      id,
      sourceTool: String(sourceTool || 'unknown'),
      items: Array.isArray(items) ? items : [items],
      createdAt: now(),
      lastUsed: now(),
    });
    while (map.size > Math.max(1, Number(limit) || 150)) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    return id;
  }

  function read(id, { offset = 0, limit: pageSize = 20, filter } = {}) {
    const key = String(id || '');
    const entry = map.get(key);
    if (!entry) return null;
    if (now() - entry.lastUsed > ttlMs) {
      map.delete(key);
      return null;
    }
    entry.lastUsed = now();
    // LRU：读取后移到队尾
    map.delete(key);
    map.set(key, entry);

    let list = entry.items;
    if (filter !== undefined && filter !== null && filter !== '') {
      list = list.filter((item) => matchFilter(item, filter));
    }
    const start = Math.max(0, Number(offset) || 0);
    const size = Math.min(Math.max(Number(pageSize) || 20, 1), 200);
    const page = list.slice(start, start + size);
    const hasMore = start + page.length < list.length;
    return {
      result_id: key,
      source_tool: entry.sourceTool,
      total: entry.items.length,
      filtered: list.length,
      offset: start,
      limit: size,
      has_more: hasMore,
      next_offset: hasMore ? start + page.length : null,
      items: page,
    };
  }

  return {
    create,
    read,
    sweep,
    size: () => map.size,
    stats: () => [...map.values()].map((e) => ({ id: e.id, sourceTool: e.sourceTool, count: e.items.length, ageMs: now() - e.createdAt })),
  };
}
