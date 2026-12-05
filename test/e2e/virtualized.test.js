// 虚拟列表场景：整页只有一个 assistant 气泡节点被复用，气泡数量恒定。
// 旧实现用"气泡数量增加"判定发送与回复，在这种页面上会永远等不到；本用例锁住修复。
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

test('E2E：气泡节点被复用（数量不变）时仍能拿到回复', { timeout: 120000 }, async () => {
  const s = await startTestServer({ approver: deferredApprover() });
  const mock = await startMockPage({
    calls: [],
    listRoot: s.root,
    decide() {
      return '虚拟列表场景：这条回复会被写进同一个气泡节点。';
    },
  });

  const browser = await chromium.launch();
  try {
    const context = await setupBrowser(browser, { port: s.port, token: s.cfg.token });
    const page = await context.newPage();
    await page.goto(mock.virtualUrl);
    await page.waitForFunction(() => window.__yba && window.__yba.ready === true, null, { timeout: 20000 });
    await page.evaluate((t) => window.__yba.saveToken(t), s.cfg.token);
    await page.evaluate(() => window.__quill.setText('随便说一句'));
    await page.evaluate(() => {
      window.__yba.start();
    });

    await page.waitForFunction(
      () => {
        const el = document.querySelector('.agent-chat__bubble__content');
        return el && el.dataset.done === '1' && /虚拟列表场景/.test(el.textContent);
      },
      null,
      { timeout: 60000 },
    );
    // 回复到手后控制器还要走完解析/收尾，等 running 归零再断言
    await page.waitForFunction(() => window.__yba.state().running === false, null, { timeout: 30000 });

    const info = await page.evaluate(() => ({
      bubbles: document.querySelectorAll('.agent-chat__bubble__content').length,
      state: window.__yba.state(),
    }));
    assert.equal(info.bubbles, 1, '气泡数量应始终为 1（节点被复用）');
    assert.equal(info.state.running, false, '循环应已结束而不是挂死');
  } finally {
    await browser.close();
    await mock.close();
    await s.close();
  }
});
