#!/usr/bin/env node
// 真实元宝页面 Driver 冒烟（无需登录）：验证 v4 油猴脚本能在线上页面 attach 到本机 Runtime。
// 用法：node tools/smoke-driver-page.js [url]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { mergeConfig, defaults } from '../bridge/config.js';
import { createRuntime } from '../bridge/runtime.js';

const url = process.argv[2] || 'https://yuanbao.tencent.com/chat/naQivTmsDa';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-driver-smoke-home-'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-driver-smoke-ws-'));
process.env.YBA_HOME = home;

const token = 'driver-smoke-token-0123456789';
const cfg = mergeConfig(defaults(), {
  port: 0,
  token,
  allowedRoots: [root],
  defaultWorkspace: root,
  workspaces: [{ name: 'smoke', path: root }],
  risk: { mode: 'full' },
});
const runtime = createRuntime({ cfg });
await new Promise((r) => runtime.server.listen(0, '127.0.0.1', r));
const port = runtime.server.address().port;

const result = { url: null, at: new Date().toISOString(), ok: false, checks: {}, state: null, driver: null, errors: [] };
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.exposeBinding('__ybaXhr', async (_src, opts) => {
    const res = await fetch(opts.url, { method: opts.method, headers: opts.headers, body: opts.data });
    return { status: res.status, text: await res.text() };
  });
  await context.addInitScript(
    ({ p, t }) => {
      window.unsafeWindow = window;
      window.GM_info = { script: { version: 'driver-smoke' } };
      const store = { yba_port: p, yba_token: t, yba_persist_token: true, yba_debug: true, yba_engine: 'runtime' };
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
  await context.addInitScript({ content: fs.readFileSync(new URL('../userscript/dist/yuanbao-local-agent.user.js', import.meta.url), 'utf8') });

  const page = await context.newPage();
  page.on('pageerror', (e) => result.errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') result.errors.push(`console: ${m.text()}`.slice(0, 300));
  });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForTimeout(7000);
  result.url = page.url();
  result.state = await page.evaluate(() => (window.__yba ? window.__yba.state() : null));
  const d = result.state?.driverId ? runtime.hub.state(result.state.driverId) : null;
  result.driver = d;
  let newChatOk = false;
  if (d) {
    try {
      const ack = await runtime.hub.request(d.driverId, 'new_chat', { runId: 'r_driver_smoke', reason: 'smoke' }, { timeoutMs: 15000 });
      newChatOk = ack.status === 'ok';
    } catch (err) {
      result.newChatError = err.message;
    }
  }
  result.checks = {
    scriptLoaded: Boolean(result.state),
    driverActive: Boolean(result.state?.driverActive),
    driverRegistered: Boolean(d && ['active', 'degraded'].includes(d.status)),
    selectorsOk: Boolean(d && d.selectors?.input > 0 && d.selectors?.send > 0),
    newChatCommand: newChatOk,
    noScriptError: !result.errors.some((e) => /yba|__yba|userscript/i.test(e)),
  };
  result.ok = Object.values(result.checks).every(Boolean);
} catch (err) {
  result.error = err.message;
} finally {
  console.log(JSON.stringify(result, null, 2));
  await browser.close();
  if (typeof runtime.server.closeAllConnections === 'function') runtime.server.closeAllConnections();
  await new Promise((r) => runtime.server.close(r));
  runtime.orchestrator.close();
  runtime.hub.close();
  runtime.shell.cleanupAll();
  if (!result.ok) process.exitCode = 1;
}
