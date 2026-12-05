import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-driver-home-'));
process.env.YBA_HOME = HOME;

const { createRuntime } = await import('../../bridge/runtime.js');
const { mergeConfig, defaults } = await import('../../bridge/config.js');

const TOKEN = 'test-token-driver-0123456789';

function makeCfg(root) {
  return mergeConfig(defaults(), {
    port: 0,
    token: TOKEN,
    allowedRoots: [root],
    defaultWorkspace: root,
    workspaces: [{ name: 'ws', path: root }],
    risk: { mode: 'full' },
    agent: { maxSteps: 10, maxRunMs: 60000 },
  });
}

async function start(runtime) {
  await new Promise((r) => runtime.server.listen(0, '127.0.0.1', r));
  const port = runtime.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    req(method, p, body) {
      return new Promise((resolve, reject) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const req = http.request(
          `${base}${p}`,
          {
            method,
            headers: {
              Authorization: `Bearer ${TOKEN}`,
              'X-YBA': '1',
              'X-YBA-Session': 's_test0001',
              ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
            },
          },
          (res) => {
            let s = '';
            res.on('data', (c) => (s += c));
            res.on('end', () => {
              let parsed = null;
              try {
                parsed = s ? JSON.parse(s) : null;
              } catch {
                parsed = s;
              }
              resolve({ status: res.statusCode, body: parsed });
            });
          },
        );
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
      });
    },
  };
}

test('driver：attach → send 命令 → ack 全链路；控制事件可消费', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-driver-ws-'));
  const runtime = createRuntime({ cfg: makeCfg(root) });
  const s = await start(runtime);
  try {
    const a = await s.req('POST', '/driver/attach', {
      driverId: 'd_abcd1234',
      sessionId: 's_test0001',
      agentSessionId: 'as_test0001',
      page: { conversationKey: '/chat/1', url: 'https://yuanbao.tencent.com/chat/1' },
      capabilities: { selectors: { input: 1, send: 1, bubble: 0, newChat: 1 }, send: true },
    });
    assert.equal(a.status, 200);
    assert.equal(a.body.ok, true);
    assert.equal(a.body.driverId, 'd_abcd1234');
    assert.equal(a.body.status, 'active', '新会话 bubble=0 不应导致 degraded');

    const pending = runtime.hub.send('d_abcd1234', {
      text: 'hello',
      runId: 'r_test0001',
      step: 0,
      chatEpoch: 1,
      stepNonce: 'sn_test',
      timeoutMs: 5000,
    });
    const n = await s.req('GET', '/driver/next?driverId=d_abcd1234&lane=command&wait=2');
    assert.equal(n.status, 200);
    assert.equal(n.body.command.type, 'send');
    assert.equal(n.body.command.text, 'hello');

    const p = await s.req('POST', '/driver/progress', {
      driverId: 'd_abcd1234',
      commandId: n.body.command.id,
      phase: 'started',
      stepNonce: 'sn_test',
    });
    assert.equal(p.status, 200);

    const ack = await s.req('POST', '/driver/ack', {
      driverId: 'd_abcd1234',
      commandId: n.body.command.id,
      stepNonce: 'sn_test',
      chatEpoch: 1,
      conversationKey: '/chat/1',
      status: 'ok',
      reply: 'world',
      meta: { chars: 5 },
    });
    assert.equal(ack.status, 200);
    assert.equal(ack.body.ok, true);

    const sent = await pending;
    assert.equal(sent.status, 'ok');
    assert.equal(sent.reply, 'world');

    runtime.hub.pushControl('d_abcd1234', { event: 'stop', runId: 'r_test0001', reason: 'user_stop' });
    const c = await s.req('GET', '/driver/next?driverId=d_abcd1234&lane=control&wait=2');
    assert.equal(c.status, 200);
    assert.equal(c.body.event.event, 'stop');
    const consumed = await s.req('POST', '/driver/progress', {
      driverId: 'd_abcd1234',
      lane: 'control',
      controlId: c.body.event.controlId,
    });
    assert.equal(consumed.status, 200);
    const c2 = await s.req('GET', '/driver/next?driverId=d_abcd1234&lane=control&wait=1');
    assert.equal(c2.body.event, null);
  } finally {
    await new Promise((r) => runtime.server.close(r));
    runtime.orchestrator.close();
    runtime.hub.close();
    runtime.shell.cleanupAll();
  }
});

test('driver：刷新 attach 带 journal=sending → 在途 send 以 DRIVER_LOST_DURING_SEND 结束', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-driver-recover-'));
  const runtime = createRuntime({ cfg: makeCfg(root) });
  const s = await start(runtime);
  try {
    const attachBody = {
      driverId: 'd_recover01',
      sessionId: 's_test0001',
      agentSessionId: 'as_recover01',
      page: { conversationKey: '/chat/1' },
      capabilities: { selectors: { input: 1, send: 1, bubble: 0, newChat: 1 } },
    };
    assert.equal((await s.req('POST', '/driver/attach', attachBody)).status, 200);
    const pending = runtime.hub.send('d_recover01', {
      text: 'hello',
      runId: 'r_recover',
      step: 0,
      chatEpoch: 1,
      stepNonce: 'sn_recover',
      timeoutMs: 5000,
    });
    const rejected = assert.rejects(() => pending, (e) => e.code === 'DRIVER_LOST_DURING_SEND');
    const n = await s.req('GET', '/driver/next?driverId=d_recover01&lane=command&wait=2');
    assert.equal(n.body.command.type, 'send');
    const re = await s.req('POST', '/driver/attach', {
      ...attachBody,
      journal: { driverId: 'd_recover01', commandId: n.body.command.id, phase: 'sending', stepNonce: 'sn_recover' },
    });
    assert.equal(re.status, 200);
    await rejected;
  } finally {
    await new Promise((r) => runtime.server.close(r));
    runtime.orchestrator.close();
    runtime.hub.close();
    runtime.shell.cleanupAll();
  }
});

test('driver：conversationKey 首条消息后补 chatId 不算切换对话', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-driver-key-'));
  const runtime = createRuntime({ cfg: makeCfg(root) });
  const s = await start(runtime);
  try {
    const body = {
      driverId: 'd_keytest1',
      sessionId: 's_test0001',
      agentSessionId: 'as_keytest1',
      page: { conversationKey: '/chat/agentA' },
      capabilities: { selectors: { input: 1, send: 1, bubble: 0, newChat: 1 } },
    };
    assert.equal((await s.req('POST', '/driver/attach', body)).status, 200);
    const pending = runtime.hub.send('d_keytest1', {
      text: 'hello',
      runId: 'r_keytest',
      step: 0,
      chatEpoch: 1,
      stepNonce: 'sn_keytest',
      timeoutMs: 5000,
    });
    const n = await s.req('GET', '/driver/next?driverId=d_keytest1&lane=command&wait=2');
    const ack = await s.req('POST', '/driver/ack', {
      driverId: 'd_keytest1',
      commandId: n.body.command.id,
      stepNonce: 'sn_keytest',
      chatEpoch: 1,
      conversationKey: '/chat/agentA/chat123',
      status: 'ok',
      reply: 'world',
      meta: { chars: 5 },
    });
    assert.equal(ack.status, 200, JSON.stringify(ack.body));
    const sent = await pending;
    assert.equal(sent.status, 'ok');
    assert.equal(sent.conversationKey, '/chat/agentA/chat123');
    assert.equal(runtime.hub.state('d_keytest1').conversationKey, '/chat/agentA/chat123');
  } finally {
    await new Promise((r) => runtime.server.close(r));
    runtime.orchestrator.close();
    runtime.hub.close();
    runtime.shell.cleanupAll();
  }
});

test('dashboard：静态页无鉴权 + CSP；API 需要 token', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-dash-'));
  const runtime = createRuntime({ cfg: makeCfg(root) });
  const s = await start(runtime);
  const raw = (p) =>
    new Promise((resolve, reject) => {
      http
        .get(`${s.base}${p}`, (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        })
        .on('error', reject);
    });
  try {
    const home = await raw('/');
    assert.equal(home.status, 200);
    assert.match(home.headers['content-security-policy'] || '', /frame-ancestors 'none'/);
    assert.match(home.body, /Runtime/);
    const js = await raw('/ui/app.js');
    assert.equal(js.status, 200);
    const noAuth = await raw('/api/overview');
    assert.equal(noAuth.status, 401);
    const ok = await s.req('GET', '/api/overview');
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
    assert.equal(Array.isArray(ok.body.runs), true);
  } finally {
    await new Promise((r) => runtime.server.close(r));
    runtime.orchestrator.close();
    runtime.hub.close();
    runtime.shell.cleanupAll();
  }
});

test('agent：无 driver 启动返回 NO_DRIVER；有 mock channel 可跑完并受 run 绑定保护', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-agent-http-'));
  const prompts = [];
  const channel = {
    async send({ text, step }) {
      prompts.push({ text, step });
      if (step === 0) {
        return {
          status: 'ok',
          reply: `[[TOOL]] ${JSON.stringify({
            name: 'update_plan',
            args: { steps: [{ title: '写文件', status: 'in_progress' }] },
          })} [[/TOOL]]`,
          meta: { chars: 10 },
        };
      }
      if (text.includes('"tool":"update_plan"')) {
        return {
          status: 'ok',
          reply: `[[TOOL]] ${JSON.stringify({ name: 'write_file', args: { path: 'a.txt', content: 'A', mode: 'create' } })} [[/TOOL]]`,
          meta: { chars: 10 },
        };
      }
      return { status: 'ok', reply: '完成', meta: { chars: 2 } };
    },
    async newChat() {
      return { status: 'ok', meta: { chatEpoch: 2, conversationKey: 'mock-2' } };
    },
  };
  const runtime = createRuntime({ cfg: makeCfg(root), pageChannel: channel });
  const s = await start(runtime);
  try {
    const st = await s.req('POST', '/agent/start', { goal: '写 a.txt', mode: 'bypass' });
    assert.equal(st.status, 201);
    const runId = st.body.runId;
    for (let i = 0; i < 100; i++) {
      const state = await s.req('GET', `/agent/state?runId=${runId}`);
      if (state.body.run.status === 'done' || state.body.run.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const state = await s.req('GET', `/agent/state?runId=${runId}`);
    assert.equal(state.body.run.status, 'done', JSON.stringify(state.body.run.lastError));
    assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'A');

    // 带 run_id 的 HTTP /exec 只读诊断：写工具必须被拒。
    const denied = await s.req('POST', '/exec', {
      run_id: runId,
      runMode: 'bypass',
      name: 'write_file',
      args: { path: 'b.txt', content: 'B', mode: 'create' },
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.code, 'RUN_BINDING_MISMATCH');

    const read = await s.req('POST', '/exec', {
      run_id: runId,
      name: 'read_file',
      args: { path: 'a.txt' },
    });
    assert.equal(read.status, 200);
    assert.equal(read.body.status, 'ok');
  } finally {
    await new Promise((r) => runtime.server.close(r));
    runtime.orchestrator.close();
    runtime.hub.close();
    runtime.shell.cleanupAll();
  }
});
