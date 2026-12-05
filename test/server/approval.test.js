import assert from 'node:assert/strict';
import test from 'node:test';
import { createApprovalManager } from '../../bridge/approval.js';

function plan(name = 'write_file') {
  return {
    args: { path: 'D:\\a.txt' },
    targets: [{ role: 'target', path: 'D:\\a.txt', pre: { exists: false } }],
    summary: { action: name, path: 'D:\\a.txt' },
    display: ['动作：写入文件', '目标：D:\\a.txt'],
  };
}

function deferred() {
  let resolveFn;
  const calls = [];
  return {
    isTTYBacked: false,
    calls,
    decide(req) {
      calls.push(req);
      return new Promise((r) => {
        resolveFn = r;
      });
    },
    resolve(v) {
      const f = resolveFn;
      resolveFn = null;
      if (f) f(v);
    },
    get waiting() {
      return Boolean(resolveFn);
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

test('approval：批准后恰好执行一次，结果可重复取', async () => {
  const approver = deferred();
  const mgr = createApprovalManager({ approver, ttlMs: 5000 });
  let runs = 0;
  const sub = mgr.submit(plan(), async () => {
    runs++;
    return { ok: 1 };
  });
  assert.equal(sub.queue_position, 1);
  assert.match(sub.confirm_id, /^p-/);
  await tick();
  approver.resolve('allow');
  const r1 = await mgr.get(sub.confirm_id, 1000);
  assert.equal(r1.state, 'done');
  assert.equal(r1.result.status, 'ok');
  const r2 = await mgr.get(sub.confirm_id, 10);
  assert.equal(r2.result.status, 'ok');
  assert.equal(runs, 1);
});

test('approval：拒绝不执行', async () => {
  const approver = deferred();
  const mgr = createApprovalManager({ approver, ttlMs: 5000 });
  let runs = 0;
  const sub = mgr.submit(plan(), async () => {
    runs++;
  });
  await tick();
  approver.resolve('deny');
  const r = await mgr.get(sub.confirm_id, 1000);
  assert.equal(r.result.status, 'denied');
  assert.equal(r.result.error.code, 'CONFIRM_REJECTED');
  assert.equal(runs, 0);
});

test('approval：超时不执行', async () => {
  const approver = deferred();
  const mgr = createApprovalManager({ approver, ttlMs: 5000 });
  let runs = 0;
  const sub = mgr.submit(plan(), async () => {
    runs++;
  });
  await tick();
  approver.resolve('timeout');
  const r = await mgr.get(sub.confirm_id, 1000);
  assert.equal(r.result.error.code, 'CONFIRM_TIMEOUT');
  assert.equal(runs, 0);
});

test('approval：客户端停止轮询超过租约 → 即使用户批准也不执行', async () => {
  const approver = deferred();
  const mgr = createApprovalManager({ approver, ttlMs: 5000, leaseMs: 100 });
  let runs = 0;
  const sub = mgr.submit(plan(), async () => {
    runs++;
  });
  await tick();
  // 模拟客户端早已消失：把心跳时间推回过去
  mgr._items.get(sub.confirm_id).lastSeen = Date.now() - 10_000;
  approver.resolve('allow');
  await tick(); // 让 processItem 完成判定（此刻没人轮询）
  const r = await mgr.get(sub.confirm_id, 500);
  assert.equal(r.result.status, 'denied');
  assert.equal(r.result.error.code, 'CONFIRM_ABANDONED');
  assert.equal(runs, 0);
});

test('approval：排队项各自带 confirm_id，批准后都能取回结果', async () => {
  const approver = deferred();
  const mgr = createApprovalManager({ approver, ttlMs: 5000, maxPending: 3 });
  const order = [];
  const a = mgr.submit(plan('write_file'), async () => {
    order.push('a');
    return { n: 1 };
  });
  const b = mgr.submit(plan('write_file'), async () => {
    order.push('b');
    return { n: 2 };
  });
  assert.equal(a.queue_position, 1);
  assert.equal(b.queue_position, 2);
  assert.notEqual(a.confirm_id, b.confirm_id);
  assert.ok(b.confirm_id, 'queued 必须带 confirm_id');

  await tick();
  approver.resolve('allow');
  await tick();
  await tick();
  approver.resolve('allow');

  const ra = await mgr.get(a.confirm_id, 1000);
  const rb = await mgr.get(b.confirm_id, 1000);
  assert.equal(ra.result.data.n, 1);
  assert.equal(rb.result.data.n, 2);
  assert.deepEqual(order, ['a', 'b']);
});

test('approval：取消后不再执行', async () => {
  const approver = deferred();
  const mgr = createApprovalManager({ approver, ttlMs: 5000 });
  let runs = 0;
  const sub = mgr.submit(plan(), async () => {
    runs++;
  });
  const n = mgr.cancelAll();
  assert.equal(n, 1);
  const r = await mgr.get(sub.confirm_id, 100);
  assert.equal(r.result.status, 'denied');
  assert.equal(runs, 0);
});

test('approval：队列满时抛 BUSY', () => {
  const approver = deferred();
  const mgr = createApprovalManager({ approver, ttlMs: 5000, maxPending: 1 });
  mgr.submit(plan(), async () => {});
  assert.throws(
    () => mgr.submit(plan(), async () => {}),
    (e) => e.code === 'BUSY',
  );
});
