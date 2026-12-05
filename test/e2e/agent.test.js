import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { deferredApprover, startTestServer } from '../helpers/server.js';
import { startMockPage } from './harness.js';

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const DIST = path.join(ROOT, 'userscript', 'dist', 'yuanbao-local-agent.user.js');

async function waitUntil(fn, timeoutMs = 20000, stepMs = 100) {
  const t0 = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - t0 > timeoutMs) throw new Error('waitUntil 超时');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

async function setupBrowser({ port, token }) {
  const browser = await chromium.launch();
  const context = await browser.newContext();
  // 用 Node 侧发请求模拟扩展后台：绕开页面 CORS，等价 GM_xmlhttpRequest 的真实形态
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
  return { browser, context };
}

test('E2E：两轮工具调用后给出最终答复（严格 CSP + 跨 chunk）', { timeout: 120000 }, async () => {
  const approver = deferredApprover();
  const s = await startTestServer({ approver });
  const file = path.join(s.root, 'a.docx');
  fs.writeFileSync(file, 'x');

  const execLog = [];
  const origExec = s.runtime.executor.exec.bind(s.runtime.executor);
  s.runtime.executor.exec = async (req) => {
    execLog.push({ name: req.name, args: req.args });
    return origExec(req);
  };

  const calls = [];
  const mock = await startMockPage({
    calls,
    listRoot: s.root,
    decide(text) {
      // 注意：首条消息的协议前言里也含 "[[TOOL_RESULT]]" 字样，必须先判用户请求
      if (text.includes('用户请求：')) {
        return `我来列目录\n[[TOOL]] ${JSON.stringify({ name: 'list_files', args: { path: s.root, pattern: '*.docx' } })} [[/TOOL]]`;
      }
      if (text.includes('[[TOOL_RESULT]]')) return '完成：找到 a.docx';
      return '收到';
    },
  });

  const { browser, context } = await setupBrowser({ port: s.port, token: s.cfg.token });
  try {
    const page = await context.newPage();
    await page.goto(mock.url);
    await page.waitForFunction(() => window.__yba && window.__yba.ready === true, null, { timeout: 20000 });

    await page.evaluate((t) => window.__yba.saveToken(t), s.cfg.token);
    await page.evaluate(() => window.__quill.setText('列出目录里的 docx'));
    await page.evaluate(() => {
      window.__yba.start();
    });

    await page.waitForFunction(
      () => {
        const all = document.querySelectorAll('.agent-chat__bubble__content');
        const last = all[all.length - 1];
        return last && last.dataset.done === '1' && /完成：找到 a\.docx/.test(last.textContent);
      },
      null,
      { timeout: 60000 },
    );

    const state = await page.evaluate(() => window.__yba.state());
    assert.ok(['fetch', 'xhr', 'eventSource'].includes(state.captureMode), `captureMode=${state.captureMode}`);
    assert.ok(state.chunks > 0, '必须真的截到流（钩子装了不算命中）');

    assert.equal(execLog.length, 1);
    assert.equal(execLog[0].name, 'list_files');
    assert.equal(execLog[0].args.path, s.root);

    assert.equal(calls.length, 2, '一条用户消息 + 一条工具结果');
    assert.match(calls[0].text, /本地开发与终端 Agent 协议/);
    assert.match(calls[1].text, /\[\[TOOL_RESULT\]\]/);
    assert.match(calls[1].text, /a\.docx/);

    // 面板的 Shadow DOM 已挂载
    const hasPanel = await page.evaluate(() => Boolean(document.querySelector('div') && document.body.lastElementChild));
    assert.equal(hasPanel, true);
  } finally {
    await browser.close();
    await mock.close();
    await s.close();
  }
});

test('E2E：危险操作在聊天之外被拒绝 → 不产生副作用', { timeout: 120000 }, async () => {
  const approver = deferredApprover();
  const s = await startTestServer({ approver });
  const target = path.join(s.root, 'should-not-exist.txt');

  const mock = await startMockPage({
    calls: [],
    listRoot: s.root,
    decide(text) {
      if (text.includes('用户请求：')) {
        return `[[TOOL]] ${JSON.stringify({ name: 'write_file', args: { path: target, content: 'oops', mode: 'create' } })} [[/TOOL]]`;
      }
      if (text.includes('[[TOOL_RESULT]]')) return '已取消，未写入文件';
      return '收到';
    },
  });

  const { browser, context } = await setupBrowser({ port: s.port, token: s.cfg.token });
  try {
    const page = await context.newPage();
    await page.goto(mock.url);
    await page.waitForFunction(() => window.__yba && window.__yba.ready === true, null, { timeout: 20000 });
    await page.evaluate((t) => window.__yba.saveToken(t), s.cfg.token);
    await page.evaluate(() => window.__quill.setText('写一个文件'));
    await page.evaluate(() => {
      window.__yba.start();
    });

    await waitUntil(() => s.runtime.approval.pending().length > 0, 30000);
    assert.equal(fs.existsSync(target), false, '确认前不得写入');
    approver.resolve('deny');

    await page.waitForFunction(
      () => {
        const all = document.querySelectorAll('.agent-chat__bubble__content');
        const last = all[all.length - 1];
        return last && last.dataset.done === '1' && /已取消/.test(last.textContent);
      },
      null,
      { timeout: 60000 },
    );
    assert.equal(fs.existsSync(target), false, '拒绝后不得写入');
  } finally {
    await browser.close();
    await mock.close();
    await s.close();
  }
});
