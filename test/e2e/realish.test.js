// 仿真实元宝页：先出"正在深度思考…"占位 + 可见停止按钮，2.5s 后才流式输出真实答复。
// 锁住两个真实风险：把占位文案当最终答复、停止按钮还在时提前收尾。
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

test('E2E：占位文案与停止按钮不会让循环提前收尾', { timeout: 120000 }, async () => {
  const s = await startTestServer({ approver: deferredApprover() });
  const mock = await startMockPage({
    calls: [],
    listRoot: s.root,
    decide() {
      return '真实答复：目录里共有 3 个 docx，已经汇总成表格。';
    },
  });

  const browser = await chromium.launch();
  try {
    const context = await setupBrowser(browser, { port: s.port, token: s.cfg.token });
    const page = await context.newPage();
    await page.goto(mock.realishUrl);
    await page.waitForFunction(() => window.__yba && window.__yba.ready === true, null, { timeout: 20000 });
    await page.evaluate((t) => window.__yba.saveToken(t), s.cfg.token);
    // 用非文件类请求，避免触发"该动手却只聊天"的催办，专注验证占位文案与停止按钮
    await page.evaluate(() => window.__quill.setText('随便聊两句'));

    const t0 = Date.now();
    await page.evaluate(() => {
      window.__yba.start();
    });

    // 占位阶段：必须能观测到 generating=true（停止按钮可见）
    await page.waitForFunction(() => window.__yba.probe && window.__yba.state().running === true, null, { timeout: 10000 });
    const sawGenerating = await page
      .waitForFunction(
        async () => {
          const p = await window.__yba.probe();
          return p.generating === true;
        },
        null,
        { timeout: 15000 },
      )
      .then(() => true)
      .catch(() => false);
    assert.equal(sawGenerating, true, '生成期间应能识别到停止按钮');

    await page.waitForFunction(
      () => {
        const all = document.querySelectorAll('.agent-chat__bubble__content');
        const last = all[all.length - 1];
        return last && last.dataset.done === '1' && /真实答复/.test(last.textContent);
      },
      null,
      { timeout: 60000 },
    );
    await page.waitForFunction(() => window.__yba.state().running === false, null, { timeout: 30000 });
    const elapsed = Date.now() - t0;

    const finalText = await page.evaluate(() => {
      const all = document.querySelectorAll('.agent-chat__bubble__content');
      return all[all.length - 1].textContent;
    });
    assert.match(finalText, /真实答复/);
    assert.ok(!finalText.includes('正在深度思考'), '占位文案不得被当成最终答复');
    assert.ok(elapsed >= 2500, `不应在占位阶段就结束（耗时 ${elapsed}ms）`);
  } finally {
    await browser.close();
    await mock.close();
    await s.close();
  }
});
