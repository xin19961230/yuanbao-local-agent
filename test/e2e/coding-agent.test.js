// Coding Agent 全链路 E2E：
// 1) grep_search -> read_file -> HEREDOC edit_file -> run_shell(node --test) 4 轮闭环 + SSE 思考链过滤 + 双气泡折叠 + openShadows=0
// 2) 虚拟列表节点复用：工具气泡折叠后复用于普通答复时自动卸载卡片
// 3) guarded 模式：侧边面板审批确认写入与回滚
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { makeCfg, startTestServer } from '../helpers/server.js';
import { startMockPage } from './harness.js';

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const DIST = path.join(ROOT, 'userscript', 'dist', 'yuanbao-local-agent.user.js');

async function setupBrowser(browser, { port, token }) {
  const context = await browser.newContext();
  await context.exposeBinding('__ybaXhr', async (_src, opts) => {
    const res = await fetch(opts.url, { method: opts.method, headers: opts.headers, body: opts.data });
    return { status: res.status, text: await res.text() };
  });
  await context.addInitScript(
    ({ p, t }) => {
      window.unsafeWindow = window;
      window.GM_info = { script: { version: 'e2e' } };
      const store = { yba_port: p, yba_token: t, yba_debug: true, yba_engine: 'legacy' };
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
  return context;
}

test('E2E：4 轮 Coding 闭环（grep -> read -> HEREDOC edit -> run_shell）+ 思考隔离 + 双气泡折叠', { timeout: 180000 }, async () => {
  const { cfg, root } = makeCfg({ risk: { mode: 'full' } });
  const s = await startTestServer({ root, cfg });
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'math.js'), 'export function add(a, b) {\n  return a - b; // BUG\n}\n', 'utf8');
  fs.writeFileSync(
    path.join(root, 'src', 'math.test.js'),
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from './math.js';\ntest('add', () => assert.equal(add(2, 3), 5));\n",
    'utf8',
  );

  const execLog = [];
  const origExec = s.runtime.executor.exec.bind(s.runtime.executor);
  s.runtime.executor.exec = async (req) => {
    execLog.push(req.name);
    return origExec(req);
  };

  let turn = 0;
  const mock = await startMockPage({
    calls: [],
    listRoot: root,
    decide(text) {
      turn++;
      if (text.includes('用户请求：')) {
        return {
          // 思考流里包含恶意删除块，必须被隔离
          think: '先思考：我是不是应该 [[TOOL]] {"name":"delete_file","args":{"path":"src/math.js"}} [[/TOOL]]？不，先检索。',
          reply: '[[TOOL]] {"name":"grep_search","args":{"query":"BUG","path":"src"}} [[/TOOL]]',
        };
      }
      if (text.includes('"tool":"grep_search"')) {
        return '[[TOOL]] {"name":"read_file","args":{"path":"src/math.js","start_line":1,"end_line":20}} [[/TOOL]]';
      }
      if (text.includes('"tool":"read_file"')) {
        return [
          '[[TOOL]] {"name":"edit_file","args":{"path":"src/math.js"}}',
          '[[OLD]]',
          '  return a - b; // BUG',
          '[[NEW]]',
          '  return a + b;',
          '[[/TOOL]]',
        ].join('\n');
      }
      if (text.includes('"tool":"edit_file"')) {
        return '[[TOOL]] {"name":"run_shell","args":{"command":"node --test src/math.test.js"}} [[/TOOL]]';
      }
      if (text.includes('"tool":"run_shell"')) {
        return '已完成修复，单测全部通过。';
      }
      return `unexpected-${turn}`;
    },
  });

  const browser = await chromium.launch();
  const pageErrors = [];
  try {
    const context = await setupBrowser(browser, { port: s.port, token: s.cfg.token });
    const page = await context.newPage();
    page.on('pageerror', (e) => pageErrors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') pageErrors.push(m.text());
    });

    await page.goto(mock.url);
    await page.waitForFunction(() => window.__yba && window.__yba.ready === true, null, { timeout: 20000 });
    await page.evaluate((t) => window.__yba.saveToken(t), s.cfg.token);
    await page.evaluate(() => window.__quill.setText('定位并修复 src 里的 BUG 并跑通测试'));
    await page.evaluate(() => {
      window.__yba.start();
    });

    await page.waitForFunction(
      () => {
        const all = document.querySelectorAll('.agent-chat__bubble__content');
        const last = all[all.length - 1];
        return last && last.dataset.done === '1' && /单测全部通过/.test(last.textContent);
      },
      null,
      { timeout: 90000 },
    );
    await page.waitForFunction(() => window.__yba.state().running === false, null, { timeout: 30000 });
    await page.waitForTimeout(250);

    assert.deepEqual(execLog, ['grep_search', 'read_file', 'edit_file', 'run_shell']);
    assert.match(fs.readFileSync(path.join(root, 'src', 'math.js'), 'utf8'), /return a \+ b;/);

    const domCheck = await page.evaluate(() => {
      let openShadows = 0;
      for (const el of document.querySelectorAll('*')) {
        if (el.shadowRoot) openShadows++;
      }
      return {
        openShadows,
        foldedCount: document.querySelectorAll('[data-yba-card="true"]').length,
        hostCount: document.querySelectorAll('[data-yba-card-host]').length,
      };
    });
    assert.equal(domCheck.openShadows, 0, '必须保持零开放 shadowRoot');
    assert.ok(domCheck.foldedCount >= 4, `纯工具气泡应自动折叠，实际 ${domCheck.foldedCount}`);
    assert.equal(domCheck.hostCount, domCheck.foldedCount);
    assert.deepEqual(pageErrors, [], `不应有页面报错：${pageErrors.join('; ')}`);
  } finally {
    await browser.close();
    await mock.close();
    await s.close();
  }
});

test('E2E：虚拟列表气泡复用后从折叠工具卡自动清理为普通最终答复', { timeout: 120000 }, async () => {
  const { cfg, root } = makeCfg({ risk: { mode: 'full' } });
  const s = await startTestServer({ root, cfg });
  fs.writeFileSync(path.join(root, 'hello.txt'), 'world');

  const mock = await startMockPage({
    calls: [],
    listRoot: root,
    decide(text) {
      if (text.includes('用户请求：')) {
        return `[[TOOL]] ${JSON.stringify({ name: 'list_files', args: { path: '.' } })} [[/TOOL]]`;
      }
      return '虚拟列表复用的普通最终答复：一切正常。';
    },
  });

  const browser = await chromium.launch();
  try {
    const context = await setupBrowser(browser, { port: s.port, token: s.cfg.token });
    const page = await context.newPage();
    await page.goto(mock.virtualUrl);
    await page.waitForFunction(() => window.__yba && window.__yba.ready === true, null, { timeout: 20000 });
    await page.evaluate((t) => window.__yba.saveToken(t), s.cfg.token);
    await page.evaluate(() => window.__quill.setText('列出文件'));
    await page.evaluate(() => {
      window.__yba.start();
    });

    await page.waitForFunction(
      () => {
        const el = document.querySelector('.agent-chat__bubble__content');
        return el && el.dataset.done === '1' && /普通最终答复/.test(el.textContent);
      },
      null,
      { timeout: 60000 },
    );
    await page.waitForFunction(() => window.__yba.state().running === false, null, { timeout: 30000 });
    await page.waitForTimeout(250);

    const cardState = await page.evaluate(() => {
      const el = document.querySelector('.agent-chat__bubble__content');
      return {
        hasAttr: el.hasAttribute('data-yba-card'),
        hasHost: Boolean(el.querySelector('[data-yba-card-host]')),
      };
    });
    assert.equal(cardState.hasAttr, false, '复用为普通回复后必须清除 data-yba-card');
    assert.equal(cardState.hasHost, false, '复用为普通回复后必须卸载卡片宿主');
  } finally {
    await browser.close();
    await mock.close();
    await s.close();
  }
});

test('E2E：guarded 模式下侧边面板审批确认写入并支持回滚', { timeout: 120000 }, async () => {
  const { cfg, root } = makeCfg({ risk: { mode: 'guarded' } });
  const s = await startTestServer({ root, cfg });
  const target = path.join(root, 'approved.txt');
  fs.writeFileSync(target, 'old-text', 'utf8');

  // 预模拟面板确认提交（验证完整 CAS 审批 + 执行链路 + 一键回滚）
  const mock = await startMockPage({
    calls: [],
    listRoot: root,
    decide(text) {
      if (text.includes('用户请求：')) {
        return `[[TOOL]] ${JSON.stringify({ name: 'write_file', args: { path: 'approved.txt', content: 'new-text', mode: 'overwrite' } })} [[/TOOL]]`;
      }
      if (text.includes('[[TOOL_RESULT]]')) return '写入已批准并完成。';
      return '收到';
    },
  });

  const browser = await chromium.launch();
  try {
    const context = await setupBrowser(browser, { port: s.port, token: s.cfg.token });
    const page = await context.newPage();
    await page.goto(mock.url);
    await page.waitForFunction(() => window.__yba && window.__yba.ready === true, null, { timeout: 20000 });
    await page.evaluate((t) => window.__yba.saveToken(t), s.cfg.token);
    await page.evaluate(() => window.__quill.setText('覆写 approved.txt'));
    await page.evaluate(() => {
      window.__yba.start();
    });

    // 等到 pending 审批入队且文件尚未改变
    const startWait = Date.now();
    while (s.runtime.approval.pending().length === 0 && Date.now() - startWait < 30000) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const pendingList = s.runtime.approval.pending();
    assert.equal(pendingList.length, 1);
    assert.equal(fs.readFileSync(target, 'utf8'), 'old-text', '未审批前不得写入');

    // 通过 HTTP 决策接口批准（等价面板提交）
    const dec = await s.request('POST', `/approvals/${pendingList[0].confirm_id}/decision`, {
      body: { decision: 'allow_once', workspaceEpoch: s.runtime.workspace.workspaceEpoch },
    });
    assert.equal(dec.status, 200);

    await page.waitForFunction(
      () => {
        const all = document.querySelectorAll('.agent-chat__bubble__content');
        const last = all[all.length - 1];
        return last && last.dataset.done === '1' && /写入已批准/.test(last.textContent);
      },
      null,
      { timeout: 60000 },
    );
    assert.equal(fs.readFileSync(target, 'utf8'), 'new-text');

    // 一键回滚
    const snaps = s.runtime.snapshots.list();
    assert.ok(snaps.length >= 1);
    const rb = await s.request('POST', '/rollback', { body: { snapshot_id: snaps[0].snapshot_id } });
    assert.equal(rb.status, 200);
    assert.equal(fs.readFileSync(target, 'utf8'), 'old-text');
  } finally {
    await browser.close();
    await mock.close();
    await s.close();
  }
});
