#!/usr/bin/env node
// 真实元宝页面冒烟（无需登录）：把构建产物注入线上页面，验证
//   1) 脚本能在 document-start 装好、无未捕获异常
//   2) 输入框 / 发送键选择器在当前线上 DOM 命中
//   3) 捕获通道已安装（mode 仍为 unknown，因为还没有真实发送）
// 用法：node tools/smoke-real-page.js [url] [outFile]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIST = path.join(ROOT, 'userscript', 'dist', 'yuanbao-local-agent.user.js');
const url = process.argv[2] || 'https://yuanbao.tencent.com/chat/';
const outFile = process.argv[3] || path.join(ROOT, 'test', 'fixtures', 'probe', 'real-page-smoke.json');

const result = { url: null, at: new Date().toISOString(), ok: false, probe: null, errors: [], checks: {} };

const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    window.unsafeWindow = window;
    window.GM_info = { script: { version: 'smoke' } };
    const store = { yba_debug: true };
    window.GM_getValue = (k, d) => (k in store ? store[k] : d);
    window.GM_setValue = (k, v) => {
      store[k] = v;
    };
    window.GM_registerMenuCommand = () => {};
    window.GM_addStyle = () => {};
    // 冒烟环境没有本地服务：立即失败，不阻塞页面
    window.GM_xmlhttpRequest = (o) => {
      setTimeout(() => o.onerror && o.onerror(new Error('smoke: no local service')), 0);
      return { abort() {} };
    };
  });
  await context.addInitScript({ content: fs.readFileSync(DIST, 'utf8') });

  const page = await context.newPage();
  page.on('pageerror', (e) => result.errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') result.errors.push(`console: ${m.text()}`.slice(0, 300));
  });

  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForTimeout(6000);
  result.url = page.url();

  result.probe = await page.evaluate(() => (window.__yba ? window.__yba.probe() : null));
  result.state = await page.evaluate(() => (window.__yba ? window.__yba.state() : null));

  const p = result.probe || {};
  const sel = p.selectors || {};
  result.checks = {
    // 能拿到 probe 就说明入口脚本一路执行到文件末尾（无初始化异常）
    scriptLoaded: Boolean(p && p.selectors),
    inputHit: Boolean(sel.input && sel.input.hits > 0),
    sendHit: Boolean(sel.send && sel.send.hits > 0),
    newChatHit: Boolean(sel.newChat && sel.newChat.hits > 0),
    captureInstalled: Boolean(p.captureInstalled && p.captureInstalled.fetch && p.captureInstalled.xhr && p.captureInstalled.eventSource),
    // 只关心"是不是我们的脚本抛的"；页面自身未登录的 401 不算
    noScriptError: !result.errors.some((e) => /yba|__yba|userscript/i.test(e)),
  };
  result.notes = {
    bubbleHits: sel.bubble ? sel.bubble.hits : 0,
    bubbleNote: '未登录时没有消息气泡，命中 0 属预期',
    pageErrors: result.errors.length,
  };
  result.ok = Object.values(result.checks).every(Boolean);
} catch (err) {
  result.error = err.message;
} finally {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  await browser.close();
  if (!result.ok) process.exitCode = 1;
}
