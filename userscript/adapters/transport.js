// GM_xmlhttpRequest 传输层：token 只存闭包/可选存储；随每次请求带 X-YBA: 1 与 X-YBA-Session。
function genSessionId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `s-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 10)}`;
}

export function createTransport({ base = 'http://127.0.0.1:8765', token = '', GM, sessionId = genSessionId() } = {}) {
  let current = token;
  let workspaceMeta = { activeWorkspace: '', workspaceEpoch: 1 };

  function request(method, path, { body, timeout = 30000, auth = true } = {}) {
    return new Promise((resolve, reject) => {
      const headers = { 'X-YBA': '1', 'X-YBA-Session': sessionId };
      if (auth) headers.Authorization = `Bearer ${current}`;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      GM({
        method,
        url: `${base}${path}`,
        headers,
        data: body === undefined ? undefined : JSON.stringify(body),
        timeout,
        onload(res) {
          let parsed = null;
          try {
            parsed = res.responseText ? JSON.parse(res.responseText) : null;
          } catch {
            parsed = null;
          }
          resolve({ status: res.status, body: parsed, raw: res.responseText });
        },
        onerror() {
          reject(new Error('无法连接本地服务（127.0.0.1）'));
        },
        ontimeout() {
          reject(new Error('本地服务请求超时'));
        },
      });
    });
  }

  return {
    sessionId,
    setToken(t) {
      current = t || '';
    },
    getToken() {
      return current;
    },
    setWorkspaceContext(meta) {
      if (meta && typeof meta === 'object') {
        workspaceMeta = {
          activeWorkspace: meta.activeWorkspace || '',
          workspaceEpoch: Number(meta.workspaceEpoch) || 1,
        };
      }
    },
    getWorkspaceContext() {
      return { ...workspaceMeta };
    },
    base,
    async health() {
      const r = await request('GET', '/health', { timeout: 5000 });
      if (r.status === 200 && r.body) {
        this.setWorkspaceContext(r.body);
      }
      return r;
    },
    async getToolsMeta() {
      const r = await request('GET', '/tools', { timeout: 10000 });
      if (r.status !== 200 || !r.body || !Array.isArray(r.body.tools)) {
        throw new Error(`获取工具清单失败（HTTP ${r.status}）`);
      }
      if (r.body.workspace) this.setWorkspaceContext(r.body.workspace);
      return r.body;
    },
    async getTools() {
      const meta = await this.getToolsMeta();
      return meta.tools;
    },
    async getWorkspaces() {
      const r = await request('GET', '/workspaces', { timeout: 5000 });
      if (r.status === 200 && r.body) this.setWorkspaceContext(r.body);
      return r.body;
    },
    async selectWorkspace(dir, opts = {}) {
      const r = await request('POST', '/workspaces/select', {
        body: {
          path: dir,
          persist: Boolean(opts.persist),
          add_favorite: opts.addFavorite !== false,
        },
        timeout: 10000,
      });
      if (r.status === 200 && r.body) this.setWorkspaceContext(r.body);
      return r;
    },
    async browseWorkspace() {
      return request('POST', '/workspaces/browse', { body: {}, timeout: 130000 });
    },
    async exec(call) {
      const id = call.id || `c-${Math.random().toString(16).slice(2, 10)}`;
      let lastErr;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const payload = { id, name: call.name, args: call.args };
          if (workspaceMeta.activeWorkspace) {
            payload.workspace = workspaceMeta.activeWorkspace;
            payload.workspaceEpoch = workspaceMeta.workspaceEpoch;
          }
          const r = await request('POST', '/exec', { body: payload, timeout: 15000 });
          if (r.status === 401) throw new Error('token 无效，请在面板里重新填入');
          if (r.status === 403) throw new Error('本地服务拒绝了请求（Origin/Host 校验）');
          if (r.status !== 200 || !r.body) throw new Error(`本地服务错误（HTTP ${r.status}）`);
          return r.body;
        } catch (err) {
          lastErr = err;
          const retriable = /无法连接本地服务|请求超时/.test(err.message);
          if (!retriable) throw err;
        }
      }
      throw lastErr;
    },
    async execution(execId, wait = 10) {
      const r = await request('GET', `/executions/${encodeURIComponent(execId)}?wait=${wait}`, { timeout: (wait + 10) * 1000 });
      return r.body || { state: 'unknown' };
    },
    async approval(confirmId, wait = 10) {
      const r = await request('GET', `/approvals/${encodeURIComponent(confirmId)}?wait=${wait}`, { timeout: (wait + 10) * 1000 });
      return r.body || { state: 'unknown' };
    },
    async decideApproval(confirmId, decision) {
      return request('POST', `/approvals/${encodeURIComponent(confirmId)}/decision`, {
        body: { decision, workspaceEpoch: workspaceMeta.workspaceEpoch },
        timeout: 10000,
      });
    },
    async getPending() {
      const r = await request('GET', '/pending', { timeout: 5000 });
      return r.body?.pending || [];
    },
    async getSnapshots() {
      const r = await request('GET', '/snapshots', { timeout: 5000 });
      return r.body?.snapshots || [];
    },
    async rollback(snapshotId, force = false) {
      return request('POST', '/rollback', { body: { snapshot_id: snapshotId, force }, timeout: 10000 });
    },
    async resetGrants() {
      return request('POST', '/grants/reset', { body: {}, timeout: 5000 });
    },
    async setRiskMode(mode) {
      return request('POST', '/risk-mode', { body: { mode }, timeout: 5000 });
    },
    async cancel() {
      try {
        await request('POST', '/cancel', { timeout: 5000 });
      } catch {}
    },

    // ---- v4 Driver / Agent ----
    async driverAttach(body) {
      return request('POST', '/driver/attach', { body, timeout: 10000 });
    },
    async driverHeartbeat(body) {
      return request('POST', '/driver/heartbeat', { body, timeout: 8000 });
    },
    async driverNext(driverId, lane = 'command', wait = 20) {
      return request(
        'GET',
        `/driver/next?driverId=${encodeURIComponent(driverId)}&lane=${encodeURIComponent(lane)}&wait=${Math.max(0, Math.min(Number(wait) || 20, 20))}`,
        { timeout: (Math.max(0, Math.min(Number(wait) || 20, 20)) + 10) * 1000 },
      );
    },
    async driverProgress(body) {
      return request('POST', '/driver/progress', { body, timeout: 5000 });
    },
    async driverAck(body) {
      return request('POST', '/driver/ack', { body, timeout: 10000 });
    },
    async driverDetach(driverId) {
      return request('POST', '/driver/detach', { body: { driverId }, timeout: 5000 });
    },
    async driverState(driverId) {
      return request('GET', `/driver/state?driverId=${encodeURIComponent(driverId)}`, { timeout: 5000 });
    },
    async agentStart(body) {
      return request('POST', '/agent/start', { body, timeout: 15000 });
    },
    async agentState(runId) {
      const r = await request('GET', `/agent/state?runId=${encodeURIComponent(runId)}`, { timeout: 8000 });
      return r.body || null;
    },
    async agentEvents(runId, afterSeq = 0, limit = 100) {
      const r = await request(
        'GET',
        `/agent/events?runId=${encodeURIComponent(runId)}&afterSeq=${Number(afterSeq) || 0}&limit=${Number(limit) || 100}`,
        { timeout: 8000 },
      );
      return r.body || { events: [] };
    },
    async agentStop(runId) {
      return request('POST', '/agent/stop', { body: { runId }, timeout: 8000 });
    },
    async agentResume(runId) {
      return request('POST', '/agent/resume', { body: { runId }, timeout: 8000 });
    },
    async agentSteer(runId, text) {
      return request('POST', '/agent/steer', { body: { runId, text }, timeout: 5000 });
    },
    async agentAnswer(runId, questionId, answer) {
      return request('POST', '/agent/answer', { body: { runId, questionId, answer }, timeout: 8000 });
    },
    async agentHandover(runId) {
      return request('POST', '/agent/handover', { body: { runId }, timeout: 20000 });
    },
    async agentApprovePlan(runId, planHash) {
      return request('POST', '/agent/approve-plan', { body: { runId, planHash }, timeout: 8000 });
    },
  };
}
