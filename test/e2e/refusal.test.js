// 真实失败场景回归：模型先用"我在沙盒里看不到 D 盘"推脱，
// 脚本应催办 → 仍推脱 → 强制给出一行可照抄的调用 → 模型照做 → 工具真的执行。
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
      const store = { yba_port: p, yba_token: t, yba_debug: true, yba_agent_mode: 'always', yba_engine: 'legacy' };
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

test('E2E：模型推脱"在沙盒里" → 强制调用后真的读到文件', { timeout: 180000 }, async () => {
  const s = await startTestServer({ approver: deferredApprover() });
  fs.writeFileSync(path.join(s.root, 'a.txt'), 'hello');
  const calls = [];
  const execLog = [];
  const refusal = '我这边没法读你的 D 盘，我实际运行在沙盒里，看不到这个目录。';
  const origExec = s.runtime.executor.exec.bind(s.runtime.executor);
  s.runtime.executor.exec = async (req) => {
    execLog.push(req.name);
    return origExec(req);
  };

  const mock = await startMockPage({
    calls,
    listRoot: s.root,
    decide(text) {
      // 注意：协议前言本身含 "[[TOOL_RESULT]]" 字样，必须先判"强制调用/用户请求"
      if (text.includes('强制调用')) {
        return `[[TOOL]] ${JSON.stringify({ name: 'list_files', args: { path: s.root } })} [[/TOOL]]`;
      }
      if (text.includes('用户请求：')) return refusal;
      if (text.includes('[[TOOL_RESULT]]')) return '读到了：目录里有 a.txt。';
      return refusal; // 催办消息也继续推脱，触发强制调用
    },
  });

  const browser = await chromium.launch();
  try {
    const context = await setupBrowser(browser, { port: s.port, token: s.cfg.token });
    const page = await context.newPage();
    await page.goto(mock.url);
    await page.waitForFunction(() => window.__yba && window.__yba.ready === true, null, { timeout: 20000 });
    await page.evaluate((t) => window.__yba.saveToken(t), s.cfg.token);

    await page.evaluate(() => window.__quill.setText('看看 D:\\data 里有什么'));
    await page.click('#yuanbao-send-btn');

    await page.waitForFunction(
      () => {
        const all = document.querySelectorAll('.agent-chat__bubble__content');
        const last = all[all.length - 1];
        return last && last.dataset.done === '1' && /读到了/.test(last.textContent);
      },
      null,
      { timeout: 90000 },
    );

    assert.deepEqual(execLog, ['list_files']);
    assert.ok(
      calls.some((c) => c.text.includes('强制调用')),
      '应发出过强制调用指令',
    );
    const finalText = await page.evaluate(() => {
      const all = document.querySelectorAll('.agent-chat__bubble__content');
      return all[all.length - 1].textContent;
    });
    assert.match(finalText, /读到了/);
    assert.ok(!/沙盒/.test(finalText), '最终答复不应再是推脱');
  } finally {
    await browser.close();
    await mock.close();
    await s.close();
  }
});
