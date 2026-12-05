// read_file：按行号窗口读取文本文件（16 MiB 上限，单行超 1000 字截断，UTF-8/BOM/GBK 自动识别）。
import fs from 'node:fs';
import { decodeText, fail, parentHint, relDisplay, resolveToolPath, sha256Buf, statSafe } from './common.js';

export const readFile = {
  name: 'read_file',
  risk: 'read',
  description: '按行号阅读文本文件片段（返回带行号文本与 sha256）',
  params: { path: 'string', start_line: 'number?', end_line: 'number?', max_chars: 'number?' },
  run(args, ctx) {
    const target = resolveToolPath(ctx, args.path, { write: false });
    const st = statSafe(target.abs);
    if (!st) fail('NOT_FOUND', `文件不存在：${target.abs}`, parentHint(target.abs));
    if (!st.isFile()) fail('NOT_A_FILE', `不是文件：${target.abs}`);

    const maxFileBytes = ctx.cfg?.limits?.maxReadFileBytes || 16 * 1024 * 1024;
    if (st.size > maxFileBytes) {
      fail('TOO_LARGE', `文件过大（${Math.round(st.size / 1024 / 1024)} MB），上限 ${Math.round(maxFileBytes / 1024 / 1024)} MB`, '请改用 grep_search 检索关键词');
    }

    const buf = fs.readFileSync(target.abs);
    if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) {
      fail('BINARY_FILE', '这是二进制文件', '如需读取 Word/PDF，请用 read_doc');
    }

    const decoded = decodeText(buf);
    const allLines = decoded.text.split(/\r?\n/);
    const totalLines = allLines.length;

    const startLine = Math.max(Number(args.start_line) || 1, 1);
    if (startLine > totalLines && totalLines > 0) {
      fail('BAD_REQUEST', `start_line 越界（共 ${totalLines} 行）`);
    }

    const defaultMaxChars = ctx.cfg?.limits?.maxReadChars || 6000;
    const maxChars = Math.min(Math.max(Number(args.max_chars) || defaultMaxChars, 1), defaultMaxChars * 2);
    const maxLineChars = ctx.cfg?.limits?.maxLineChars || 1000;
    const requestedEnd = args.end_line !== undefined ? Math.max(Number(args.end_line), startLine) : startLine + 199;
    const endCap = Math.min(requestedEnd, totalLines);

    const outLines = [];
    let usedChars = 0;
    let lastIncluded = startLine - 1;
    let budgetHit = false;

    for (let ln = startLine; ln <= endCap; ln++) {
      let lineText = allLines[ln - 1];
      if (lineText.length > maxLineChars) {
        lineText = `${lineText.slice(0, maxLineChars)}...[truncated]`;
      }
      const formatted = `${ln}| ${lineText}`;
      const addLen = formatted.length + (outLines.length ? 1 : 0);
      if (outLines.length > 0 && usedChars + addLen > maxChars) {
        budgetHit = true;
        break;
      }
      outLines.push(formatted);
      usedChars += addLen;
      lastIncluded = ln;
      if (usedChars >= maxChars) {
        if (ln < endCap || ln < totalLines) budgetHit = true;
        break;
      }
    }

    const truncated = lastIncluded < totalLines && (budgetHit || endCap < totalLines);
    const nextStart = truncated ? lastIncluded + 1 : undefined;
    return {
      path: relDisplay(ctx, target.abs),
      encoding: decoded.encoding,
      lines: `${startLine}-${Math.max(lastIncluded, startLine)}/${totalLines}`,
      start_line: startLine,
      end_line: Math.max(lastIncluded, startLine),
      total_lines: totalLines,
      content: outLines.join('\n'),
      size: st.size,
      sha256: st.size <= 8 * 1024 * 1024 ? sha256Buf(buf) : undefined,
      truncated,
      more: truncated,
      next: truncated ? { start_line: nextStart } : undefined,
    };
  },
};
