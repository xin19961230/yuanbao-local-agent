import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makeCfg, startTestServer } from '../helpers/server.js';

test('HTTP：无 token → 401；错误 Host / 非法 Origin / 缺 X-YBA → 403', async () => {
  const s = await startTestServer();
  try {
    const noTok = await s.request('POST', '/exec', { token: null, body: { id: 'x', name: 'read_file', args: { path: path.join(s.root, 'a.txt') } } });
    assert.equal(noTok.status, 401);
    assert.equal(noTok.body.error.code, 'UNAUTHORIZED');

    assert.equal((await s.request('GET', '/health', { host: 'evil.example.com' })).status, 403);
    assert.equal((await s.request('GET', '/health', { headers: { Origin: 'https://evil.example.com' } })).status, 403);
    assert.equal((await s.request('GET', '/health', { headers: { Origin: 'null' } })).status, 403);
    assert.equal((await s.request('GET', '/health', { headers: { Origin: `chrome-extension://${'a'.repeat(32)}` } })).status, 200);
    assert.equal((await s.request('GET', '/health', { headers: { 'X-YBA': '' } })).status, 403);
  } finally {
    await s.close();
  }
});

test('HTTP：health / tools 返回 20 个工具与兼容字段', async () => {
  const s = await startTestServer();
  try {
    const h = await s.request('GET', '/health');
    assert.equal(h.status, 200);
    assert.equal(h.body.ok, true);
    assert.equal(h.body.requiresToken, true);
    assert.equal(h.body.tools, 20);
    assert.equal(h.body.toolsCount, 20);
    assert.equal(h.body.toolsVersion, 4);
    assert.equal(h.body.features.runtime, true);

    const t = await s.request('GET', '/tools');
    assert.equal(t.body.tools.length, 20);
    assert.equal(t.body.toolsVersion, 4);
    assert.deepEqual(
      t.body.tools.map((x) => x.name).sort(),
      [
        'apply_patch',
        'ask_user',
        'delete_file',
        'edit_file',
        'git',
        'glob_files',
        'grep_search',
        'list_files',
        'memory',
        'move_file',
        'read_doc',
        'read_file',
        'read_result',
        'run_script',
        'run_shell',
        'shell_job',
        'skill',
        'update_plan',
        'web_fetch',
        'write_file',
      ],
    );
    const meta = t.body.tools.find((x) => x.name === 'update_plan');
    assert.equal(meta.orchestrationOnly, true);
    assert.equal(meta.capabilities.meta, true);
    assert.equal(meta.digestHint.length <= 24, true);
  } finally {
    await s.close();
  }
});

test('HTTP：未知工具 → UNKNOWN_TOOL；guarded 越界路径 → PATH_OUTSIDE_ROOTS', async () => {
  const s = await startTestServer();
  try {
    const u = await s.request('POST', '/exec', { body: { id: '1', name: 'nope', args: {} } });
    assert.equal(u.body.status, 'denied');
    assert.equal(u.body.error.code, 'UNKNOWN_TOOL');

    const outside = path.join(process.env.SystemDrive || 'C:', 'yba-should-not-exist.txt');
    const r = await s.request('POST', '/exec', { body: { id: '2', name: 'write_file', args: { path: outside, content: 'x' } } });
    assert.equal(r.body.status, 'denied');
    assert.equal(r.body.error.code, 'PATH_OUTSIDE_ROOTS');
    assert.equal(fs.existsSync(outside), false);
  } finally {
    await s.close();
  }
});

test('HTTP：singleflight 幂等（同 id 复用，异参报 400）；限流生效', async () => {
  const s = await startTestServer({ overrides: { limits: { rateLimitPerMinute: 20 } } });
  try {
    let calls = 0;
    const orig = s.runtime.executor.exec.bind(s.runtime.executor);
    s.runtime.executor.exec = async (req) => {
      calls++;
      return orig(req);
    };
    fs.writeFileSync(path.join(s.root, 'a.txt'), 'hello');
    const body = { id: 'same-1', name: 'read_file', args: { path: 'a.txt' } };
    const r1 = await s.request('POST', '/exec', { body });
    const r2 = await s.request('POST', '/exec', { body });
    assert.equal(r1.body.status, 'ok');
    assert.deepEqual(r1.body, r2.body);
    assert.equal(calls, 1);

    const conflict = await s.request('POST', '/exec', { body: { id: 'same-1', name: 'read_file', args: { path: 'other.txt' } } });
    assert.equal(conflict.status, 400);
  } finally {
    await s.close();
  }
});

test('HTTP：guarded 面板 CAS 审批（allow_once / allow_session / anon 拒 / workspace 切换取消）', async () => {
  const s = await startTestServer();
  try {
    const file = path.join(s.root, 'out.txt');
    const exec = await s.request('POST', '/exec', {
      headers: { 'X-YBA-Session': 'sess-1' },
      body: { id: 'w1', name: 'write_file', args: { path: 'out.txt', content: 'hello', mode: 'create' } },
    });
    assert.equal(exec.body.status, 'pending_confirmation');
    assert.equal(fs.existsSync(file), false);

    // wait=0 立即返回 pending
    const mid = await s.request('GET', `/approvals/${exec.body.confirm_id}?wait=0`);
    assert.equal(mid.body.state, 'pending');

    // 提交面板审批（allow_session）
    const dec = await s.request('POST', `/approvals/${exec.body.confirm_id}/decision`, {
      headers: { 'X-YBA-Session': 'sess-1' },
      body: { decision: 'allow_session' },
    });
    assert.equal(dec.status, 200);
    assert.equal(dec.body.state, 'running');

    // 重复提交返回 409 STATE_CHANGED
    const dup = await s.request('POST', `/approvals/${exec.body.confirm_id}/decision`, {
      body: { decision: 'allow_once' },
    });
    assert.equal(dup.status, 409);

    const done = await s.request('GET', `/approvals/${exec.body.confirm_id}?wait=5`);
    assert.equal(done.body.state, 'done');
    assert.equal(done.body.result.status, 'ok');
    assert.equal(fs.readFileSync(file, 'utf8'), 'hello');

    // 同一会话 L1 write 已放行，再写无需审批
    const exec2 = await s.request('POST', '/exec', {
      headers: { 'X-YBA-Session': 'sess-1' },
      body: { id: 'w2', name: 'write_file', args: { path: 'out2.txt', content: 'auto', mode: 'create' } },
    });
    assert.equal(exec2.body.status, 'ok');

    // anon 匿名会话收到 allow_session 报 400
    const anonExec = await s.request('POST', '/exec', {
      body: { id: 'w3', name: 'write_file', args: { path: 'out3.txt', content: 'x', mode: 'create' } },
    });
    assert.equal(anonExec.body.status, 'pending_confirmation');
    const badSession = await s.request('POST', `/approvals/${anonExec.body.confirm_id}/decision`, {
      body: { decision: 'allow_session' },
    });
    assert.equal(badSession.status, 400);
    assert.equal(badSession.body.error.code, 'BAD_REQUEST');

    // 切换工作区递增 epoch 并取消残留 pending 审批
    const sub = path.join(s.root, 'subproj');
    fs.mkdirSync(sub);
    const sel = await s.request('POST', '/workspaces/select', { body: { path: sub } });
    assert.equal(sel.status, 200);
    assert.equal(sel.body.workspaceEpoch, 2);

    const afterSel = await s.request('GET', `/approvals/${anonExec.body.confirm_id}?wait=1`);
    assert.equal(afterSel.body.state, 'done');
    assert.equal(afterSel.body.result.error.code, 'CONFIRM_REJECTED');
  } finally {
    await s.close();
  }
});

test('HTTP：工作区外 full 模式直通 + /rollback 回滚写入', async () => {
  const { cfg, root } = makeCfg({ risk: { mode: 'full' } });
  const s = await startTestServer({ root, cfg });
  try {
    const file = path.join(root, 'a.txt');
    fs.writeFileSync(file, 'v1');
    const w = await s.request('POST', '/exec', {
      body: { id: 'f1', name: 'write_file', args: { path: 'a.txt', content: 'v2', mode: 'overwrite' } },
    });
    assert.equal(w.body.status, 'ok');
    assert.ok(w.body.data.snapshot_id);
    assert.equal(fs.readFileSync(file, 'utf8'), 'v2');

    const rb = await s.request('POST', '/rollback', { body: { snapshot_id: w.body.data.snapshot_id } });
    assert.equal(rb.status, 200);
    assert.equal(fs.readFileSync(file, 'utf8'), 'v1');
  } finally {
    await s.close();
  }
});

test('HTTP：数据面限流与控制面隔离（/cancel 在满载下仍 200）', async () => {
  const s = await startTestServer({ overrides: { limits: { rateLimitPerMinute: 2, controlRateLimitPerMinute: 20 } } });
  try {
    await s.request('POST', '/exec', { body: { id: 'r1', name: 'nope', args: {} } });
    await s.request('POST', '/exec', { body: { id: 'r2', name: 'nope', args: {} } });
    const limited = await s.request('POST', '/exec', { body: { id: 'r3', name: 'nope', args: {} } });
    assert.equal(limited.status, 429);

    // 控制面仍可正常调用
    const cancel = await s.request('POST', '/cancel');
    assert.equal(cancel.status, 200);
    assert.equal((await s.request('GET', '/health')).status, 200);
  } finally {
    await s.close();
  }
});
