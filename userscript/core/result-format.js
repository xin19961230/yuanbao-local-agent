// 单条结果的消息预算裁剪：支持 read_file 按完整行号切片重算 next.start_line，及兼容旧 next_offset。
function sizeOf(results) {
  return results.reduce((n, r) => n + JSON.stringify(r).length, 0);
}

/**
 * @param {Array} results [{tool, ok, data, error}]
 * @param {number} maxChars 消息级预算
 * @param {number} overhead 每条结果的协议包裹开销估计
 */
export function fitResults(results, maxChars = 10000, overhead = 80) {
  if (!Array.isArray(results) || results.length === 0) return results;
  if (sizeOf(results) + overhead * results.length <= maxChars) return results;

  const out = [];
  let used = 0;
  for (const r of results) {
    const exact = JSON.stringify(r).length + overhead;
    if (used + exact <= maxChars) {
      out.push(r);
      used += exact;
      continue;
    }

    // v3 read_file 行号分页：按完整行切片重算 lines 与 next.start_line
    if (r.ok !== false && r.data && typeof r.data.content === 'string' && typeof r.data.start_line === 'number') {
      const remaining = maxChars - used - overhead - 220;
      if (remaining > 40) {
        const lines = r.data.content.split('\n');
        const kept = [];
        let acc = 0;
        for (const ln of lines) {
          const nextLen = acc + ln.length + (kept.length ? 1 : 0);
          if (kept.length > 0 && nextLen > remaining) break;
          if (kept.length === 0 && ln.length > remaining) {
            kept.push(ln.slice(0, remaining));
            break;
          }
          kept.push(ln);
          acc = nextLen;
        }
        const startLine = r.data.start_line;
        const endLine = startLine + kept.length - 1;
        const totalLines = r.data.total_lines || endLine;
        const data = {
          ...r.data,
          content: kept.join('\n'),
          lines: `${startLine}-${endLine}/${totalLines}`,
          end_line: endLine,
          truncated: true,
          more: true,
          next: { start_line: endLine + 1 },
        };
        out.push({ ...r, data });
        used += JSON.stringify({ ...r, data }).length + overhead;
        continue;
      }
    }

    // 兼容旧 offset 模式
    if (r.ok !== false && r.data && typeof r.data.content === 'string' && typeof r.data.next_offset === 'number') {
      const remaining = maxChars - used - overhead - 200;
      const offset = Number(r.data.offset) || 0;
      const keep = Math.max(0, Math.min(r.data.content.length, remaining));
      if (keep > 0) {
        const data = {
          ...r.data,
          content: r.data.content.slice(0, keep),
          truncated: true,
          more: true,
          next_offset: offset + keep,
        };
        out.push({ ...r, data });
        used += JSON.stringify({ ...r, data }).length + overhead;
        continue;
      }
    }

    out.push({
      tool: r.tool,
      ok: false,
      error: {
        code: 'RESULT_BUDGET_EXCEEDED',
        message: '本轮结果总长超出消息预算，请缩小读取范围（limit / end_line / max_matches）后重试',
      },
    });
    used += 140;
  }
  return out;
}

export function estimateSize(results) {
  return sizeOf(results);
}
