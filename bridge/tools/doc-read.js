// read_doc：统一读取 .docx（mammoth.convertToHtml + 轻量 HTML→段落/Markdown 表格）与 .pdf（pdf-parse@2.x PDFParse 类 API）。
import fs from 'node:fs';
import path from 'node:path';
import mammoth from 'mammoth';
import { PDFParse } from 'pdf-parse';
import { fail, parentHint, relDisplay, resolveToolPath, statSafe } from './common.js';

const MAX_DOCX_BYTES = 50 * 1024 * 1024;
const MAX_PDF_BYTES = 200 * 1024 * 1024;
const PDF_TIMEOUT_MS = 60000;
const PDF_CACHE_IDLE_MS = 60000;

let pdfCache = null; // { key, parser, total, timer }

function clearPdfCacheEntry() {
  if (!pdfCache) return;
  const old = pdfCache;
  pdfCache = null;
  if (old.timer) clearTimeout(old.timer);
  try {
    old.parser.destroy().catch(() => {});
  } catch {}
}

export async function closeDocCaches() {
  clearPdfCacheEntry();
}

function decodeHtmlEntities(s) {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16)));
}

function stripTags(html) {
  return decodeHtmlEntities(
    html
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n /g, '\n')
    .trim();
}

/** 将 mammoth.convertToHtml 输出转换为有序段落数组（含 Markdown 表格）。 */
export function htmlToStructuredParagraphs(html) {
  const paragraphs = [];
  let tables = 0;

  const withoutTables = html.replace(/<table[\s\S]*?<\/table>/gi, (tblHtml, offset) => {
    tables++;
    const rows = [];
    for (const tr of tblHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [];
      for (const cell of tr[1].matchAll(/<(?:td|th)[^>]*>([\s\S]*?)<\/(?:td|th)>/gi)) {
        cells.push(stripTags(cell[1]).replace(/\r?\n+/g, ' ').replace(/\|/g, '\\|'));
      }
      if (cells.length) rows.push(cells);
    }
    const mdLines = [];
    if (rows.length) {
      const cols = Math.max(...rows.map((r) => r.length));
      const pad = (r) => Array.from({ length: cols }, (_, i) => r[i] ?? '');
      const header = pad(rows[0]);
      mdLines.push(`| ${header.join(' | ')} |`);
      mdLines.push(`| ${header.map(() => '---').join(' | ')} |`);
      for (let i = 1; i < rows.length; i++) {
        mdLines.push(`| ${pad(rows[i]).join(' | ')} |`);
      }
    }
    return `\n<!--YBA_TBL:${paragraphs.length}:${offset}-->\n<p>${mdLines.join('\n')}</p>\n`;
  });

  const blockRe = /<(?:p|h[1-6]|li|blockquote)[^>]*>([\s\S]*?)<\/(?:p|h[1-6]|li|blockquote)>/gi;
  let m;
  while ((m = blockRe.exec(withoutTables))) {
    const t = stripTags(m[1]);
    if (t) {
      for (const part of t.split('\n')) {
        if (part.trim()) paragraphs.push(part.trim());
      }
    }
  }

  if (paragraphs.length === 0) {
    const plain = stripTags(withoutTables);
    if (plain) {
      for (const l of plain.split(/\r?\n/)) {
        if (l.trim()) paragraphs.push(l.trim());
      }
    }
  }
  return { paragraphs, tables };
}

async function readDocx(absPath, rel, args) {
  const st = fs.statSync(absPath);
  if (st.size > MAX_DOCX_BYTES) {
    fail('TOO_LARGE', `docx 过大（${Math.round(st.size / 1024 / 1024)} MB），上限 50 MB`);
  }
  const head = Buffer.alloc(Math.min(st.size, 8));
  const fd = fs.openSync(absPath, 'r');
  try {
    fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  if (head.length >= 8 && head.subarray(0, 8).equals(OLE_MAGIC)) {
    fail('BAD_DOC', 'docx 文件已加密（OLE 复合文档头），请先解除密码后再读取');
  }
  if (head.length < 2 || head[0] !== 0x50 || head[1] !== 0x4b) {
    fail('BAD_DOC', '不是有效的 docx 文件（缺少 ZIP 魔数）');
  }

  let result;
  try {
    result = await mammoth.convertToHtml({ path: absPath });
  } catch (err) {
    fail('BAD_DOC', `docx 解析失败：${err.message}`);
  }

  const { paragraphs, tables } = htmlToStructuredParagraphs(result.value || '');
  const start = Math.max(Number(args.start) || 0, 0);
  if (start >= paragraphs.length && paragraphs.length > 0) {
    fail('BAD_REQUEST', `start 越界（共 ${paragraphs.length} 段）`);
  }
  const limit = Math.min(Math.max(Number(args.limit) || 4000, 1), 16000);

  const picked = [];
  let chars = 0;
  let i = start;
  for (; i < paragraphs.length; i++) {
    const line = paragraphs[i];
    if (chars + line.length > limit && picked.length > 0) break;
    picked.push(line);
    chars += line.length + 1;
  }
  const truncated = i < paragraphs.length;
  return {
    path: rel,
    format: 'docx',
    unit: 'paragraph',
    text: picked.join('\n').slice(0, limit),
    start,
    count: picked.length,
    total: paragraphs.length,
    tables,
    text_layer: true,
    low_quality: false,
    truncated,
    more: truncated,
    next: truncated ? { start: i } : undefined,
  };
}

function qualityOf(text) {
  if (!text || text.length < 50) return { low_quality: false, reason: null };
  const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  const ascii = (text.match(/[\x20-\x7e]/g) || []).length;
  const odd = (text.match(/[\u0080-\u024f\u0370-\u03ff\u0400-\u04ff\u0530-\u058f]/g) || []).length;
  const ratio = odd / text.length;
  if (cjk === 0 && ascii / text.length < 0.4 && ratio > 0.35) {
    return { low_quality: true, reason: '文本层编码异常（可能是自定义字体），抽取结果可能乱码' };
  }
  return { low_quality: false, reason: null };
}

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(`${label}超时`), { code: 'TIMEOUT' })), ms);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function getPdfEntry(absPath, st) {
  const key = `${absPath}|${st.size}|${Number(st.mtimeMs)}`;
  if (pdfCache && pdfCache.key === key) {
    if (pdfCache.timer) clearTimeout(pdfCache.timer);
    pdfCache.timer = setTimeout(clearPdfCacheEntry, PDF_CACHE_IDLE_MS);
    pdfCache.timer.unref();
    return pdfCache;
  }
  clearPdfCacheEntry();
  const data = new Uint8Array(fs.readFileSync(absPath));
  const parser = new PDFParse({ data });
  try {
    const info = await withTimeout(parser.getInfo(), PDF_TIMEOUT_MS, 'PDF 元数据解析');
    const total = Number(info?.total) || 0;
    const timer = setTimeout(clearPdfCacheEntry, PDF_CACHE_IDLE_MS);
    timer.unref();
    pdfCache = { key, parser, total, timer };
    return pdfCache;
  } catch (err) {
    try {
      await parser.destroy();
    } catch {}
    if (err.code === 'TIMEOUT') fail('TIMEOUT', 'PDF 解析超时（文件可能过大或结构异常）');
    fail('BAD_DOC', `PDF 解析失败：${err.message}`);
  }
}

async function readPdf(absPath, rel, args) {
  const st = fs.statSync(absPath);
  if (st.size > MAX_PDF_BYTES) {
    fail('TOO_LARGE', `PDF 过大（${Math.round(st.size / 1024 / 1024)} MB），上限 200 MB`);
  }
  const head = Buffer.alloc(Math.min(st.size, 8));
  const fd = fs.openSync(absPath, 'r');
  try {
    fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (!head.toString('ascii').startsWith('%PDF-')) {
    fail('BAD_DOC', '不是有效的 PDF 文件（缺少 %PDF- 文件头）');
  }

  const entry = await getPdfEntry(absPath, st);
  const total = entry.total;
  const rawStart = Number(args.start);
  const start = !Number.isFinite(rawStart) || rawStart <= 0 ? 1 : Math.floor(rawStart);
  if (total > 0 && start > total) {
    fail('BAD_REQUEST', `start 页码越界（共 ${total} 页）`);
  }

  const limit = Math.min(Math.max(Number(args.limit) || 4000, 1), 16000);
  const maxPages = Math.min(5, Math.max(1, total - start + 1));
  const partial = Array.from({ length: maxPages }, (_, idx) => start + idx);

  let textRes;
  try {
    textRes = await withTimeout(entry.parser.getText({ partial }), PDF_TIMEOUT_MS, 'PDF 文本抽取');
  } catch (err) {
    clearPdfCacheEntry();
    if (err.code === 'TIMEOUT') fail('TIMEOUT', 'PDF 文本抽取超时');
    fail('BAD_DOC', `PDF 解析失败：${err.message}`);
  }

  const pageEntries = Array.isArray(textRes?.pages) ? textRes.pages : [];
  let text = '';
  let pagesRead = 0;
  let lastPage = start - 1;
  let singlePageTruncated = false;

  for (let idx = 0; idx < partial.length; idx++) {
    const pNum = partial[idx];
    const pObj = pageEntries.find((p) => p.num === pNum) || pageEntries[idx];
    const pageText = String(pObj?.text || '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (pagesRead > 0 && text.length + pageText.length + 2 > limit) break;
    if (pagesRead === 0 && pageText.length > limit) {
      text = pageText.slice(0, limit);
      pagesRead = 1;
      lastPage = pNum;
      singlePageTruncated = true;
      break;
    }
    text += (text ? '\n\n' : '') + pageText;
    pagesRead++;
    lastPage = pNum;
  }

  const quality = qualityOf(text);
  const truncated = lastPage < total;
  const warnings = [];
  if (quality.low_quality) warnings.push(quality.reason);
  if (text.length === 0) warnings.push('该 PDF 没有文本层（多为扫描件），需要 OCR 才能读取');
  if (singlePageTruncated) warnings.push('page_truncated');

  return {
    path: rel,
    format: 'pdf',
    unit: 'page',
    text: text.slice(0, limit),
    start,
    count: pagesRead,
    total,
    text_layer: text.length > 0,
    low_quality: quality.low_quality,
    warning: warnings.length ? warnings.join('；') : undefined,
    truncated,
    more: truncated,
    next: truncated ? { start: lastPage + 1 } : undefined,
  };
}

export const readDoc = {
  name: 'read_doc',
  risk: 'read',
  description: '读取 .docx（按段落/含表格）或 .pdf（按页）文档内容',
  params: { path: 'string', start: 'number?', limit: 'number?' },
  async run(args, ctx) {
    const target = resolveToolPath(ctx, args.path, { write: false });
    const st = statSafe(target.abs);
    if (!st) fail('NOT_FOUND', `文件不存在：${target.abs}`, parentHint(target.abs));
    if (!st.isFile()) fail('NOT_A_FILE', `不是文件：${target.abs}`);

    const ext = path.extname(target.abs).toLowerCase();
    const rel = relDisplay(ctx, target.abs);
    if (ext === '.docx') {
      return readDocx(target.abs, rel, args);
    }
    if (ext === '.pdf') {
      return readPdf(target.abs, rel, args);
    }
    fail('BAD_DOC', `不支持的文档格式：${ext || '(无扩展名)'}，仅支持 .docx 与 .pdf`);
  },
};
