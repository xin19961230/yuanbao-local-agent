// 运行时装配：v3 工具/审批/快照 + v4 Agent Runtime / Driver Hub / 会话存储。
import { createApprovalManager } from './approval.js';
import { createAudit } from './audit.js';
import { builtinDenies } from './config.js';
import { createExecutor } from './exec.js';
import { createPolicy } from './policy.js';
import { createRiskEngine } from './risk.js';
import { createServer } from './server.js';
import { createShellManager } from './shell.js';
import { createScriptRunner } from './script-runner.js';
import { createHandleStore } from './handle-store.js';
import { createGuardrail } from './guardrail.js';
import { createSnapshotManager } from './snapshot.js';
import { closeDocCaches } from './tools/doc-read.js';
import { createRegistry } from './tools/index.js';
import { createWorkspaceManager } from './workspace.js';
import { createSessionStore } from './agent/session-store.js';
import { createDriverHub } from './agent/driver-hub.js';
import { createContextEngine } from './agent/context.js';
import { createOrchestrator } from './agent/orchestrator.js';
import { createHookRunner } from './agent/hooks.js';

export function createRuntime({ cfg, approver = null, pageChannel = null } = {}) {
  const mode = cfg?.risk?.mode === 'guarded' ? 'guarded' : 'full';
  const policy = createPolicy({
    allowedRoots: cfg.allowedRoots,
    deniedPaths: cfg.deniedPaths,
    builtinDeny: builtinDenies(cfg),
    mode,
  });
  const risk = createRiskEngine({ cfg, policy });
  const tools = createRegistry();
  const audit = createAudit({ roots: policy.roots });
  const snapshots = createSnapshotManager({
    maxSnapshots: cfg.limits?.maxSnapshots || 50,
    maxSnapshotBytes: cfg.limits?.maxSnapshotBytes || 8 * 1024 * 1024,
    policy,
  });
  const shell = createShellManager({ cfg });
  const scriptRunner = createScriptRunner({ cfg });
  const handles = createHandleStore({
    limit: cfg.context?.handleLimit || 150,
    ttlMs: (cfg.context?.handleTtlMinutes || 30) * 60 * 1000,
  });
  const guardrail = createGuardrail({ cfg, handles });
  const approval = createApprovalManager({
    approver,
    ttlMs: (cfg.risk?.approvalTtlSeconds || 120) * 1000,
    leaseMs: 15000,
    maxPending: cfg.limits?.maxPending || 3,
  });

  const workspace = createWorkspaceManager({
    cfg,
    policy,
    onChange() {
      risk.resetGrants();
      approval.cancelAll('工作区已切换，自动取消旧审批项');
    },
  });

  let serverRef = null;
  const executor = createExecutor({
    tools,
    cfg,
    policy,
    workspace,
    risk,
    snapshots,
    shell,
    scriptRunner,
    handles,
    approval,
    audit,
    getPort: () => {
      const a = serverRef && typeof serverRef.address === 'function' ? serverRef.address() : null;
      return a && typeof a === 'object' ? a.port : cfg.port;
    },
  });

  const store = createSessionStore({ baseDir: cfg.agent?.sessionsDir || undefined });
  const loaded = store.loadAll();
  for (const r of loaded) {
    if (['queued', 'running', 'waiting_approval', 'waiting_user', 'waiting_driver', 'aborting'].includes(r.status)) {
      r.status = 'interrupted';
      r.updatedAt = new Date().toISOString();
      try {
        store.update(r.runId, (s) => {
          s.status = 'interrupted';
          s.lastError = { code: 'PROCESS_RESTART', message: 'runtime 重启，运行已中断' };
        });
      } catch {}
    }
  }

  const hub = createDriverHub({
    cfg,
    onEvent: (ev) => {
      try {
        audit.event(`driver_${ev.type}`, { driverId: ev.driverId || '', commandId: ev.commandId || '' });
      } catch {}
    },
  });

  const context = createContextEngine({ cfg, store, workspace });
  const hooks = createHookRunner({ cfg, workspace });
  const orchestrator = createOrchestrator({
    cfg,
    store,
    hub,
    executor,
    workspace,
    risk,
    approval,
    shell,
    snapshots,
    tools,
    audit,
    context,
    hooks,
    pageChannel,
  });

  const server = createServer({
    cfg,
    executor,
    approval,
    workspace,
    risk,
    snapshots,
    shell,
    scriptRunner,
    guardrail,
    tools,
    audit,
    store,
    hub,
    orchestrator,
    allowedHosts: () => {
      const a = server.address();
      const p = a && typeof a === 'object' ? a.port : cfg.port;
      return [`127.0.0.1:${p}`, `localhost:${p}`];
    },
  });
  serverRef = server;

  server.on('close', () => {
    try {
      orchestrator.close();
    } catch {}
    try {
      hub.close();
    } catch {}
    approval.close();
    shell.cleanupAll();
    scriptRunner.close();
    closeDocCaches().catch(() => {});
  });

  return {
    approver,
    policy,
    workspace,
    risk,
    snapshots,
    shell,
    scriptRunner,
    handles,
    guardrail,
    tools,
    audit,
    approval,
    executor,
    server,
    store,
    hub,
    context,
    orchestrator,
    pageChannel,
  };
}
