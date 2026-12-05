import assert from 'node:assert/strict';
import test from 'node:test';
import { createTransport } from '../../userscript/adapters/transport.js';

function fakeGM(script) {
  const calls = [];
  const fn = (opts) => {
    calls.push(opts);
    const step = script.shift() || { type: 'load', status: 200, body: {} };
    setTimeout(() => {
      if (step.type === 'error') opts.onerror(new Error('boom'));
      else if (step.type === 'timeout') opts.ontimeout();
      else opts.onload({ status: step.status, responseText: JSON.stringify(step.body) });
    }, 0);
  };
  fn.calls = calls;
  return fn;
}

test('transport：连接抖动时用同一 id 重试一次', async () => {
  const GM = fakeGM([
    { type: 'error' },
    { type: 'load', status: 200, body: { status: 'ok', data: { n: 1 } } },
  ]);
  const t = createTransport({ GM, token: 'x' });
  const r = await t.exec({ name: 'list_files', args: { path: 'D:\\a' } });
  assert.equal(r.data.n, 1);
  assert.equal(GM.calls.length, 2);
  const id1 = JSON.parse(GM.calls[0].data).id;
  const id2 = JSON.parse(GM.calls[1].data).id;
  assert.equal(id1, id2, '重试必须复用同一个 id，才能命中服务端幂等缓存');
});

test('transport：401 不重试，直接报 token 错误', async () => {
  const GM = fakeGM([{ type: 'load', status: 401, body: { error: { code: 'UNAUTHORIZED' } } }]);
  const t = createTransport({ GM, token: 'bad' });
  await assert.rejects(() => t.exec({ name: 'read_file', args: { path: 'D:\\a' } }), /token 无效/);
  assert.equal(GM.calls.length, 1);
});

test('transport：两次都失败则抛出最后一次错误', async () => {
  const GM = fakeGM([{ type: 'error' }, { type: 'error' }]);
  const t = createTransport({ GM, token: 'x' });
  await assert.rejects(() => t.exec({ name: 'read_file', args: { path: 'D:\\a' } }), /无法连接本地服务/);
  assert.equal(GM.calls.length, 2);
});

test('transport：鉴权头与 X-YBA 始终存在', async () => {
  const GM = fakeGM([{ type: 'load', status: 200, body: { ok: true } }]);
  const t = createTransport({ GM, token: 'tok' });
  await t.health();
  assert.equal(GM.calls[0].headers.Authorization, 'Bearer tok');
  assert.equal(GM.calls[0].headers['X-YBA'], '1');
  assert.ok(GM.calls[0].headers['X-YBA-Session']);
});
