const $ = (sel) => document.querySelector(sel);
const tokenInput = $('#token');
const runList = $('#runs');
const timeline = $('#timeline');
const planEl = $('#plan');
const filesEl = $('#files');
const statusEl = $('#status');
const pendingEl = $('#pending');

let selectedRunId = null;
let token = localStorage.getItem('yba_dashboard_token') || '';
let timer = null;

tokenInput.value = token;
tokenInput.addEventListener('change', () => {
  token = tokenInput.value.trim();
  localStorage.setItem('yba_dashboard_token', token);
  refresh();
});

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function api(path, opts = {}) {
  const headers = { 'X-YBA': '1', 'X-YBA-Session': 'dashboard' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(path, { ...opts, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  let body = null;
  try {
    body = await r.json();
  } catch {}
  return { status: r.status, body };
}

function setStatus(text, ok) {
  statusEl.textContent = text;
  statusEl.dataset.ok = ok ? '1' : '0';
}

function renderRuns(runs) {
  if (!runs || !runs.length) {
    runList.innerHTML = '<div class="muted">暂无运行</div>';
    return;
  }
  runList.innerHTML = runs
    .map(
      (r) => `<button class="run ${r.runId === selectedRunId ? 'active' : ''}" data-run="${esc(r.runId)}">
        <span class="badge ${esc(r.status)}">${esc(r.status)}</span>
        <span class="goal">${esc((r.goal || '').slice(0, 80))}</span>
        <span class="meta">${esc(r.mode)} · step ${esc(r.step)}/${esc(r.maxSteps)}</span>
      </button>`,
    )
    .join('');
  for (const el of runList.querySelectorAll('.run')) {
    el.addEventListener('click', () => {
      selectedRunId = el.dataset.run;
      refreshRun();
      refresh();
    });
  }
}

function renderRun(run) {
  if (!run) {
    planEl.innerHTML = '<div class="muted">未选择运行</div>';
    filesEl.innerHTML = '';
    return;
  }
  const steps = run.plan?.steps || [];
  planEl.innerHTML = steps.length
    ? steps
        .map(
          (s) =>
            `<div class="step ${esc(s.status)}"><span>${esc(s.status)}</span> ${esc(s.title)}${
              s.note ? `<em>${esc(s.note)}</em>` : ''
            }</div>`,
        )
        .join('')
    : '<div class="muted">尚未制定计划</div>';
  if (run.mode === 'plan' && steps.length && ['done', 'paused', 'failed'].includes(run.status)) {
    planEl.insertAdjacentHTML('beforeend', '<button id="approve-plan">批准计划并执行</button>');
    const ab = $('#approve-plan');
    if (ab) {
      ab.onclick = async () => {
        await api('/agent/approve-plan', { method: 'POST', body: { runId: run.runId } });
        refresh();
      };
    }
  }
  const files = run.files || [];
  filesEl.innerHTML = files.length
    ? files
        .slice(-12)
        .reverse()
        .map(
          (f) =>
            `<div class="file"><span>${esc(f.op || 'write')}</span> ${esc(f.path)} <code>${esc(
              String(f.sha256 || '').slice(0, 8),
            )}</code></div>`,
        )
        .join('')
    : '<div class="muted">暂无文件变更</div>';
  const cps = run.__checkpoints || [];
  if (cps.length) {
    filesEl.insertAdjacentHTML('beforeend', '<button id="rewind">回退到最近检查点</button>');
    const rb = $('#rewind');
    if (rb) {
      rb.onclick = async () => {
        await api('/agent/rewind', {
          method: 'POST',
          body: { runId: run.runId, checkpointId: cps[cps.length - 1].checkpointId, force: true },
        });
        refreshRun();
      };
    }
  }
  const q = run.pendingQuestion;
  if (q) {
    pendingEl.innerHTML = `<div class="card"><b>需要回答</b><p>${esc(q.question)}</p>
      ${(q.options || []).map((o, i) => `<button data-answer="${i}">${esc(o.label)}</button>`).join('')}
      <input id="free-answer" placeholder="或输入自由文本" /><button data-answer="free">提交</button></div>`;
    for (const b of pendingEl.querySelectorAll('[data-answer]')) {
      b.addEventListener('click', async () => {
        const idx = b.dataset.answer;
        const answer =
          idx === 'free'
            ? { text: $('#free-answer').value }
            : { choice: q.options[Number(idx)]?.label || '', text: '' };
        await api('/agent/answer', { method: 'POST', body: { runId: run.runId, questionId: q.questionId, answer } });
        refreshRun();
      });
    }
  }
}

function renderTimeline(events) {
  timeline.innerHTML = (events || [])
    .slice(-200)
    .map((e) => {
      const t = e.type;
      let detail = '';
      if (t === 'tool_call') detail = `${e.name} ${JSON.stringify(e.args || {}).slice(0, 160)}`;
      else if (t === 'tool_result') detail = `${e.name} ${e.ok ? 'ok' : e.code || 'fail'} ${e.summary || ''}`;
      else if (t === 'prompt_sent') detail = `${e.mode} · ${e.chars} 字`;
      else if (t === 'error') detail = `${e.code || ''} ${e.message || ''}`;
      else if (t === 'plan') detail = (e.plan?.steps || []).map((x) => `${x.status}:${x.title}`).join(' | ');
      else if (t === 'handover') detail = e.ok ? '新开会话' : `失败：${e.reason || ''}`;
      else if (t === 'checkpoint') detail = e.checkpointId;
      else detail = JSON.stringify(e).slice(0, 200);
      return `<div class="ev ${esc(t)}"><span class="seq">${esc(e.seq)}</span><span class="type">${esc(t)}</span><span>${esc(
        detail,
      )}</span></div>`;
    })
    .join('') || '<div class="muted">暂无事件</div>';
  timeline.scrollTop = timeline.scrollHeight;
}

function renderPending(list) {
  if (!list || !list.length) {
    pendingEl.innerHTML = '';
    return;
  }
  pendingEl.innerHTML = list
    .map(
      (p) => `<div class="card"><b>待审批 ${esc(p.riskLevel || '')}</b>
      <p>${esc(p.summary?.action || '')} ${esc(p.summary?.path || p.summary?.command || '')}</p>
      <pre>${esc(String(p.summary?.diff || p.display || '').slice(0, 1200))}</pre>
      <button data-allow="${esc(p.confirm_id)}">允许一次</button>
      <button data-deny="${esc(p.confirm_id)}">拒绝</button></div>`,
    )
    .join('');
  for (const b of pendingEl.querySelectorAll('[data-allow]')) {
    b.addEventListener('click', async () => {
      await api(`/approvals/${encodeURIComponent(b.dataset.allow)}/decision`, {
        method: 'POST',
        body: { decision: 'allow_once' },
      });
      refresh();
    });
  }
  for (const b of pendingEl.querySelectorAll('[data-deny]')) {
    b.addEventListener('click', async () => {
      await api(`/approvals/${encodeURIComponent(b.dataset.deny)}/decision`, {
        method: 'POST',
        body: { decision: 'deny' },
      });
      refresh();
    });
  }
}

async function refreshRun() {
  if (!selectedRunId) return;
  const r = await api(`/api/runs/${encodeURIComponent(selectedRunId)}?limit=200`);
  if (r.status !== 200) return;
  renderRun({ ...r.body.run, __checkpoints: r.body.checkpoints || [] });
  renderTimeline(r.body.events);
}

async function refresh() {
  const o = await api('/api/overview');
  if (o.status !== 200) {
    setStatus(`无法连接本地服务（HTTP ${o.status}）；请填 token`, false);
    return;
  }
  setStatus(`已连接 · ${o.body.health?.workspace || ''} · ${o.body.driver ? 'driver 在线' : 'driver 离线'}`, true);
  const runs = o.body.runs || [];
  if (!selectedRunId && runs.length) selectedRunId = runs[0].runId;
  renderRuns(runs);
  renderPending(o.body.pending || []);
  await refreshRun();
  const can = o.body.canStart?.ok !== false;
  $('#start').disabled = !can;
  $('#start-hint').textContent = can ? '' : o.body.canStart?.reason || '';
}

$('#start').addEventListener('click', async () => {
  const goal = $('#goal').value.trim();
  if (!goal) return;
  const mode = $('#mode').value;
  const r = await api('/agent/start', { method: 'POST', body: { goal, mode } });
  if (r.status !== 201) {
    setStatus(`启动失败：${r.body?.error?.message || r.status}`, false);
    return;
  }
  selectedRunId = r.body.runId;
  await refresh();
});
$('#stop').addEventListener('click', async () => {
  if (selectedRunId) await api('/agent/stop', { method: 'POST', body: { runId: selectedRunId } });
  refresh();
});
$('#resume').addEventListener('click', async () => {
  if (selectedRunId) await api('/agent/resume', { method: 'POST', body: { runId: selectedRunId } });
  refresh();
});
$('#handover').addEventListener('click', async () => {
  if (selectedRunId) await api('/agent/handover', { method: 'POST', body: { runId: selectedRunId } });
  refresh();
});

function loop() {
  if (timer) clearTimeout(timer);
  timer = setTimeout(async () => {
    if (!document.hidden) await refresh();
    loop();
  }, 1500);
}

refresh();
loop();
