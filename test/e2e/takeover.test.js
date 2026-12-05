// 真正的"随便说"验证：不点面板按钮，直接在输入框打字并点页面发送键，
// 脚本应自动接管、注入协议前言并跑完一轮工具调用。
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
      // 不设置 yba_agent_mode → 走默认 auto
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

test('E2E：换一种说法 + 正常点发送，也会被接管成 Agent', { timeout: 120000 }, async () => {
  const s = await startTestServer({ approver: deferredApprover() });
  fs.writeFileSync(path.join(s.root, 'a.txt'), 'hello');

  const execLog = [];
  const origExec = s.runtime.executor.exec.bind(s.runtime.executor);
  s.runtime.executor.exec = async (req) => {
    execLog.push(req.name);
    return origExec(req);
  };

  const calls = [];
  const mock = await startMockPage({
    calls,
    listRoot: s.root,
    decide(text) {
      if (text.includes('用户请求：')) {
        return `[[TOOL]] ${JSON.stringify({ name: 'list_files', args: { path: s.root } })} [[/TOOL]]`;
      }
      if (text.includes('[[TOOL_RESULT]]')) return '看完了：目录里有 a.txt。';
      return '收到';
    },
  });

  const browser = await chromium.launch();
  try {
    const context = await setupBrowser(browser, { port: s.port, token: s.cfg.token });
    const page = await context.newPage();
    await page.goto(mock.url);
    await page.waitForFunction(() => window.__yba && window.__yba.ready === true, null, { timeout: 20000 });
    await page.evaluate((t) => window.__yba.saveToken(t), s.cfg.token);

    // 关键：像普通用户一样，把话写进输入框，然后点页面上的发送键
    await page.evaluate(() => window.__quill.setText('帮我瞅瞅 D:\\data 里头都有啥文件'));
    await page.click('#yuanbao-send-btn');

    await page.waitForFunction(
      () => {
        const all = document.querySelectorAll('.agent-chat__bubble__content');
        const last = all[all.length - 1];
        return last && last.dataset.done === '1' && /看完了/.test(last.textContent);
      },
      null,
      { timeout: 60000 },
    );

    assert.deepEqual(execLog, ['list_files']);
    assert.equal(calls.length, 2, '只应有一次请求 + 一次结果回填（页面自身的发送必须被拦掉）');
    assert.match(calls[0].text, /本地开发与终端 Agent 协议/);
    assert.match(calls[0].text, /帮我瞅瞅 D:\\data 里头都有啥文件/);
  } finally {
    await browser.close();
    await mock.close();
    await s.close();
  }
});
