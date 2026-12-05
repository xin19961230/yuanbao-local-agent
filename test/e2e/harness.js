// E2E 夹具：真实 node:http 分片 SSE + 真实 Quill + 严格 CSP 页面。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 虚拟列表变体：整页只保留一个 assistant 气泡并原地替换文本，
 * 用来验证"气泡节点被复用/数量不变"时 DOM 通道仍然能拿到回复。
 */
const VIRTUAL_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><link rel="stylesheet" href="/quill.css">
<style>body{font-family:sans-serif;padding:20px}#bubbles{margin-top:20px}
#yuanbao-send-btn{display:inline-block;padding:6px 14px;background:#3b82f6;color:#fff;border-radius:6px;cursor:pointer}
#yuanbao-send-btn.SendButton_disabled__x{background:#9aa4b2;cursor:not-allowed}</style>
</head><body>
<div id="search-bar"><div id="editor"></div></div>
<div id="yuanbao-send-btn" class="SendButton_sendButton__x SendButton_disabled__x">SEND</div>
<div id="bubbles"></div>
<script src="/quill.js"></script>
<script src="/virtual.js"></script>
</body></html>`;

const VIRTUAL_JS = `
const quill = new Quill('#editor', { theme: 'snow', modules: { toolbar: false } });
window.__quill = quill;
const sendBtn = document.getElementById('yuanbao-send-btn');
const bubble = document.createElement('div');
bubble.className = 'agent-chat__bubble__content';
bubble.textContent = '上一条历史回复';
document.getElementById('bubbles').appendChild(bubble);

function syncSendState() {
  sendBtn.classList.toggle('SendButton_disabled__x', quill.getText().trim().length === 0);
}
quill.on('text-change', syncSendState);
syncSendState();

async function send() {
  const text = quill.getText().replace(/\\n$/, '');
  if (!text.trim()) return;
  quill.setText('');
  const res = await fetch('/api/chat/mock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let acc = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\\n\\n')) >= 0) {
      const evt = buf.slice(0, i);
      buf = buf.slice(i + 2);
      for (const line of evt.split('\\n')) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const j = JSON.parse(payload);
          if (j.msg) {
            acc += j.msg;
            bubble.textContent = acc;
          }
        } catch {}
      }
    }
  }
  bubble.dataset.done = '1';
}
document.getElementById('yuanbao-send-btn').addEventListener('click', send);
`;

const PAGE_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><link rel="stylesheet" href="/quill.css">
<style>body{font-family:sans-serif;padding:20px}#bubbles{margin-top:20px}
#yuanbao-send-btn{display:inline-block;padding:6px 14px;background:#3b82f6;color:#fff;border-radius:6px;cursor:pointer}
#yuanbao-send-btn.SendButton_disabled__x{background:#9aa4b2;cursor:not-allowed}</style>
</head><body>
<!-- 结构对齐 2026-12-03 线上实测：#search-bar .ql-editor / #yuanbao-send-btn -->
<div id="search-bar"><div id="editor"></div></div>
<div id="yuanbao-send-btn" class="SendButton_sendButton__x SendButton_disabled__x">SEND</div>
<div id="bubbles"></div>
<script src="/quill.js"></script>
<script src="/page.js"></script>
</body></html>`;

const PAGE_JS = `
const quill = new Quill('#editor', { theme: 'snow', modules: { toolbar: false } });
window.__quill = quill;
window.__chunksSeen = 0;

const sendBtn = document.getElementById('yuanbao-send-btn');
function syncSendState() {
  const empty = quill.getText().trim().length === 0;
  sendBtn.classList.toggle('SendButton_disabled__x', empty);
}
quill.on('text-change', syncSendState);
syncSendState();

function addBubble(role, text) {
  const wrap = document.createElement('div');
  wrap.className = 'agent-chat__bubble';
  wrap.dataset.role = role;
  const c = document.createElement('div');
  c.className = 'agent-chat__bubble__content';
  c.textContent = text || '';
  wrap.appendChild(c);
  document.getElementById('bubbles').appendChild(wrap);
  return c;
}

async function send() {
  const text = quill.getText().replace(/\\n$/, '');
  if (!text.trim()) return;
  addBubble('user', text);
  quill.setText('');
  const content = addBubble('assistant', '');
  const res = await fetch('/api/chat/mock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    window.__chunksSeen++;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\\n\\n')) >= 0) {
      const evt = buf.slice(0, i);
      buf = buf.slice(i + 2);
      for (const line of evt.split('\\n')) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const j = JSON.parse(payload);
          if (j.msg) content.textContent += j.msg;
        } catch {}
      }
    }
  }
  content.dataset.done = '1';
}

document.getElementById('yuanbao-send-btn').addEventListener('click', send);
`;

/**
 * "仿真实页面"：先显示"正在深度思考…"占位 + 可见的停止按钮，2.5s 后才流式输出真实答复，
 * 结束再隐藏停止按钮。用来验证完成判定不会被占位文案或中途暂停骗过。
 */
const REALISH_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><link rel="stylesheet" href="/quill.css">
<style>body{font-family:sans-serif;padding:20px}#bubbles{margin-top:20px}
#yuanbao-send-btn{display:inline-block;padding:6px 14px;background:#3b82f6;color:#fff;border-radius:6px;cursor:pointer}
#yuanbao-send-btn.SendButton_disabled__x{background:#9aa4b2;cursor:not-allowed}
#stop-gen{padding:4px 10px;margin-left:8px}</style>
</head><body>
<div id="search-bar"><div id="editor"></div></div>
<div id="yuanbao-send-btn" class="SendButton_sendButton__x SendButton_disabled__x">SEND</div>
<button id="stop-gen" aria-label="停止生成" style="display:none">停止</button>
<div id="bubbles"></div>
<script src="/quill.js"></script>
<script src="/realish.js"></script>
</body></html>`;

const REALISH_JS = `
const quill = new Quill('#editor', { theme: 'snow', modules: { toolbar: false } });
window.__quill = quill;
const sendBtn = document.getElementById('yuanbao-send-btn');
const stopBtn = document.getElementById('stop-gen');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function syncSendState() {
  sendBtn.classList.toggle('SendButton_disabled__x', quill.getText().trim().length === 0);
}
quill.on('text-change', syncSendState);
syncSendState();

function addBubble(role, text) {
  const wrap = document.createElement('div');
  wrap.dataset.role = role;
  const c = document.createElement('div');
  c.className = 'agent-chat__bubble__content';
  c.textContent = text || '';
  wrap.appendChild(c);
  document.getElementById('bubbles').appendChild(wrap);
  return c;
}

async function send() {
  const text = quill.getText().replace(/\\n$/, '');
  if (!text.trim()) return;
  quill.setText('');
  addBubble('user', text);
  const c = addBubble('assistant', '正在深度思考…');
  stopBtn.style.display = 'inline-block';
  await sleep(2500);
  c.textContent = '';
  const res = await fetch('/api/chat/mock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\\n\\n')) >= 0) {
      const evt = buf.slice(0, i);
      buf = buf.slice(i + 2);
      for (const line of evt.split('\\n')) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const j = JSON.parse(payload);
          if (j.msg) c.textContent += j.msg;
        } catch {}
      }
    }
  }
  stopBtn.style.display = 'none';
  c.dataset.done = '1';
}
document.getElementById('yuanbao-send-btn').addEventListener('click', send);
`;

/** 把回复切成小块，并故意在 "[[TO" 处切开，验证跨 chunk 容错。 */
export function chunkReply(reply, size = 9) {
  const cut = reply.indexOf('[[TOOL');
  const pieces = [];
  let i = 0;
  while (i < reply.length) {
    let end = Math.min(reply.length, i + size);
    if (cut >= 0 && i < cut + 3 && end > cut + 3) end = cut + 3; // 正好切在 [[TO | OL
    pieces.push(reply.slice(i, end));
    i = end;
  }
  return pieces;
}

/**
 * @param {{decide:(text:string, ctx:any)=>string, listRoot:string, calls:Array}} opts
 */
export async function startMockPage({ decide, listRoot, calls = [] }) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      const html = PAGE_HTML;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        // 严格 CSP：内联 script 会被拦；我们的脚本必须不依赖注入
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'",
      });
      res.end(html);
      return;
    }
    if (url.pathname === '/page.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(PAGE_JS);
      return;
    }
    if (url.pathname === '/virtual') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'",
      });
      res.end(VIRTUAL_HTML);
      return;
    }
    if (url.pathname === '/virtual.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(VIRTUAL_JS);
      return;
    }
    if (url.pathname === '/realish') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'",
      });
      res.end(REALISH_HTML);
      return;
    }
    if (url.pathname === '/realish.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(REALISH_JS);
      return;
    }
    if (url.pathname === '/quill.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(fs.readFileSync(path.join(ROOT, 'node_modules', 'quill', 'dist', 'quill.js')));
      return;
    }
    if (url.pathname === '/quill.css') {
      res.writeHead(200, { 'Content-Type': 'text/css' });
      res.end(fs.readFileSync(path.join(ROOT, 'node_modules', 'quill', 'dist', 'quill.snow.css')));
      return;
    }
    if (url.pathname === '/api/chat/mock' && req.method === 'POST') {
      let body = '';
      for await (const c of req) body += c;
      let text = '';
      try {
        text = JSON.parse(body).text || '';
      } catch {}
      calls.push({ text });
      const decision = decide(text, { listRoot });
      const spec = typeof decision === 'string' ? { reply: decision } : (decision || { reply: '' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      if (spec.think) {
        for (const piece of chunkReply(spec.think)) {
          res.write(`data: ${JSON.stringify({ type: 'think', msg: piece })}\n\n`);
          await sleep(10);
        }
      }
      for (const piece of chunkReply(spec.reply || '')) {
        res.write(`data: ${JSON.stringify({ type: 'text', msg: piece })}\n\n`);
        await sleep(15);
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/`,
    virtualUrl: `http://127.0.0.1:${port}/virtual`,
    realishUrl: `http://127.0.0.1:${port}/realish`,
    calls,
    close: () => new Promise((r) => server.close(r)),
  };
}
