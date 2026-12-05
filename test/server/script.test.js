import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startTestServer } from '../helpers/server.js';

async function waitScript(s, execId, timeoutMs = 20000) {
  const t0 = Date.now();
  for (;;) {
    const r = await s.request('GET', `/executions/${encodeURIComponent(execId)}?wait=2`);
    if (r.body?.state === 'done') return r.body.result;
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待脚本超时，最后状态 ${JSON.stringify(r.body).slice(0, 300)}`);
    await new Promise((res) => setTimeout(res, 100));
  }
}

async function runScript(s, script, extra = {}) {
  const started = await s.request('POST', '/exec', {
    body: { id: `rs_${Math.random().toString(16).slice(2)}`, name: 'run_script', args: { script, ...extra } },
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.status, 'running', JSON.stringify(started.body));
  assert.match(started.body.exec_id, /^sc-/);
  return waitScript(s, started.body.exec_id);
}

test('run_script：脚本内 write_file + read_file 多步执行，步骤可追踪', async () => {
  const s = await startTestServer({ overrides: { risk: { mode: 'full' } } });
  try {
    const result = await runScript(
      s,
      `
await yba.call('write_file', { path: 'hello.js', mode: 'create', content: 'hello' });
const r = await yba.call('read_file', { path: 'hello.js' });
console.log(r.content.trim());
`,
    );
    assert.equal(result.status, 'ok', JSON.stringify(result));
    assert.equal(result.data.exitCode, 0, JSON.stringify(result.data));
    assert.equal(result.data.ok, true);
    assert.match(result.data.stdout, /hello/);
    assert.equal(fs.readFileSync(path.join(s.root, 'hello.js'), 'utf8'), 'hello');
    const names = result.data.steps.map((x) => x.tool);
    assert.deepEqual(names, ['write_file', 'read_file']);
    assert.match(result.data.script_sha256, /^[a-f0-9]{64}$/);
  } finally {
    await s.close();
  }
});

test('run_script：cwd 即工作区，结果回带 workspace 便于模型核对路径', async () => {
  const s = await startTestServer({ overrides: { risk: { mode: 'full' } } });
  try {
    const result = await runScript(s, 'console.log(process.cwd());');
    assert.equal(result.status, 'ok', JSON.stringify(result));
    assert.equal(result.data.exitCode, 0, JSON.stringify(result.data));
    const stdoutCwd = result.data.stdout.trim();
    const real = (p) => fs.realpathSync.native(p).toLowerCase();
    assert.equal(real(stdoutCwd), real(s.root));
    assert.equal(real(String(result.data.workspace)), real(s.root));
    assert.equal(real(String(result.data.cwd)), real(stdoutCwd));
  } finally {
    await s.close();
  }
});

test('run_script：超时杀进程树并返回 SCRIPT_TIMEOUT，临时脚本清理', async () => {
  const s = await startTestServer({ overrides: { risk: { mode: 'full' } } });
  try {
    const result = await runScript(
      s,
      'await new Promise((r) => setTimeout(r, 60000));',
      { timeout_ms: 1000 },
    );
    assert.equal(result.status, 'ok', JSON.stringify(result));
    assert.equal(result.data.timedOut, true);
    assert.equal(result.data.ok, false);
    assert.equal(result.data.error.code, 'SCRIPT_TIMEOUT');
    const dir = path.join(process.env.TEMP || process.env.TMP || '.', 'yba-script-runs');
    const leftovers = fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((x) => x.startsWith(result.data.exec_id))
      : [];
    assert.deepEqual(leftovers, []);
  } finally {
    await s.close();
  }
});

test('run_script：脚本内禁止递归 run_script，编排工具被拒绝', async () => {
  const s = await startTestServer({ overrides: { risk: { mode: 'full' } } });
  try {
    const result = await runScript(
      s,
      `
const codes = [];
try { await yba.call('run_script', { script: 'console.log(1)' }); } catch (e) { codes.push(e.code); }
try { await yba.call('update_plan', { steps: [{ title: 'x' }] }); } catch (e) { codes.push(e.code); }
console.log(codes.join(','));
`,
    );
    assert.equal(result.status, 'ok', JSON.stringify(result));
    assert.match(result.data.stdout, /SCRIPT_RECURSION/);
    assert.match(result.data.stdout, /ORCHESTRATION_ONLY/);
  } finally {
    await s.close();
  }
});

test('run_script：guarded 模式脚本级一次审批，内部写不再逐条弹', async () => {
  const s = await startTestServer();
  try {
    const started = await s.request('POST', '/exec', {
      body: {
        id: 'g1',
        name: 'run_script',
        args: {
          script: `
await yba.call('write_file', { path: 'guarded.txt', mode: 'create', content: 'ok' });
console.log('written');
`,
        },
      },
    });
    assert.equal(started.body.status, 'pending_confirmation', JSON.stringify(started.body));
    const dec = await s.request('POST', `/approvals/${started.body.confirm_id}/decision`, {
      body: { decision: 'allow_once' },
    });
    assert.equal(dec.status, 200);
    const ap = await s.request('GET', `/approvals/${started.body.confirm_id}?wait=5`);
    assert.equal(ap.body.state, 'done');
    assert.equal(ap.body.result.status, 'running', JSON.stringify(ap.body.result));
    const result = await waitScript(s, ap.body.result.exec_id);
    assert.equal(result.data.exitCode, 0, JSON.stringify(result.data));
    assert.match(result.data.stdout, /written/);
    assert.equal(fs.readFileSync(path.join(s.root, 'guarded.txt'), 'utf8'), 'ok');
  } finally {
    await s.close();
  }
});

test('run_script：运行中可读步骤进度，相同脚本去重，/cancel 终止', async () => {
  const s = await startTestServer({ overrides: { risk: { mode: 'full' } } });
  try {
    const script = `
await yba.call('write_file', { path: 'progress.txt', mode: 'create', content: 'x' });
await new Promise((r) => setTimeout(r, 5000));
console.log('done');
`;
    const a = await s.request('POST', '/exec', { body: { id: 'dup-a', name: 'run_script', args: { script } } });
    assert.equal(a.body.status, 'running', JSON.stringify(a.body));
    const b = await s.request('POST', '/exec', { body: { id: 'dup-b', name: 'run_script', args: { script } } });
    assert.equal(b.body.status, 'running', JSON.stringify(b.body));
    assert.equal(b.body.exec_id, a.body.exec_id, '相同脚本应复用同一 exec_id');

    let progress = null;
    for (let i = 0; i < 30; i++) {
      const r = await s.request('GET', `/executions/${a.body.exec_id}?wait=1`);
      if (r.body.state === 'running' && (r.body.progress?.steps || []).length) {
        progress = r.body.progress;
        break;
      }
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.ok(progress, '运行中应能读到步骤进度');
    assert.equal(progress.steps[0].tool, 'write_file');

    const canceled = await s.request('POST', '/cancel', { body: {} });
    assert.equal(canceled.status, 200);
    assert.ok(canceled.body.canceledScripts >= 1);
    const result = await waitScript(s, a.body.exec_id);
    assert.equal(result.data.canceled, true);
    assert.equal(result.data.error.code, 'SCRIPT_CANCELED');
  } finally {
    await s.close();
  }
});

test('run_script：/executions 出口经过 Guardrail 中间截断', async () => {
  const s = await startTestServer({ overrides: { risk: { mode: 'full' } } });
  try {
    const result = await runScript(s, "console.log('x'.repeat(20000));");
    assert.equal(result.status, 'ok', JSON.stringify(result));
    assert.match(result.data.stdout, /YBA Guardrail/);
    assert.ok(result.data.stdout.length < 20000);
  } finally {
    await s.close();
  }
});

test('run_script：脚本内非法路径仍被 policy 拒绝', async () => {
  const s = await startTestServer({ overrides: { risk: { mode: 'full' } } });
  try {
    const result = await runScript(
      s,
      `
try {
  await yba.call('write_file', { path: 'C:yba-script-relative.txt', content: 'x' });
  console.log('ALLOWED');
} catch (e) {
  console.log('DENIED:' + e.code);
}
`,
    );
    assert.equal(result.status, 'ok', JSON.stringify(result));
    assert.match(result.data.stdout, /DENIED:PATH_DENIED/);
  } finally {
    await s.close();
  }
});
