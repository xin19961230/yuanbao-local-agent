#!/usr/bin/env node
// 真实页面 DOM 探测：把输出贴回给维护者，即可更新 userscript/adapters/dom-adapter.js 的选择器表。
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const url = process.argv[2] || 'https://yuanbao.tencent.com/chat/';
const outFile = process.argv[3] || '';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const result = { url: null, title: null, at: new Date().toISOString(), selectors: {}, candidates: [], sendCandidates: [] };

try {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForTimeout(6000);
  result.url = page.url();
  result.title = await page.title();
  result.selectors = await page.evaluate(() => {
    const q = (s) => document.querySelectorAll(s).length;
    return {
      '#search-bar .ql-editor': q('#search-bar .ql-editor'),
      '.chat-input-editor .ql-editor': q('.chat-input-editor .ql-editor'),
      '#yuanbao-send-btn': q('#yuanbao-send-btn'),
      '[class*="SendButton_sendButton"]': q('[class*="SendButton_sendButton"]'),
      '.icon-send': q('.icon-send'),
      '.agent-chat__bubble__content': q('.agent-chat__bubble__content'),
      'div[contenteditable="true"]': q('div[contenteditable="true"]'),
      textarea: q('textarea'),
      '.yb-new-chat-entry__item': q('.yb-new-chat-entry__item'),
      '[aria-label="New Chat"]': q('[aria-label="New Chat"]'),
      '[class*="stop"]': q('[class*="stop"]'),
      '[aria-label*="停止"]': q('[aria-label*="停止"]'),
    };
  });
  result.candidates = await page.evaluate(() =>
    [...document.querySelectorAll('div[contenteditable="true"], textarea')].slice(0, 8).map((e) => ({
      tag: e.tagName,
      cls: String(e.className || '').slice(0, 120),
      placeholder: e.getAttribute('data-placeholder') || e.getAttribute('placeholder') || '',
      width: Math.round(e.getBoundingClientRect().width),
    })),
  );
  result.sendCandidates = await page.evaluate(() =>
    [...document.querySelectorAll('[class*="send"], [class*="Send"], [id*="send"]')].slice(0, 10).map((e) => ({
      tag: e.tagName,
      id: e.id || '',
      cls: String(e.className || '').slice(0, 120),
    })),
  );
  result.bodyText = (await page.evaluate(() => document.body.innerText)).slice(0, 400);
} catch (err) {
  result.error = err.message;
} finally {
  const json = JSON.stringify(result, null, 2);
  if (outFile) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, json);
    console.log(`已写入 ${outFile}`);
  } else {
    console.log(json);
  }
  await browser.close();
}
