// 侧边悬浮控制台：严格使用 Closed Shadow DOM（openShadows === 0），审批/撤销强制校验 isTrusted。
export function createPanel({
  onStart,
  onStop,
  onProbe,
  onCopyProbe,
  onSelfTest,
  onSaveToken,
  onSelectWorkspace,
  onBrowseWorkspace,
  onRiskModeChange,
  onDecision,
  onResetGrants,
  onRollback,
  onToggleRaw,
  onResume,
} = {}) {
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `
    <style>
      :host { all: initial; }
      .card { font: 12px/1.45 -apple-system, "Segoe UI", sans-serif; width: 344px; background:#1b202b; color:#e6edf3;
              border:1px solid #30363d; border-radius:10px; box-shadow:0 10px 30px rgba(0,0,0,.45); overflow:hidden; }
      .hd { display:flex; align-items:center; gap:8px; padding:8px 10px; background:#242b38; cursor:pointer; user-select:none; }
      .dot { width:8px; height:8px; border-radius:50%; background:#888; flex-shrink:0; }
      .dot.ok { background:#3ecf8e; } .dot.bad { background:#ff6b6b; }
      .title { flex:1; font-weight:600; }
      .badge { font-size:10px; padding:1px 6px; border-radius:999px; background:#30394d; color:#a5b4fc; }
      .bd { padding:8px 10px; display:none; max-height:76vh; overflow:auto; }
      .card.open .bd { display:block; }
      .row { display:flex; gap:6px; margin-bottom:6px; align-items:center; }
      button { flex:1; padding:5px 8px; border:0; border-radius:6px; background:#344054; color:#fff; cursor:pointer; font-size:12px; }
      button:hover:not(:disabled) { background:#475467; }
      button:disabled { opacity:.45; cursor:not-allowed; }
      button.primary { background:#2563eb; }
      button.danger { background:#b91c1c; }
      button.ok { background:#15803d; }
      input, select { flex:1; min-width:0; padding:4px 6px; border-radius:6px; border:1px solid #3a4459; background:#11151d; color:#eee; font-size:12px; }
      .log { height:105px; overflow:auto; background:#11151d; border-radius:6px; padding:6px; margin-top:6px;
             font-family: ui-monospace, Consolas, monospace; font-size:11px; white-space:pre-wrap; border:1px solid #262e3d; }
      .meta { color:#9aa4b2; font-size:11px; }
      .box { background:#131823; border:1px solid #2d3748; border-radius:8px; padding:7px; margin:6px 0; }
      .approval { border-color:#d97706; background:#231b11; }
      .diff { max-height:110px; overflow:auto; background:#0d1117; padding:5px; border-radius:5px; font-family:ui-monospace,Consolas,monospace; font-size:10px; white-space:pre; margin:5px 0; }
      label.chk { display:flex; align-items:center; gap:5px; font-size:11px; color:#cbd5e1; cursor:pointer; }
      label.chk input { flex:0; }
    </style>
    <div class="card">
      <div class="hd">
        <span class="dot"></span>
        <span class="title">元宝本地 Agent</span>
        <span class="badge" data-mode>full</span>
        <span class="meta" data-status>未连接</span>
      </div>
      <div class="bd">
        <div class="row">
          <input data-token type="password" placeholder="粘贴 token（不回显已保存值）" autocomplete="off" />
          <button data-save style="flex:0 0 56px">保存</button>
        </div>
        <div class="row">
          <select data-ws title="活动工作区"></select>
          <button data-risk-toggle style="flex:0 0 74px" title="切换 full / guarded">切 guarded</button>
        </div>
        <div class="row" style="margin-top:4px">
          <input data-ws-path placeholder="工作区绝对路径，如 E:\\Project" autocomplete="off" />
          <button data-ws-browse style="flex:0 0 52px" title="用 Windows 文件夹选择器选目录">浏览</button>
          <button data-ws-go style="flex:0 0 44px">切换</button>
        </div>
        <div class="meta" data-tok>token：未配置</div>

        <div class="box approval" data-approval style="display:none">
          <div class="meta" data-ap-title style="color:#fbbf24;font-weight:600">待审批操作</div>
          <div class="diff" data-ap-detail></div>
          <div class="row" style="margin-bottom:0">
            <button class="ok" data-allow-once>单次允许</button>
            <button class="primary" data-allow-session>本会话放行</button>
            <button class="danger" data-deny>拒绝</button>
          </div>
        </div>

        <div class="row" style="margin-top:6px">
          <button class="primary" data-start>发送当前输入</button>
          <button class="danger" data-stop>紧急停止</button>
        </div>
        <div class="row" data-resume-row style="display:none">
          <button class="ok" data-resume>继续上一次任务</button>
        </div>
        <div class="row">
          <button data-probe>诊断</button>
          <button data-copy>复制诊断 JSON</button>
          <button data-selftest>发送自检</button>
        </div>
        <div class="row">
          <button data-undo disabled>撤销上次写入</button>
          <button data-reset-grants>重置授权</button>
          <button data-clear>清空日志</button>
        </div>
        <div class="row">
          <label class="chk"><input type="checkbox" data-raw /> 显示原始协议文本（排查用）</label>
        </div>
        <div class="log" data-log></div>
      </div>
    </div>`;

  const card = root.querySelector('.card');
  const dot = root.querySelector('.dot');
  const statusEl = root.querySelector('[data-status]');
  const modeBadge = root.querySelector('[data-mode]');
  const logEl = root.querySelector('[data-log]');
  const tokenEl = root.querySelector('[data-token]');
  const tokenState = root.querySelector('[data-tok]');
  const wsSel = root.querySelector('[data-ws]');
  const wsPathEl = root.querySelector('[data-ws-path]');
  const wsBrowseBtn = root.querySelector('[data-ws-browse]');
  const wsGoBtn = root.querySelector('[data-ws-go]');
  const riskToggleBtn = root.querySelector('[data-risk-toggle]');
  const apBox = root.querySelector('[data-approval]');
  const apTitle = root.querySelector('[data-ap-title]');
  const apDetail = root.querySelector('[data-ap-detail]');
  const btnOnce = root.querySelector('[data-allow-once]');
  const btnSess = root.querySelector('[data-allow-session]');
  const btnDeny = root.querySelector('[data-deny]');
  const btnUndo = root.querySelector('[data-undo]');
  const resumeRow = root.querySelector('[data-resume-row]');
  const btnResume = root.querySelector('[data-resume]');
  const chkRaw = root.querySelector('[data-raw]');

  let currentRiskMode = 'full';
  let currentApproval = null;
  let lastSnapshotId = null;
  let delayTimer = null;
  let allowedRoots = [];

  root.querySelector('.hd').addEventListener('click', () => card.classList.toggle('open'));
  root.querySelector('[data-save]').addEventListener('click', () => {
    const v = tokenEl.value.trim();
    if (!v) return;
    tokenEl.value = '';
    tokenEl.type = 'password';
    if (onSaveToken) onSaveToken(v);
  });

  function normalizePath(p) {
    return String(p || '').trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  }

  function insideAllowed(p) {
    const t = normalizePath(p);
    if (!t) return false;
    return allowedRoots.some((root) => {
      const r = normalizePath(root);
      return Boolean(r) && (t === r || t.startsWith(`${r}\\`));
    });
  }

  function switchWorkspace(raw, { skipAllowedCheck = false } = {}) {
    const p = String(raw || '').trim();
    if (!p) {
      log('工作区路径为空');
      return;
    }
    if (!skipAllowedCheck && !insideAllowed(p)) {
      if (currentRiskMode === 'guarded') {
        alert('guarded 模式只允许 allowedRoots 内的目录。\n请切换到 full，或把目录加入 config.json 的 allowedRoots。');
        log(`已拒绝切换：${p} 不在 allowedRoots 内`);
        return;
      }
      if (!confirm(`目录不在 allowedRoots 内：\n${p}\n\nfull 模式下将允许读写，确认切换？`)) return;
    }
    if (onSelectWorkspace) onSelectWorkspace(p);
  }

  wsSel.addEventListener('change', () => switchWorkspace(wsSel.value, { skipAllowedCheck: true }));
  wsGoBtn.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    switchWorkspace(wsPathEl.value);
  });
  wsBrowseBtn.addEventListener('click', async (e) => {
    if (!e.isTrusted || !onBrowseWorkspace) return;
    const oldText = wsBrowseBtn.textContent;
    wsBrowseBtn.disabled = true;
    wsBrowseBtn.textContent = '选择中';
    try {
      const selected = await onBrowseWorkspace();
      if (selected) {
        wsPathEl.value = selected;
        switchWorkspace(selected);
      }
    } catch (err) {
      log(`浏览目录失败：${err.message}`);
    } finally {
      wsBrowseBtn.disabled = false;
      wsBrowseBtn.textContent = oldText;
    }
  });

  riskToggleBtn.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    const next = currentRiskMode === 'full' ? 'guarded' : 'full';
    if (onRiskModeChange) onRiskModeChange(next);
  });

  const handleDecision = (decision) => (e) => {
    if (!e.isTrusted || !currentApproval) return;
    const id = currentApproval.confirm_id;
    setPendingApproval(null);
    if (onDecision) onDecision(id, decision);
  };
  btnOnce.addEventListener('click', handleDecision('allow_once'));
  btnSess.addEventListener('click', handleDecision('allow_session'));
  btnDeny.addEventListener('click', handleDecision('deny'));

  btnUndo.addEventListener('click', (e) => {
    if (!e.isTrusted || !lastSnapshotId) return;
    if (onRollback) onRollback(lastSnapshotId);
  });

  chkRaw.addEventListener('change', () => {
    if (onToggleRaw) onToggleRaw(chkRaw.checked);
  });

  root.querySelector('[data-start]').addEventListener('click', () => onStart && onStart());
  root.querySelector('[data-stop]').addEventListener('click', () => onStop && onStop());
  btnResume.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    if (onResume) onResume();
  });
  root.querySelector('[data-probe]').addEventListener('click', () => onProbe && onProbe());
  root.querySelector('[data-copy]').addEventListener('click', () => onCopyProbe && onCopyProbe());
  root.querySelector('[data-selftest]').addEventListener('click', () => onSelfTest && onSelfTest());
  root.querySelector('[data-reset-grants]').addEventListener('click', (e) => e.isTrusted && onResetGrants && onResetGrants());
  root.querySelector('[data-clear]').addEventListener('click', () => (logEl.textContent = ''));

  const lines = [];
  function log(msg) {
    lines.push(`${new Date().toLocaleTimeString()} ${msg}`);
    while (lines.length > 80) lines.shift();
    logEl.textContent = lines.join('\n');
    logEl.scrollTop = logEl.scrollHeight;
  }

  function status(text, ok) {
    statusEl.textContent = text;
    dot.className = `dot${ok === true ? ' ok' : ok === false ? ' bad' : ''}`;
  }

  function setWorkspaces(info) {
    if (!info) return;
    allowedRoots = Array.isArray(info.allowedRoots) ? info.allowedRoots : [];
    const items = info.workspaces || [];
    wsSel.textContent = '';
    if (items.length === 0) {
      const opt = document.createElement('option');
      opt.value = info.activeWorkspace || '';
      opt.textContent = info.activeWorkspace || '(未配置工作区)';
      wsSel.appendChild(opt);
    } else {
      for (const w of items) {
        const opt = document.createElement('option');
        opt.value = w.path;
        opt.textContent = `${w.name} (${w.path})`;
        if (info.activeWorkspace && w.path.toLowerCase() === info.activeWorkspace.toLowerCase()) opt.selected = true;
        wsSel.appendChild(opt);
      }
    }
    if (info.activeWorkspace) wsPathEl.value = info.activeWorkspace;
  }

  function setRiskMode(mode) {
    currentRiskMode = mode === 'guarded' ? 'guarded' : 'full';
    modeBadge.textContent = currentRiskMode;
    riskToggleBtn.textContent = currentRiskMode === 'full' ? '切 guarded' : '切 full';
  }

  function setLastSnapshot(snapshotId) {
    lastSnapshotId = snapshotId || null;
    btnUndo.disabled = !lastSnapshotId;
  }

  /** 运行因 max_steps / run_timeout / tool_errors / bridge_down 中断时，露出"继续"入口。 */
  function setResumable(ok) {
    resumeRow.style.display = ok ? 'flex' : 'none';
    if (ok) card.classList.add('open');
  }

  function setPendingApproval(item) {
    if (delayTimer) {
      clearTimeout(delayTimer);
      delayTimer = null;
    }
    currentApproval = item || null;
    if (!item) {
      apBox.style.display = 'none';
      return;
    }
    card.classList.add('open');
    apBox.style.display = 'block';
    const isL2 = item.riskLevel === 'L2';
    apTitle.textContent = `[${item.riskLevel || 'L2'}] ${item.summary?.action || '确认操作'}`;
    apDetail.textContent = item.diff || JSON.stringify(item.summary || {}, null, 2).slice(0, 800);
    btnSess.style.display = isL2 ? 'none' : '';
    if (isL2) {
      btnOnce.disabled = true;
      delayTimer = setTimeout(() => {
        btnOnce.disabled = false;
      }, 500);
    } else {
      btnOnce.disabled = false;
    }
  }

  function mount() {
    if (!document.body) return false;
    document.body.appendChild(host);
    return true;
  }

  return {
    mount,
    log,
    status,
    setWorkspaces,
    setRiskMode,
    setLastSnapshot,
    setResumable,
    setPendingApproval,
    getTail(n = 15) {
      return lines.slice(-n);
    },
    setTokenConfigured(ok) {
      tokenState.textContent = ok ? 'token：已配置' : 'token：未配置（粘贴后点保存）';
    },
    clearTokenInput() {
      tokenEl.value = '';
    },
  };
}
