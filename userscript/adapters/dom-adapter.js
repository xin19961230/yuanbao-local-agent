// DOM 适配：所有选择器集中在这里；使用 domToText 离线序列化规避离屏 clone.innerText 与 CSS 隐藏干扰。
// 2026-12-03 / 2026-12-04 线上实测锁定：#search-bar .ql-editor 与 #yuanbao-send-btn 必须置首位且保留单引号。
const SELECTORS = {
  input: [
    '#search-bar .ql-editor',
    '.chat-input-editor .ql-editor',
    'div[contenteditable="true"].ql-editor',
    '[contenteditable="true"]',
  ],
  send: [
    '#yuanbao-send-btn',
    '[class*="SendButton_sendButton"]',
    '.icon-send',
    '[class*="chat-input"] [class*="send"]',
  ],
  bubble: [
    '.agent-chat__bubble__content',
    '[class*="bubble"][class*="content"]',
    '[class*="Bubble"] [class*="content"]',
    '[class*="markdown-body"]',
    '[class*="message"] [class*="content"]',
  ],
  thinkingContainer: [
    '[class*="think" i]',
    '[class*="reason" i]',
    '[class*="thought" i]',
    '[data-testid*="think" i]',
    'details[class*="think" i]',
  ],
  stop: ['.icon-stop', '[class*="stop"]', 'button[aria-label*="停止"]', 'button[aria-label*="Stop"]'],
  newChat: [
    '.yb-new-chat-entry__item',
    '[aria-label="New Chat"]',
    '[aria-label="New chat"]',
    '[aria-label="新建对话"]',
    '[class*="new-chat"]',
    '[class*="newChat"]',
    '[class*="NewChat"]',
    '[aria-label*="新建"]',
    '[data-testid*="new-chat"]',
  ],
};

const BLOCK_TAGS = new Set(['P', 'DIV', 'LI', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'SECTION', 'ARTICLE', 'PRE', 'HR']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 轻量块级 DOM → 文本序列化器：
 * - 先移除 thinkingContainer 与 [data-yba-card-host]
 * - 保留普通 #text 内的 \n（仅将 \r\n 归一为 \n）
 * - 在块级元素边界与 <br> 插入 \n，TD/TH 间用 \t 分隔
 * - 绝不依赖离屏 clone.innerText（避免 HEREDOC 换行粘连与活节点 CSS 隐藏返回空串）
 */
export function domToText(el, thinkingSelectors = SELECTORS.thinkingContainer) {
  if (!el) return '';
  const clone = el.cloneNode(true);
  if (typeof clone.querySelectorAll === 'function') {
    for (const host of [...clone.querySelectorAll('[data-yba-card-host]')]) host.remove();
    for (const sel of thinkingSelectors || []) {
      try {
        for (const node of [...clone.querySelectorAll(sel)]) node.remove();
      } catch {}
    }
  }

  const out = [];
  const pushNl = () => {
    const last = out[out.length - 1];
    if (last !== undefined && !last.endsWith('\n')) out.push('\n');
  };

  function walk(node, inPre) {
    if (!node) return;
    if (node.nodeType === 3) {
      const s = String(node.nodeValue || '').replace(/\r\n/g, '\n');
      if (s) out.push(s);
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = String(node.tagName || '').toUpperCase();
    if (tag === 'STYLE' || tag === 'SCRIPT') return;
    if (tag === 'BR') {
      out.push('\n');
      return;
    }
    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock) pushNl();

    const children = node.childNodes || [];
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      walk(child, inPre || tag === 'PRE');
      if (child.nodeType === 1 && (child.tagName === 'TD' || child.tagName === 'TH') && i < children.length - 1) {
        out.push('\t');
      }
    }

    if (isBlock) pushNl();
  }

  walk(clone, false);
  return out.join('').replace(/\n{3,}/g, '\n\n').trim();
}

export function createDomAdapter({ doc = document, overrides = {} } = {}) {
  const SEL = { ...SELECTORS };
  for (const [key, value] of Object.entries(overrides || {})) {
    if (Array.isArray(value) && value.length && SEL[key]) SEL[key] = value;
  }

  function pick(list) {
    for (const sel of list) {
      try {
        const el = doc.querySelector(sel);
        if (el) return { el, sel };
      } catch {}
    }
    return { el: null, sel: null };
  }

  function inputEl() {
    const { el } = pick(SEL.input);
    if (el) return el;
    const all = [...doc.querySelectorAll('[contenteditable="true"]')].filter((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 100 && r.height > 10;
    });
    return all.sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0] || null;
  }

  function readInput() {
    const el = inputEl();
    if (!el) return '';
    return (el.innerText || el.textContent || '').replace(/\n{2,}/g, '\n').trim();
  }

  function normalize(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  function setInput(text) {
    const el = inputEl();
    if (!el) throw new Error('找不到元宝输入框（选择器与语义兜底都失败）');
    el.focus();
    let ok = false;
    try {
      const sel = doc.getSelection();
      const range = doc.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      ok = doc.execCommand('insertText', false, text);
    } catch {
      ok = false;
    }
    const readBack = readInput();
    if (!ok || normalize(readBack) !== normalize(text)) {
      el.textContent = '';
      for (const line of String(text).split('\n')) {
        const p = doc.createElement('p');
        p.textContent = line;
        el.appendChild(p);
      }
      try {
        el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: text }));
      } catch {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
    return readInput();
  }

  function sendEl() {
    return pick(SEL.send).el;
  }

  function isSendDisabled() {
    const el = sendEl();
    if (!el) return true;
    const cls = String(el.className || '');
    if (/disabled|sendNot/i.test(cls)) return true;
    if (el.getAttribute('aria-disabled') === 'true') return true;
    if (el.disabled === true) return true;
    return false;
  }

  function clickSend() {
    const el = sendEl();
    if (!el) return false;
    const btn = el.closest('button') || el;
    btn.click();
    return true;
  }

  function pressEnter() {
    const el = inputEl();
    if (!el) return false;
    for (const type of ['keydown', 'keypress', 'keyup']) {
      el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    }
    return true;
  }

  function pointerClick() {
    const el = sendEl();
    if (!el) return false;
    const target = el.closest('button') || el;
    const view = doc.defaultView || window;
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
      try {
        target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, view, button: 0, pointerType: 'mouse' }));
      } catch {
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view, button: 0 }));
      }
    }
    return true;
  }

  function pressEnterViaBeforeInput() {
    const el = inputEl();
    if (!el) return false;
    try {
      el.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertLineBreak', bubbles: true, cancelable: true }));
    } catch {}
    return pressEnter();
  }

  function bubbleCount() {
    const { sel } = pick(SEL.bubble);
    if (!sel) return 0;
    return doc.querySelectorAll(sel).length;
  }

  function bubbleEls() {
    const { sel } = pick(SEL.bubble);
    return sel ? [...doc.querySelectorAll(sel)] : [];
  }

  function textOf(el) {
    const t = domToText(el, SEL.thinkingContainer);
    if (t) return t;
    const code = el.querySelector('pre code, pre');
    return code ? code.textContent || '' : '';
  }

  function lastBubbleText() {
    const all = bubbleEls();
    const el = all[all.length - 1];
    return el ? textOf(el) : '';
  }

  /** 自己发出的协议前言或结果气泡（必须严格锚定，严禁裸 includes('[[TOOL_RESULT]]')）。 */
  function isOwnMessage(text) {
    const t = String(text || '');
    if (!t) return false;
    if (/^\s*\[\[YBA:/.test(t)) return true;
    if (/本地开发与终端 Agent 协议|本地文件 Agent 协议/.test(t)) return true;
    if (/^\s*【本地 Agent 协议 v5|^\s*【协议提醒】/.test(t)) return true;
    if (/^\s*【工具结果】/.test(t)) return true;
    if (t.trimStart().startsWith('[[TOOL_RESULT]]')) return true;
    if (t.includes('[[TOOL_RESULT]]') && t.includes('协议提醒')) return true;
    return false;
  }

  function lastReplyText(excludeText = '') {
    const all = bubbleEls();
    for (let i = all.length - 1; i >= 0; i--) {
      const t = textOf(all[i]);
      if (t && !isOwnMessage(t) && !isEchoOfSent(t, excludeText)) return t;
    }
    return '';
  }

  function isEchoOfSent(bubbleText, excludeText) {
    if (!excludeText) return false;
    const a = normalize(bubbleText);
    const b = normalize(excludeText);
    if (a.length < 8) return false;
    return a === b || b.startsWith(a) || b.includes(a);
  }

  function ownIndex(bubbles = bubbleEls()) {
    for (let i = bubbles.length - 1; i >= 0; i--) {
      if (isOwnMessage(textOf(bubbles[i]))) return i;
    }
    return -1;
  }

  function replyTextSinceOwn(excludeText = '') {
    const bubbles = bubbleEls();
    const idx = ownIndex(bubbles);
    if (idx < 0) return '';
    const parts = [];
    for (const el of bubbles.slice(idx + 1)) {
      const t = textOf(el).trim();
      if (!t || isOwnMessage(t) || isEchoOfSent(t, excludeText)) continue;
      if (parts.length && parts[parts.length - 1] === t) continue;
      parts.push(t);
    }
    return parts.join('\n').trim();
  }

  function bubbleDiagnostics(n = 3) {
    const bubbles = bubbleEls();
    return bubbles.slice(-n).map((el) => {
      const t = textOf(el);
      return {
        cls: String(el.className || '').slice(0, 80),
        len: t.length,
        own: isOwnMessage(t),
        head: t.slice(0, 60),
        html: String(el.outerHTML || '').slice(0, 240),
      };
    });
  }

  /** 生成过程中输入框可能短暂不可用，等一会儿再填，避免直接失败。 */
  async function waitInput(ms = 10000) {
    const t0 = Date.now();
    for (;;) {
      if (inputEl()) return true;
      if (Date.now() - t0 >= ms) return false;
      await sleep(250);
    }
  }

  async function sendMessage(text) {
    const n0 = bubbleCount();
    const baseline = lastReplyText();
    const attempts = [];
    if (!(await waitInput())) {
      throw new Error('输入框暂不可用（模型可能仍在生成），请等回复结束后重试');
    }
    const filled = setInput(text);
    await sleep(120);

    let enabled = !isSendDisabled();
    for (let i = 0; i < 12 && !enabled; i++) {
      await sleep(120);
      enabled = !isSendDisabled();
    }

    const progressed = async () => bubbleCount() > n0 || readInput().length === 0;

    clickSend();
    attempts.push('click');
    await sleep(600);
    if (!(await progressed())) {
      pointerClick();
      attempts.push('pointer');
      await sleep(500);
    }
    if (!(await progressed())) {
      pressEnter();
      attempts.push('enter');
      await sleep(600);
    }
    if (!(await progressed())) {
      pressEnterViaBeforeInput();
      attempts.push('beforeinput');
      await sleep(600);
    }

    const t0 = Date.now();
    while (Date.now() - t0 < 4000 && bubbleCount() <= n0) await sleep(200);

    return {
      n0,
      baseline,
      sent: bubbleCount() > n0 || readInput().length === 0,
      cleared: readInput().length === 0,
      enabled,
      readBackOk: normalize(filled) === normalize(text),
      bubblesNow: bubbleCount(),
      attempts,
    };
  }

  function hasStopLabel(el) {
    const label = `${el.innerText || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`
      .replace(/\s+/g, ' ')
      .trim();
    return /停止|停止生成|stop/i.test(label);
  }

  function isGenerating() {
    try {
      const cands = [
        ...doc.querySelectorAll(
          'button, [role="button"], [class*="stop"], [class*="Stop"], [aria-label*="停止"], [title*="停止"]',
        ),
      ];
      const stopVisible = cands.some((el) => {
        if (!hasStopLabel(el)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      if (stopVisible) return true;

      // 有的版本不渲染停止按钮：用最后一条 AI 气泡里的流式标记兜底。
      const bubbles = bubbleEls();
      const last = bubbles[bubbles.length - 1];
      if (!last || isOwnMessage(textOf(last))) return false;
      const markers = [
        ...last.querySelectorAll('[class*="loading" i], [class*="typing" i], [class*="streaming" i], [class*="cursor" i]'),
      ];
      return markers.some((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
    } catch {
      return false;
    }
  }

  function pressStop() {
    try {
      const cands = [...doc.querySelectorAll('button, [role="button"], [class*="stop"], [class*="Stop"]')];
      const el = cands.find((x) => {
        if (!hasStopLabel(x)) return false;
        const r = x.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      if (!el) return false;
      el.click();
      return true;
    } catch {
      return false;
    }
  }

  function looksLikePlaceholder(text) {
    const s = String(text || '').trim();
    if (!s) return true;
    if (s.length > 40) return false;
    if (/^(正在|请稍候|加载中)/.test(s)) return true;
    if (/^(生成中|思考中|分析中|深度思考|处理中)[.…\s]*$/.test(s)) return true;
    return /^(thinking|searching|generating)[.…\s]*$/i.test(s);
  }

  async function waitFirstText({ baseline = '', timeoutMs = 8000, excludeText = '', signal } = {}) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (signal?.aborted) return false;
      await sleep(200);
      if (signal?.aborted) return false;
      const own = replyTextSinceOwn(excludeText);
      if (own && !looksLikePlaceholder(own)) return true;
      const last = lastReplyText(excludeText);
      if (last && last !== baseline && !looksLikePlaceholder(last)) return true;
    }
    return false;
  }

  async function waitForReply({ baseline = '', timeoutMs = 180000, settleMs = 1500, firstMs = 90000, excludeText = '', signal } = {}) {
    const t0 = Date.now();
    let last = '';
    let lastChange = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (signal?.aborted) throw Object.assign(new Error('已停止'), { code: 'ABORTED' });
      await sleep(250);
      if (signal?.aborted) throw Object.assign(new Error('已停止'), { code: 'ABORTED' });
      let text = replyTextSinceOwn(excludeText);
      if (!text) {
        const cand = lastReplyText(excludeText);
        if (cand && cand !== baseline) text = cand;
      }
      if (!text) {
        if (!last && Date.now() - t0 > firstMs) return '';
        continue;
      }
      if (looksLikePlaceholder(text) && (isGenerating() || Date.now() - t0 < 10000)) continue;

      if (text !== last) {
        last = text;
        lastChange = Date.now();
        continue;
      }
      // 短文本（5~40 字）很可能是"刚开始输出"或思考态残留，不能按 1.5s 就收工；
      // 否则会把回复截成半句，触发多余的催办甚至把 run 结束掉。
      const short = text.length < 40 && !text.includes('```');
      const need = short ? Math.max(settleMs, 6000) : text.length > 1500 ? Math.max(settleMs, 2000) : settleMs;
      if (Date.now() - lastChange >= need && !isGenerating()) return text;
    }
    return last;
  }

  function hasProtocolHistory() {
    return bubbleEls().some((el) => isOwnMessage(textOf(el)));
  }

  function hasFullProtocol() {
    return bubbleEls().some((el) => {
      const t = textOf(el);
      return /^\s*\[\[YBA:/.test(t) || /可用工具[（:：]/.test(t);
    });
  }

  // 只认"完整协议"气泡（含工具清单正文），且只在最近 24 条内找。
  // 不能匹配"本地 Agent 协议 v5"字样：catalog 提醒也带这个串，会把检测永久锁成已注入。
  function hasRelayProtocol() {
    return bubbleEls()
      .slice(-24)
      .some((el) => {
        const t = textOf(el);
        return isOwnMessage(t) && /【本地 Agent 协议 v5】/.test(t) && /可用工具/.test(t);
      });
  }

  function probe() {
    const report = {};
    for (const [key, list] of Object.entries(SEL)) {
      let hit = null;
      for (const sel of list) {
        try {
          const n = doc.querySelectorAll(sel).length;
          if (n > 0) {
            hit = { primary: sel, hits: n, sample: doc.querySelector(sel).tagName };
            break;
          }
        } catch {}
      }
      report[key] = hit || { primary: list[0], hits: 0 };
    }
    report.sendDisabled = isSendDisabled();
    return report;
  }

  return {
    inputEl,
    readInput,
    setInput,
    sendMessage,
    waitForReply,
    waitFirstText,
    bubbleCount,
    bubbleEls,
    textOf,
    lastBubbleText,
    lastReplyText,
    replyTextSinceOwn,
    bubbleDiagnostics,
    isGenerating,
    pressStop,
    looksLikePlaceholder,
    isOwnMessage,
    hasProtocolHistory,
    hasFullProtocol,
    hasRelayProtocol,
    probe,
    isSendDisabled,
    SELECTORS: SEL,
  };
}
