// 非侵入式 Agent 卡片折叠渲染：
// - 一期折叠纯工具调用助手气泡（块外正文 <= 40 字）与己方 [[TOOL_RESULT]] 气泡
// - 禁用 customElements，使用 <div data-yba-card-host> + Closed Shadow DOM（保持 openShadows === 0）
// - 受 html:not(.yba-show-raw) 保护，覆盖直属 #text 与子元素；虚拟列表复用时按指纹立即清理
import { parseToolCalls, parseJsonToolCalls, stripToolBlocks } from '../core/protocol.js';

const STYLE_ID = 'yba-card-collapse-style';
const CSS = `
html:not(.yba-show-raw) [data-yba-card="true"] {
  font-size: 0 !important;
  line-height: 0 !important;
  color: transparent !important;
}
html:not(.yba-show-raw) [data-yba-card="true"] > *:not([data-yba-card-host]) {
  display: none !important;
}
[data-yba-card-host] {
  display: block;
  font-size: 12px;
  line-height: 1.5;
  color: #e6edf3;
  margin-top: 4px;
}
`;

function shortHash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function classifyBubble(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  if (t.startsWith('[[TOOL_RESULT]]')) {
    const items = [];
    const re = /\[\[TOOL_RESULT\]\]\s*([\s\S]*?)\s*\[\[\/TOOL_RESULT\]\]/g;
    let m;
    while ((m = re.exec(t))) {
      try {
        items.push(JSON.parse(m[1]));
      } catch {}
    }
    if (!items.length) return null;
    const first = items[0];
    const ok = items.every((x) => x.ok !== false);
    return {
      kind: 'result',
      title: `结果：${first.tool}${items.length > 1 ? ` (+${items.length - 1})` : ''}`,
      badge: ok ? '成功' : first.error?.code || '失败',
      ok,
      detail: JSON.stringify(items, null, 2),
      snapshotId: first.data?.snapshot_id || null,
      diff: first.data?.diff || null,
    };
  }

  let parsed = parseToolCalls(t);
  if (!parsed.calls.length) {
    // v5：```yuanbao {"tool":...}``` 也折叠成同一张调用卡。
    const json = parseJsonToolCalls(t);
    if (json.calls.length) parsed = json;
  }
  if (parsed.calls.length > 0) {
    const rest = stripToolBlocks(t);
    if (rest.length <= 40) {
      const first = parsed.calls[0];
      const summary = first.args?.path || first.args?.query || first.args?.command || first.args?.pattern || '';
      return {
        kind: 'call',
        title: `调用：${first.name}${parsed.calls.length > 1 ? ` (+${parsed.calls.length - 1})` : ''}`,
        badge: String(summary).slice(0, 36) || '已执行',
        ok: true,
        detail: JSON.stringify(parsed.calls.map((c) => ({ name: c.name, args: c.args })), null, 2),
        snapshotId: null,
        diff: null,
      };
    }
  }
  return null;
}

export function createCardRenderer({ doc = document, dom, onRollback } = {}) {
  let observer = null;
  let scanning = false;

  function ensureStyle() {
    if (!doc.head && !doc.documentElement) return;
    if (doc.getElementById(STYLE_ID)) return;
    const st = doc.createElement('style');
    st.id = STYLE_ID;
    st.textContent = CSS;
    (doc.head || doc.documentElement).appendChild(st);
  }

  function clearCard(el) {
    el.removeAttribute('data-yba-card');
    el.removeAttribute('data-yba-card-fp');
    for (const h of [...el.querySelectorAll('[data-yba-card-host]')]) h.remove();
  }

  function renderHost(el, info, fp) {
    clearCard(el);
    el.setAttribute('data-yba-card', 'true');
    el.setAttribute('data-yba-card-fp', fp);

    const host = doc.createElement('div');
    host.setAttribute('data-yba-card-host', '1');
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `
      <style>
        .box { font:12px/1.45 -apple-system,"Segoe UI",sans-serif; background:#1c222e; border:1px solid #303a4f;
               border-radius:8px; padding:6px 10px; color:#e6edf3; }
        .top { display:flex; align-items:center; gap:8px; cursor:pointer; }
        .tag { font-weight:600; color:#93c5fd; }
        .st { margin-left:auto; font-size:11px; padding:1px 6px; border-radius:4px; background:#166534; color:#dcfce7; }
        .st.err { background:#7f1d1d; color:#fee2e2; }
        button { padding:2px 8px; border:0; border-radius:4px; background:#334155; color:#fff; cursor:pointer; font-size:11px; }
        .drawer { display:none; margin-top:6px; padding:6px; background:#0d1117; border-radius:6px;
                  font-family:ui-monospace,Consolas,monospace; font-size:11px; white-space:pre-wrap; max-height:180px; overflow:auto; }
        .box.open .drawer { display:block; }
      </style>
      <div class="box">
        <div class="top">
          <span class="tag"></span>
          <span class="st"></span>
          <button data-undo style="display:none">撤销</button>
        </div>
        <div class="drawer"></div>
      </div>`;

    const box = root.querySelector('.box');
    root.querySelector('.tag').textContent = info.title;
    const stEl = root.querySelector('.st');
    stEl.textContent = info.badge;
    if (!info.ok) stEl.classList.add('err');
    root.querySelector('.drawer').textContent = info.diff ? `${info.diff}\n---\n${info.detail}` : info.detail;

    root.querySelector('.top').addEventListener('click', (e) => {
      if (e.target && e.target.matches('[data-undo]')) return;
      box.classList.toggle('open');
    });

    if (info.snapshotId) {
      const undo = root.querySelector('[data-undo]');
      undo.style.display = '';
      undo.addEventListener('click', (e) => {
        if (!e.isTrusted) return;
        if (onRollback) onRollback(info.snapshotId);
      });
    }

    el.appendChild(host);
  }

  function scan() {
    if (scanning || !dom) return;
    scanning = true;
    try {
      ensureStyle();
      const generating = dom.isGenerating();
      for (const el of dom.bubbleEls()) {
        const text = dom.textOf(el);
        const fp = shortHash(text);
        const prevFp = el.getAttribute('data-yba-card-fp');
        const info = classifyBubble(text);

        if (!info) {
          if (el.hasAttribute('data-yba-card')) clearCard(el);
          continue;
        }
        if (generating && info.kind === 'call') continue;
        if (prevFp === fp && el.querySelector('[data-yba-card-host]')) continue;
        renderHost(el, info, fp);
      }
    } finally {
      scanning = false;
    }
  }

  function start() {
    ensureStyle();
    if (observer || typeof MutationObserver !== 'function') return;
    const target = doc.body || doc.documentElement;
    if (!target) return;
    let timer = null;
    observer = new MutationObserver(() => {
      if (scanning) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(scan, 80);
    });
    observer.observe(target, { childList: true, subtree: true, characterData: true });
    scan();
  }

  function setShowRaw(raw) {
    if (doc.documentElement) {
      doc.documentElement.classList.toggle('yba-show-raw', Boolean(raw));
    }
  }

  return { start, scan, setShowRaw, classifyBubble };
}
