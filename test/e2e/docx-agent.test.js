import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { buildDocx } from '../helpers/zip.js';
import { deferredApprover, startTestServer } from '../helpers/server.js';
import { startMockPage } from './harness.js';

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const DIST = path.join(ROOT, 'userscript', 'dist', 'yuanbao-local-agent.user.js');

const DOC = (title, rowA, rowB) => `
<w:p><w:r><w:t>${title}</w:t></w:r></w:p>
<w:p><w:r><w:t>这是 ${title} 的摘要段落。</w:t></w:r></w:p>
<w:tbl>
  <w:tr><w:tc><w:p><w:r><w:t>项目</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>值</w:t></w:r></w:p></w:tc></w:tr>
  <w:tr><w:tc><w:p><w:r><w:t>${rowA}</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>${rowB}</w:t></w:r></w:p></w:tc></w:tr>
</w:tbl>`;

/** 脚本化的"模型"：list_files → 逐个 read_docx（按页续读）→ 汇总成 Markdown 表格 */
function createModel(root) {
  const state = { files: [], idx: -1, pending: null, cells: [], pages: 0 };
  return {
    state,
    decide(text) {
      if (text.includes('用户请求：')) {
        return `先看有哪些 docx\n[[TOOL]] ${JSON.stringify({ name: 'list_files', args: { path: root, pattern: '*.docx' } })} [[/TOOL]]`;
      }
      const m = /\[\[TOOL_RESULT\]\]\s*([\s\S]*?)\s*\[\[\/TOOL_RESULT\]\]/.exec(text);
      if (!m) return '我不确定该做什么。';
      let payload;
      try {
        payload = JSON.parse(m[1]);
      } catch {
        return '结果解析失败。';
      }
      const data = payload.data || {};

      if (Array.isArray(data.files)) {
        state.files = data.files.filter((f) => !f.isDir).map((f) => f.name).sort();
        assert.ok(state.files.length > 0, 'list_files 必须返回 docx');
        state.idx = 0;
        state.pending = state.files[0];
        state.pages = 0;
        return `读取 ${state.pending}\n[[TOOL]] ${JSON.stringify({
          name: 'read_doc',
          args: { path: path.join(root, state.pending), limit: 300 },
        })} [[/TOOL]]`;
      }

      if (typeof data.text === 'string' && state.pending) {
        // 分页续读：服务端说还有下一页，就带 next.start 继续读同一个文件
        if (data.truncated && data.next && typeof data.next.start === 'number') {
          state.pages++;
          assert.ok(state.pages < 40, '分页疑似死循环');
          return `继续读 ${state.pending} 第 ${data.next.start} 段\n[[TOOL]] ${JSON.stringify({
            name: 'read_doc',
            args: { path: path.join(root, state.pending), start: data.next.start, limit: 300 },
          })} [[/TOOL]]`;
        }
        const firstLine = data.text.split('\n').find((l) => l.trim()) || '';
        state.cells.push({ file: state.pending, firstLine });
        state.pages = 0;
        state.idx++;
        if (state.idx < state.files.length) {
          state.pending = state.files[state.idx];
          return `继续读 ${state.pending}\n[[TOOL]] ${JSON.stringify({
            name: 'read_doc',
            args: { path: path.join(root, state.pending), limit: 300 },
          })} [[/TOOL]]`;
        }
        const rows = state.cells.map((c) => `| ${c.file} | ${c.firstLine} |`).join('\n');
        return `汇总完成：\n\n| 文件名 | 主题 |\n| --- | --- |\n${rows}`;
      }

      return '这个结果我不需要。';
    },
  };
}

async function setupBrowser(browser, { port, token }) {
  const context = await browser.newContext();
  await context.exposeBinding('__ybaXhr', async (_src, opts) => {
    const res = await fetch(opts.url, { method: opts.method, headers: opts.headers, body: opts.data });
    return { status: res.status, text: await res.text() };
  });
  await context.addInitScript(
    ({ p, t }) => {
      window.unsafeWindow = window;
      window.GM_info = { script: { version: 'e2e' } };
      const store = { yba_port: p, yba_token: t, yba_debug: true, yba_engine: 'legacy' };
      window.GM_getValue = (k, d) => (k in store ? store[k] : d);
      window.GM_setValue = (k, v) => {
        store[k] = v;
      };
      window.GM_registerMenuCommand = () => {};
      window.GM_addStyle = () => {};
      window.GM_xmlhttpRequest = (o) => {
        window
          .__ybaXhr({ url: o.url, method: o.method || 'GET', headers: o.headers || {}, data: o.data })
          .then((r) => o.onload && o.onload({ status: r.status, responseText: r.text }))
          .catch((e) => o.onerror && o.onerror(e));
        return { abort() {} };
      };
    },
    { p: port, t: token },
  );
  await context.addInitScript({ content: fs.readFileSync(DIST, 'utf8') });
  return context;
}

test('E2E：列出 → 逐个读 docx（含跨页续读）→ 汇总成表格', { timeout: 180000 }, async () => {
  const s = await startTestServer({ approver: deferredApprover() });
  const files = ['缠论-第1课.docx', '缠论-第2课.docx', '缠论-第3课.docx'];
  files.forEach((name, i) => {
    fs.writeFileSync(path.join(s.root, name), buildDocx(DOC(`课程${i + 1}`, `概念${i + 1}`, `结论${i + 1}`)));
  });
  // 第三个文件做成长文档：约 120 段，用 max_chars=300 强制多页，验证 next_start 续读
  const longBody = Array.from({ length: 120 }, (_, i) => `<w:p><w:r><w:t>长文档段落 ${i + 1}：缠论原文占位内容。</w:t></w:r></w:p>`).join('');
  fs.writeFileSync(path.join(s.root, files[2]), buildDocx(longBody));

  const execLog = [];
  const origExec = s.runtime.executor.exec.bind(s.runtime.executor);
  s.runtime.executor.exec = async (req) => {
    execLog.push({ name: req.name, args: req.args });
    return origExec(req);
  };

  const model = createModel(s.root);
  const mock = await startMockPage({ calls: [], listRoot: s.root, decide: model.decide });
  const browser = await chromium.launch();
  try {
    const context = await setupBrowser(browser, { port: s.port, token: s.cfg.token });
    const page = await context.newPage();
    await page.goto(mock.url);
    await page.waitForFunction(() => window.__yba && window.__yba.ready === true, null, { timeout: 20000 });
    await page.evaluate((t) => window.__yba.saveToken(t), s.cfg.token);
    await page.evaluate(() => window.__quill.setText('读取目录下所有 docx 并汇总成表格'));
    await page.evaluate(() => {
      window.__yba.start();
    });

    await page.waitForFunction(
      () => {
        const all = document.querySelectorAll('.agent-chat__bubble__content');
        const last = all[all.length - 1];
        return last && last.dataset.done === '1' && /\| --- \| --- \|/.test(last.textContent);
      },
      null,
      { timeout: 120000 },
    );

    const finalText = await page.evaluate(() => {
      const all = document.querySelectorAll('.agent-chat__bubble__content');
      return all[all.length - 1].textContent;
    });
    for (const f of files) assert.match(finalText, new RegExp(f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(finalText, /课程1/);
    assert.match(finalText, /长文档段落 1/);

    assert.equal(execLog[0].name, 'list_files');
    assert.ok(execLog.length >= 5, `应包含多页读取，实际 ${execLog.length} 次调用`);
    assert.ok(execLog.slice(1).every((e) => e.name === 'read_doc'));
    const pageArgs = execLog.slice(1).filter((e) => typeof e.args.start === 'number');
    assert.ok(pageArgs.length >= 1, '应出现跨页续读（start > 0）');
    assert.ok(pageArgs.every((e) => e.args.start > 0));
    for (const e of execLog.slice(1)) {
      assert.ok(fs.existsSync(e.args.path), `read_doc 路径应存在：${e.args.path}`);
    }
    assert.equal(model.state.cells.length, files.length);
    assert.equal(model.state.cells[2].file, files[2]);
  } finally {
    await browser.close();
    await mock.close();
    await s.close();
  }
});
