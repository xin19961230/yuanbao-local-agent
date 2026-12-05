// 页面侧捕获：fetch / XHR / EventSource / WebSocket 四套钩子；严格过滤思考链帧。
// @sandbox raw 下脚本与页面同上下文，直接赋值即可，不注入 <script>，因此不受 CSP 约束。
import { CAPTURE_MODES } from '../core/protocol.js';

function classifyJsonChunk(j) {
  if (!j || typeof j !== 'object') return { kind: 'ignore', text: '' };
  const t = typeof j.type === 'string' ? j.type.toLowerCase() : '';
  if (t === 'think' || t === 'reasoning' || t === 'thought' || t === 'thinking') {
    return { kind: 'think', text: '' };
  }
  if (typeof j.msg === 'string') {
    if (t === '' || t === 'text' || t === 'markdown') return { kind: 'text', text: j.msg };
    return { kind: 'ignore', text: '' };
  }
  if (typeof j.text === 'string' && (t === '' || t === 'text' || t === 'markdown')) {
    return { kind: 'text', text: j.text };
  }
  if (typeof j.reasoning_content === 'string' && !j.msg && !j.text) {
    return { kind: 'think', text: '' };
  }
  return { kind: 'ignore', text: '' };
}

function createSseParser(onText, onEnd, onThink) {
  let buf = '';
  function handle(evt) {
    for (const line of evt.split('\n')) {
      const s = line.trim();
      if (!s.startsWith('data:')) continue;
      const payload = s.slice(5).trim();
      if (payload === '[DONE]') {
        onEnd();
        continue;
      }
      let j;
      try {
        j = JSON.parse(payload);
      } catch {
        continue;
      }
      const c = classifyJsonChunk(j);
      if (c.kind === 'think' && onThink) onThink();
      else if (c.kind === 'text' && c.text) onText(c.text);
    }
  }
  return {
    feed(chunk) {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        handle(buf.slice(0, idx));
        buf = buf.slice(idx + 2);
      }
    },
    flush() {
      if (buf.trim()) handle(buf);
      buf = '';
    },
  };
}

export function createCapture({
  win = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window,
  urlPattern = /\/api\/.*chat/i,
  debug = false,
  onThinking = null,
} = {}) {
  const state = {
    installed: { fetch: false, xhr: false, eventSource: false, websocket: false },
    mode: CAPTURE_MODES.UNKNOWN,
    armed: false,
    thinking: false,
    chunks: 0,
    chars: 0,
    buffer: '',
    done: false,
    lastAt: 0,
    recent: [],
  };
  let notify = null;

  function note(kind, url) {
    const u = String(url || '').slice(0, 300);
    if (!u) return;
    state.recent.push({ kind, url: u, t: Date.now() });
    if (state.recent.length > 40) state.recent.shift();
  }

  function emitThink() {
    if (!state.armed) return;
    state.thinking = true;
    state.lastAt = Date.now();
    if (typeof onThinking === 'function') onThinking(true);
    if (notify) notify();
  }

  function emit(source, text) {
    if (!state.armed || !text) return;
    if (state.mode === CAPTURE_MODES.UNKNOWN) state.mode = source;
    state.thinking = false;
    state.chunks++;
    state.chars += text.length;
    state.buffer += text;
    state.lastAt = Date.now();
    if (notify) notify();
  }

  function end() {
    if (!state.armed) return;
    state.thinking = false;
    state.done = true;
    if (notify) notify();
  }

  function installFetch() {
    const orig = win.fetch;
    if (typeof orig !== 'function' || orig.__yba) return false;
    const patched = function (...args) {
      const p = orig.apply(this, args);
      try {
        const raw = args[0];
        const url = typeof raw === 'string' ? raw : raw && raw.url ? String(raw.url) : '';
        note(CAPTURE_MODES.FETCH, url);
        if (urlPattern.test(url)) {
          p.then((res) => {
            if (!res || !res.body || typeof res.clone !== 'function') return;
            const reader = res.clone().body.getReader();
            const dec = new TextDecoder();
            const parser = createSseParser((t) => emit(CAPTURE_MODES.FETCH, t), () => end(), emitThink);
            (function pump() {
              reader
                .read()
                .then(({ done, value }) => {
                  if (done) {
                    parser.flush();
                    end();
                    return;
                  }
                  parser.feed(dec.decode(value, { stream: true }));
                  pump();
                })
                .catch(() => end());
            })();
          }).catch(() => {});
        }
      } catch {}
      return p;
    };
    patched.__yba = true;
    win.fetch = patched;
    state.installed.fetch = true;
    return true;
  }

  function installXhr() {
    const XHR = win.XMLHttpRequest;
    if (!XHR || !XHR.prototype || XHR.prototype.__yba) return false;
    const origOpen = XHR.prototype.open;
    const origSend = XHR.prototype.send;
    XHR.prototype.open = function (method, url, ...rest) {
      try {
        this.__ybaUrl = String(url);
        note(CAPTURE_MODES.XHR, url);
      } catch {}
      return origOpen.call(this, method, url, ...rest);
    };
    XHR.prototype.send = function (...args) {
      try {
        if (urlPattern.test(this.__ybaUrl || '')) {
          let seen = 0;
          const parser = createSseParser((t) => emit(CAPTURE_MODES.XHR, t), () => end(), emitThink);
          this.addEventListener('readystatechange', () => {
            try {
              if (this.readyState === 3 || this.readyState === 4) {
                const text = this.responseText || '';
                if (text.length > seen) {
                  parser.feed(text.slice(seen));
                  seen = text.length;
                }
                if (this.readyState === 4) end();
              }
            } catch {}
          });
        } else if (debug && /\/conversation\/|\/messages?/i.test(this.__ybaUrl || '')) {
          this.addEventListener('loadend', () => {
            try {
              const text = this.responseText || '';
              if (!text || text.length > 500000) return;
              const j = JSON.parse(text);
              state.lastConversation = {
                url: this.__ybaUrl,
                status: this.status,
                keys: j && typeof j === 'object' ? Object.keys(j).slice(0, 20) : [],
                sample: text.slice(0, 800),
                t: Date.now(),
              };
            } catch {}
          });
        }
      } catch {}
      return origSend.apply(this, args);
    };
    XHR.prototype.__yba = true;
    state.installed.xhr = true;
    return true;
  }

  function installEventSource() {
    const ES = win.EventSource;
    if (typeof ES !== 'function' || ES.__yba) return false;
    const Wrapped = function (url, opts) {
      const es = new ES(url, opts);
      try {
        note(CAPTURE_MODES.EVENTSOURCE, url);
        if (urlPattern.test(String(url))) {
          const parser = createSseParser((t) => emit(CAPTURE_MODES.EVENTSOURCE, t), () => end(), emitThink);
          es.addEventListener('message', (e) => parser.feed(`data: ${e.data}\n\n`));
          es.addEventListener('error', () => end());
        }
      } catch {}
      return es;
    };
    Wrapped.prototype = ES.prototype;
    Wrapped.__yba = true;
    win.EventSource = Wrapped;
    state.installed.eventSource = true;
    return true;
  }

  function installWebSocket() {
    const WS = win.WebSocket;
    if (typeof WS !== 'function' || WS.__yba) return false;
    const Wrapped = function (url, protocols) {
      const ws = protocols === undefined ? new WS(url) : new WS(url, protocols);
      try {
        note(CAPTURE_MODES.WEBSOCKET, url);
        ws.addEventListener('message', (e) => {
          if (!state.armed || typeof e.data !== 'string') return;
          try {
            const j = JSON.parse(e.data);
            const c = classifyJsonChunk(j);
            if (c.kind === 'think') {
              emitThink();
              return;
            }
            if (c.kind === 'text') {
              if (c.text) emit(CAPTURE_MODES.WEBSOCKET, c.text);
              return;
            }
            if (c.kind === 'ignore') return;
          } catch {
            /* 非 JSON 帧按纯文本增量 */
          }
          emit(CAPTURE_MODES.WEBSOCKET, e.data);
        });
        ws.addEventListener('close', () => end());
      } catch {}
      return ws;
    };
    Wrapped.prototype = WS.prototype;
    Wrapped.CONNECTING = WS.CONNECTING;
    Wrapped.OPEN = WS.OPEN;
    Wrapped.CLOSING = WS.CLOSING;
    Wrapped.CLOSED = WS.CLOSED;
    Wrapped.__yba = true;
    win.WebSocket = Wrapped;
    state.installed.websocket = true;
    return true;
  }

  function install() {
    try { installFetch(); } catch {}
    try { installXhr(); } catch {}
    try { installEventSource(); } catch {}
    try { installWebSocket(); } catch {}
    return state.mode;
  }

  function begin() {
    state.armed = true;
    state.thinking = false;
    state.buffer = '';
    state.chunks = 0;
    state.chars = 0;
    state.done = false;
    state.lastAt = Date.now();
  }

  function disarm() {
    state.armed = false;
    state.thinking = false;
  }

  async function waitFirstChunk(ms = 8000, { signal } = {}) {
    const t0 = Date.now();
    for (;;) {
      if (signal?.aborted) return false;
      if (state.chunks > 0) return true;
      if (state.done) return state.chunks > 0;
      if (Date.now() - t0 >= ms) return state.chunks > 0;
      await new Promise((r) => {
        notify = r;
        setTimeout(r, 100);
      });
      notify = null;
    }
  }

  async function waitDone({ timeoutMs = 180000, idleMs = 1500, signal } = {}) {
    const t0 = Date.now();
    for (;;) {
      if (signal?.aborted) return false;
      if (state.done && state.chunks > 0) return true;
      if (state.chunks > 0 && !state.thinking && Date.now() - state.lastAt > idleMs) return true;
      if (Date.now() - t0 > timeoutMs) return state.chunks > 0;
      await new Promise((r) => {
        notify = r;
        setTimeout(r, 200);
      });
      notify = null;
    }
  }

  return { state, install, begin, disarm, waitFirstChunk, waitDone };
}
