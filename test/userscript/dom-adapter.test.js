import assert from 'node:assert/strict';
import test from 'node:test';
import { createDomAdapter, domToText } from '../../userscript/adapters/dom-adapter.js';

function makeFakeNode({ nodeType = 1, tagName = 'DIV', className = '', attrs = {}, nodeValue = '', childNodes = [] }) {
  const node = {
    nodeType,
    tagName,
    className,
    nodeValue,
    childNodes,
    getAttribute: (k) => attrs[k] ?? null,
    matches: (sel) => {
      if (sel === '[data-yba-card-host]') return 'data-yba-card-host' in attrs;
      if (sel.includes('think')) return /think/i.test(className) || /think/i.test(attrs['data-testid'] || '');
      return false;
    },
    querySelectorAll: (sel) => {
      const hits = [];
      const walk = (n) => {
        for (const c of n.childNodes || []) {
          if (c.nodeType === 1) {
            if (c.matches(sel)) hits.push(c);
            walk(c);
          }
        }
      };
      walk(node);
      return hits;
    },
    remove: () => {
      node.__removed = true;
    },
    cloneNode: () => {
      const cloneChildren = (node.childNodes || []).map((c) => c.cloneNode(true));
      const cloned = makeFakeNode({ nodeType, tagName, className, attrs, nodeValue, childNodes: cloneChildren });
      // 覆盖 remove 使父节点过滤掉已删除子节点
      for (const ch of cloneChildren) {
        ch.remove = () => {
          const i = cloned.childNodes.indexOf(ch);
          if (i >= 0) cloned.childNodes.splice(i, 1);
        };
      }
      return cloned;
    },
  };
  return node;
}

const txt = (v) => makeFakeNode({ nodeType: 3, nodeValue: v });
const el = (tagName, opts = {}, childNodes = []) => makeFakeNode({ nodeType: 1, tagName, ...opts, childNodes });

test('domToText：保留块级换行与普通 #text 内换行，并移除思考容器与卡片宿主', () => {
  const bubble = el('DIV', { className: 'agent-chat__bubble__content' }, [
    el('DIV', { className: 'thinking-box' }, [txt('思考里推演 [[TOOL]] {"name":"delete_file"} [[/TOOL]]')]),
    el('P', {}, [txt('[[TOOL]] {"name":"edit_file","args":{"path":"a.js"}}')]),
    el('P', {}, [txt('[[OLD]]')]),
    el('P', {}, [txt('const x = 1;\nconst y = 2;')]),
    el('P', {}, [txt('[[NEW]]')]),
    el('P', {}, [txt('const x = 10;')]),
    el('P', {}, [txt('[[/TOOL]]')]),
    el('DIV', { attrs: { 'data-yba-card-host': '1' } }, [txt('卡片摘要')]),
  ]);

  const out = domToText(bubble);
  assert.ok(!out.includes('delete_file'), '思考区必须被彻底剔除');
  assert.ok(!out.includes('卡片摘要'), '卡片宿主必须被剔除');
  assert.match(out, /\[\[TOOL\]\] \{"name":"edit_file".*\}\n\[\[OLD\]\]\nconst x = 1;\nconst y = 2;\n\[\[NEW\]\]\nconst x = 10;\n\[\[\/TOOL\]\]/);
});

test('dom-adapter：生成态占位文案不会被当成完整回复', () => {
  const dom = createDomAdapter({ doc: { querySelector: () => null, querySelectorAll: () => [] } });
  for (const s of ['正在思考…', '生成中', '思考中…', '深度思考', 'thinking...']) {
    assert.equal(dom.looksLikePlaceholder(s), true, s);
  }
  for (const s of ['好的，我来帮你整理学习表。', '```yuanbao\n{"tool":"list_files"}```']) {
    assert.equal(dom.looksLikePlaceholder(s), false, s);
  }
});

test('dom-adapter：isOwnMessage 严格锚定且 hasFullProtocol 对齐 v3 前言', () => {
  const dom = createDomAdapter({ doc: { querySelector: () => null, querySelectorAll: () => [] } });
  assert.equal(dom.isOwnMessage('【本地开发与终端 Agent 协议 v3】\n...'), true);
  assert.equal(dom.isOwnMessage('【本地文件 Agent 协议 v1】\n...'), true);
  assert.equal(dom.isOwnMessage('[[TOOL_RESULT]] {"tool":"read_file","ok":true} [[/TOOL_RESULT]]'), true);
  // 严禁把模型正文中复述 [[TOOL_RESULT]] 当成己方消息
  assert.equal(dom.isOwnMessage('已收到 [[TOOL_RESULT]] 返回的数据，下面是总结。'), false);
  // v4：所有 Runtime 下行消息带 YBA 信封，必须识别为自家消息
  assert.equal(dom.isOwnMessage('[[YBA:r_1:0:prompt]]\n【元宝本地 Agent · Runtime v4】'), true);
  assert.equal(dom.isOwnMessage('[[YBA:r_1:2:result]]\n[[TOOL_RESULT:abc123]] {...} [[/TOOL_RESULT:abc123]]'), true);
  // v5：完整协议与每轮 catalg 清单都属自家消息
  assert.equal(dom.isOwnMessage('【本地 Agent 协议 v5】\n你已连接到我本机（Windows）...\n可用工具：'), true);
  assert.equal(dom.isOwnMessage('【本地 Agent 协议 v5 · 工具清单】\n当前工作区：E:\\ws'), true);
  assert.equal(dom.isOwnMessage('模型正常答复，没有信封'), false);
});
