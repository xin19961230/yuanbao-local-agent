import assert from 'node:assert/strict';
import test from 'node:test';
import { createCapture } from '../../userscript/adapters/capture.js';

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function readerFrom(chunks) {
  let i = 0;
  return {
    read: async () => (i < chunks.length ? { done: false, value: Buffer.from(chunks[i++], 'utf8') } : { done: true, value: undefined }),
  };
}

function makeFetch(chunks) {
  return async () => ({
    body: { getReader: () => readerFrom(chunks) },
    clone() {
      return this;
    },
  });
}

function makeWin() {
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.listeners = Object.create(null);
    }
    addEventListener(type, fn) {
      (this.listeners[type] || (this.listeners[type] = [])).push(fn);
    }
    emit(type, ev) {
      for (const fn of this.listeners[type] || []) fn(ev);
    }
  }
  FakeWS.CONNECTING = 0;
  FakeWS.OPEN = 1;
  FakeWS.CLOSING = 2;
  FakeWS.CLOSED = 3;

  class FakeXHR {
    constructor() {
      this.listeners = Object.create(null);
      this.readyState = 0;
      this.status = 0;
      this.responseText = '';
    }
    open() {}
    send() {}
    addEventListener(type, fn) {
      (this.listeners[type] || (this.listeners[type] = [])).push(fn);
    }
    emit(type) {
      for (const fn of this.listeners[type] || []) fn();
    }
  }
  FakeXHR.prototype.open = function () {};
  FakeXHR.prototype.send = function () {};

  return { fetch: makeFetch([]), XMLHttpRequest: FakeXHR, EventSource: function () {}, WebSocket: FakeWS };
}

test('capture：fetch SSE 累积文本并判定结束', async () => {
  const win = makeWin();
  win.fetch = makeFetch([
    'data: {"type":"text","msg":"你"}\n\n',
    'data: {"type":"text","msg":"好"}\n\ndata: [DO',
    'NE]\n\n',
  ]);
  const cap = createCapture({ win });
  cap.install();
  cap.begin();
  await win.fetch('/api/chat/abc', {});
  const ok = await cap.waitDone({ timeoutMs: 2000, idleMs: 100 });
  assert.equal(ok, true);
  assert.equal(cap.state.mode, 'fetch');
  assert.equal(cap.state.buffer, '你好');
  assert.ok(cap.state.chunks >= 2);
  assert.equal(await cap.waitFirstChunk(100), true);
});

test('capture：跨 chunk 切断的标记不丢字', async () => {
  const win = makeWin();
  win.fetch = makeFetch(['data: {"type":"text","msg":"[[TO', 'OL]] ok"}\n\n']);
  const cap = createCapture({ win });
  cap.install();
  cap.begin();
  await win.fetch('/api/chat/x', {});
  await cap.waitDone({ timeoutMs: 2000, idleMs: 100 });
  assert.equal(cap.state.buffer, '[[TOOL]] ok');
});

test('capture：即使未武装也记录出站请求 URL（用于反推真实接口）', async () => {
  const win = makeWin();
  win.fetch = makeFetch([]);
  const cap = createCapture({ win });
  cap.install();
  await win.fetch('/api/chat/guess', {});
  await win.fetch('https://example.com/other', {});
  const urls = cap.state.recent.map((r) => r.url);
  assert.ok(urls.includes('/api/chat/guess'));
  assert.ok(urls.includes('https://example.com/other'));
  assert.equal(cap.state.buffer, '', '未武装时不得污染缓冲区');
});

test('capture：WebSocket 文本帧可被捕获', async () => {
  const win = makeWin();
  const cap = createCapture({ win, urlPattern: /\/ws\/chat/ });
  cap.install();
  cap.begin();
  const ws = new win.WebSocket('wss://host/ws/chat');
  ws.emit('message', { data: '{"msg":"第一段"}' });
  ws.emit('message', { data: '第二段' });
  assert.equal(cap.state.mode, 'websocket');
  assert.equal(cap.state.buffer, '第一段第二段');
  ws.emit('close', {});
  assert.equal(cap.state.done, true);
  assert.ok(cap.state.installed.websocket);
});

test('capture：调试模式下缓存会话详情响应（供结构化取回复）', () => {
  const win = makeWin();
  const cap = createCapture({ win, debug: true });
  cap.install();
  const xhr = new win.XMLHttpRequest();
  xhr.open('GET', '/api/user/agent/conversation/v1/detail');
  xhr.responseText = JSON.stringify({ data: { messages: [{ text: '你好' }] } });
  xhr.status = 200;
  xhr.send();
  xhr.emit('loadend');
  assert.ok(cap.state.lastConversation);
  assert.match(cap.state.lastConversation.url, /conversation\/v1\/detail/);
  assert.deepEqual(cap.state.lastConversation.keys, ['data']);
  assert.match(cap.state.lastConversation.sample, /messages/);
});

test('capture：未开调试时不缓存会话详情', () => {
  const win = makeWin();
  const cap = createCapture({ win, debug: false });
  cap.install();
  const xhr = new win.XMLHttpRequest();
  xhr.open('GET', '/api/user/agent/conversation/v1/detail');
  xhr.responseText = '{"data":1}';
  xhr.send();
  xhr.emit('loadend');
  assert.equal(cap.state.lastConversation, undefined);
});

test('capture：未匹配 pattern 的流不进入缓冲区', async () => {
  const win = makeWin();
  win.fetch = makeFetch(['data: {"type":"text","msg":"不该出现"}\n\n']);
  const cap = createCapture({ win });
  cap.install();
  cap.begin();
  await win.fetch('https://example.com/api/other', {});
  await tick(50);
  assert.equal(cap.state.buffer, '');
  assert.equal(cap.state.mode, 'unknown');
});

test('capture：SSE 与 WebSocket 思考链事件(think/reasoning/thought)不污染正文缓冲区', async () => {
  const win = makeWin();
  win.fetch = makeFetch([
    'data: {"type":"think","msg":"我应该调用 [[TOOL]] {\\"name\\":\\"delete_file\\"} [[/TOOL]]"}\n\n',
    'data: {"type":"reasoning","msg":"继续推演"}\n\n',
    'data: {"type":"text","msg":"最终正文"}\n\n',
    'data: [DONE]\n\n',
  ]);
  const cap = createCapture({ win });
  cap.install();
  cap.begin();
  await win.fetch('/api/chat/think', {});
  await cap.waitDone({ timeoutMs: 2000, idleMs: 100 });
  assert.equal(cap.state.buffer, '最终正文');

  const ws = new win.WebSocket('wss://host/ws/chat');
  cap.begin();
  ws.emit('message', { data: JSON.stringify({ type: 'thought', msg: '[[TOOL]] {} [[/TOOL]]' }) });
  ws.emit('message', { data: JSON.stringify({ type: 'text', msg: 'WS正文' }) });
  assert.equal(cap.state.buffer, 'WS正文');
});
