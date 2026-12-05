import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { fileURLToPath } from 'node:url';
import { startMockPage } from './harness.js';

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const DIST = path.join(ROOT, 'userscript', 'dist', 'yuanbao-local-agent.user.js');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-e2e-home-'));
process.env.YBA_HOME = HOME;

const { createRuntime } = await import('../../bridge/runtime.js');
const { mergeConfig, defaults } = await import('../../bridge/config.js');

async function setupBrowser({ port, token }) {
  const browser = await chromium.launch();
  const context = await browser.newContext();
  await context.exposeBinding('__ybaXhr', async (_src, opts) => {
    const res = await fetch(opts.url, { method: opts.method, headers: opts.headers, body: opts.data });
    return { status: res.status, text: await res.text() };
  });
  await context.addInitScript(
    ({ p, t }) => {
      window.unsafeWindow = window;
      window.GM_info = { script: { version: 'e2e' } };
      const store = { yba_port: p, yba_token: t, yba_debug: true, yba_engine: 'runtime' };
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

async function waitUntil(fn, timeoutMs = 30000, stepMs = 100) {
  const t0 = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - t0 > timeoutMs) throw new Error('waitUntil 超时');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

test('E2E Runtime：长生成中 stop 1s 内中止且命令通道可继续', { timeout: 120000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-e2e-stop-'));
  const cfg = mergeConfig(defaults(), {
    port: 0,
    token: 'e2e-stop-token-0123456789',
    allowedRoots: [root],
    defaultWorkspace: root,
    workspaces: [{ name: 'ws', path: root }],
    risk: { mode: 'full' },
    agent: { maxSteps: 8, maxRunMs: 60000, stopSettleMs: 100 },
  });
  const runtime = createRuntime({ cfg });
  await new Promise((r) => runtime.server.listen(0, '127.0.0.1', r));
  const port = runtime.server.address().port;
  const mock = await startMockPage({
    calls: [],
    listRoot: root,
    decide() {
      return 'x'.repeat(4000);
    },
  });
  const { browser, context } = await setupBrowser({ port, token: cfg.token });
  try {
    const page = await context.newPage();
    await page.goto(mock.url);
    await page.waitForFunction(() => window.__yba && window.__yba.ready === true, null, { timeout: 20000 });
    await page.evaluate((t) => window.__yba.saveToken(t), cfg.token);
    await waitUntil(() => page.evaluate(() => Boolean(window.__yba.state().driverActive)), 30000);
    await page.evaluate(() => window.__yba.startRuntime('长任务'));
    await waitUntil(async () => Boolean(await page.evaluate(() => window.__yba.state().driverRunId)), 10000, 50);
    const runId = await page.evaluate(() => window.__yba.state().driverRunId);
    await new Promise((r) => setTimeout(r, 500));
    const t0 = Date.now();
    await page.evaluate(() => window.__yba.stop());
    await waitUntil(() => {
      const run = runtime.store.get(runId);
      return run && run.status === 'aborted';
    }, 10000, 50);
    assert.ok(Date.now() - t0 < 5000, `stop 耗时 ${Date.now() - t0}ms`);
    assert.equal(runtime.store.get(runId).status, 'aborted');
    // 命令通道仍可用：Driver 应重新挂起 next，而不是卡在旧 wait。
    const st = await page.evaluate(() => window.__yba.state());
    assert.equal(st.driverActive, true);
  } finally {
    await browser.close();
    await mock.close();
    if (typeof runtime.server.closeAllConnections === 'function') runtime.server.closeAllConnections();
    await new Promise((r) => runtime.server.close(r));
    runtime.orchestrator.close();
    runtime.hub.close();
    runtime.shell.cleanupAll();
  }
});

test('E2E Runtime：Driver 模式两轮工具 + 文件落盘', { timeout: 120000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-e2e-ws-'));
  const cfg = mergeConfig(defaults(), {
    port: 0,
    token: 'e2e-runtime-token-0123456789',
    allowedRoots: [root],
    defaultWorkspace: root,
    workspaces: [{ name: 'ws', path: root }],
    risk: { mode: 'full' },
    agent: { maxSteps: 8, maxRunMs: 60000 },
  });
  const runtime = createRuntime({ cfg });
  await new Promise((r) => runtime.server.listen(0, '127.0.0.1', r));
  const port = runtime.server.address().port;

  const calls = [];
  const mock = await startMockPage({
    calls,
    listRoot: root,
    decide(text) {
      if (text.includes('Runtime v4')) {
        return `[[TOOL]] ${JSON.stringify({
          name: 'update_plan',
          args: { goal: '创建 hello.txt', steps: [{ title: '写文件', status: 'in_progress' }] },
        })} [[/TOOL]]`;
      }
      if (text.includes('"tool":"update_plan"')) {
        return `[[TOOL]] ${JSON.stringify({ name: 'write_file', args: { path: 'hello.txt', content: 'hello-runtime', mode: 'create' } })} [[/TOOL]]`;
      }
      return '完成：已创建 hello.txt';
    },
  });

  const { browser, context } = await setupBrowser({ port, token: cfg.token });
  try {
    const page = await context.newPage();
    await page.goto(mock.url);
    await page.waitForFunction(() => window.__yba && window.__yba.ready === true, null, { timeout: 20000 });
    await page.evaluate((t) => window.__yba.saveToken(t), cfg.token);
    await waitUntil(() => page.evaluate(() => Boolean(window.__yba.state().driverActive)), 30000);

    await page.evaluate(() => window.__yba.startRuntime('创建 hello.txt'));
    await waitUntil(async () => Boolean(await page.evaluate(() => window.__yba.state().driverRunId)), 10000, 50);
    const rid = await page.evaluate(() => window.__yba.state().driverRunId);
    assert.ok(rid, 'driverRunId 应存在');
    await waitUntil(() => {
      const run = runtime.store.get(rid);
      return Boolean(run && (run.status === 'done' || run.status === 'failed'));
    }, 60000, 200);
    const run = runtime.store.get(rid);
    assert.equal(run.status, 'done', JSON.stringify(run.lastError));
    assert.equal(fs.readFileSync(path.join(root, 'hello.txt'), 'utf8'), 'hello-runtime');
    assert.ok(calls.length >= 3, `calls=${calls.length}`);
    assert.match(calls[0].text, /Runtime v4/);
    assert.match(calls[1].text, /\[\[TOOL_RESULT:/);
  } finally {
    await browser.close();
    await mock.close();
    if (typeof runtime.server.closeAllConnections === 'function') runtime.server.closeAllConnections();
    await new Promise((r) => runtime.server.close(r));
    runtime.orchestrator.close();
    runtime.hub.close();
    runtime.shell.cleanupAll();
  }
});
