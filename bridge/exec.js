// 执行管线：模式门 → 路径锁 → workspaceEpoch 校验 → risk 分级 → 审批/异步分发。
import { canonicalish } from './policy.js';
import { ToolError } from './tools/common.js';

function pathsConflict(a, b) {
  return a === b || a.startsWith(`${b}\\`) || b.startsWith(`${a}\\`);
}

function createPathLock() {
  const active = new Set();
  const queue = [];

  function canAcquire(keys) {
    for (const k of keys) {
      for (const held of active) {
        if (pathsConflict(k, held)) return false;
      }
    }
    return true;
  }

  function acquire(rawKeys) {
    const keys = [...new Set(rawKeys.map((k) => canonicalish(k).replace(/[\\/]+$/, '')))].sort();
    if (keys.length === 0) return Promise.resolve(() => {});

    return new Promise((resolve) => {
      const tryEnter = () => {
        if (!canAcquire(keys)) return false;
        for (const k of keys) active.add(k);
        resolve(() => {
          for (const k of keys) active.delete(k);
          for (let i = 0; i < queue.length; i++) {
            if (queue[i]()) {
              queue.splice(i, 1);
              i--;
            }
          }
        });
        return true;
      };
      if (!tryEnter()) queue.push(tryEnter);
    });
  }

  return { acquire };
}

function modeGate(tool, mode, args = {}) {
  if (!mode || mode === 'bypass' || mode === 'default' || mode === 'acceptEdits') return null;
  if (mode !== 'plan') return null;
  const cap = tool.capabilities || {};
  if (cap.meta) return null;
  if (tool.name === 'memory' && (args.action || 'get') === 'get') return null;
  if (cap.fsRead && !cap.fsWrite && !cap.exec && !cap.net) return null;
  return new ToolError('MODE_DENIED', `plan 模式不允许 ${tool.name}`, 'plan 模式只允许本地只读工具；如需修改请先批准计划');
}

export function createExecutor({
  tools,
  cfg,
  policy,
  workspace,
  risk,
  snapshots,
  shell,
  scriptRunner = null,
  handles = null,
  approval,
  audit,
  getPort = null,
  now = Date.now,
}) {
  const ctx = { cfg, policy, workspace, risk, snapshots, shell, scriptRunner, handles, getPort };
  const pathLock = createPathLock();

  async function runWithLocks(lockTargets, fn) {
    const release = await pathLock.acquire(lockTargets);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async function exec({
    id,
    name,
    args,
    run_id,
    step,
    sessionId = 'anon',
    reqWorkspace,
    reqWorkspaceEpoch,
    mode = null,
    scriptApproved = false,
    scriptId = '',
    callCtx = null,
  }) {
    const tool = tools.get(name);
    if (!tool) {
      throw new ToolError('UNKNOWN_TOOL', `未知工具：${name}`);
    }
    if (scriptApproved && name === 'run_script') {
      throw new ToolError('SCRIPT_RECURSION', '脚本内不允许再调用 run_script');
    }
    if (tool.orchestrationOnly) {
      throw new ToolError('ORCHESTRATION_ONLY', `${name} 只能由 Orchestrator 处理`);
    }
    const safeArgs = args && typeof args === 'object' ? args : {};
    const gate = modeGate(tool, mode, safeArgs);
    if (gate) throw gate;

    if (reqWorkspaceEpoch !== undefined && workspace && Number(reqWorkspaceEpoch) !== workspace.workspaceEpoch) {
      throw new ToolError('STATE_CHANGED', '工作区已切换，请刷新上下文后重试');
    }
    if (reqWorkspace !== undefined && workspace && canonicalish(reqWorkspace) !== canonicalish(workspace.activeWorkspace || '')) {
      throw new ToolError('STATE_CHANGED', '请求工作区与服务端当前工作区不一致');
    }

    const t0 = now();
    const riskMode = risk ? risk.getMode() : 'guarded';
    const baseCtx = {
      ...ctx,
      ...(callCtx || {}),
      runId: run_id || callCtx?.runId || '',
      step: step ?? callCtx?.step,
      sessionId,
      mode: mode || null,
    };

    const hasPrepare = typeof tool.prepare === 'function';

    // 纯只读工具（无 prepare）直通，但仍受 plan 门禁。
    if (tool.risk === 'read' && !hasPrepare) {
      try {
        const data = await tool.run(safeArgs, baseCtx);
        audit.tool({ run_id, step, id, name, decision: 'ok', ms: now() - t0, args: safeArgs, riskMode, sessionId, mode });
        return { status: 'ok', data };
      } catch (err) {
        audit.tool({
          run_id,
          step,
          id,
          name,
          decision: 'denied',
          ms: now() - t0,
          args: safeArgs,
          error: err.code || 'INTERNAL',
          riskMode,
          sessionId,
          mode,
        });
        throw err;
      }
    }

    let prepared;
    try {
      prepared = hasPrepare ? tool.prepare(safeArgs, baseCtx) : safeArgs;
    } catch (err) {
      audit.tool({
        run_id,
        step,
        id,
        name,
        decision: 'denied',
        ms: now() - t0,
        args: safeArgs,
        error: err.code || 'INTERNAL',
        riskMode,
        sessionId,
        mode,
      });
      throw err;
    }

    const lockTargets = (prepared.targets || []).map((t) => t.path).filter(Boolean);
    let insideWorkspace = true;
    if (name === 'run_shell') {
      insideWorkspace = prepared.args.insideWorkspace;
    } else if (lockTargets.length > 0 && workspace) {
      insideWorkspace = lockTargets.every((p) => workspace.isInsideActiveWorkspace(p));
    }

    const cls = risk
      ? risk.classifyTool({
          name,
          args: safeArgs,
          insideWorkspace,
          sessionId,
          workspaceEpoch: workspace ? workspace.workspaceEpoch : 1,
          effectiveMode: mode,
          prepared,
        })
      : { level: 'L2', needsConfirmation: true, sessionScope: null };

    if (cls.denied) {
      audit.tool({
        run_id,
        step,
        id,
        name,
        decision: 'denied',
        ms: now() - t0,
        args: safeArgs,
        error: cls.reason || 'CMD_DENIED',
        riskMode,
        sessionId,
        mode,
      });
      throw new ToolError(mode === 'plan' ? 'MODE_DENIED' : 'CMD_DENIED', cls.reason || '命令命中安全红线');
    }

    if (name === 'run_shell' && cls.l0Argv) {
      prepared.args.l0Argv = cls.l0Argv;
    }

    const executeNow = async () => {
      const out = await runWithLocks(lockTargets, () => (hasPrepare ? tool.run(prepared, baseCtx) : tool.run(prepared, baseCtx)));
      if (out && out.__asyncExec) {
        return { status: 'running', exec_id: out.exec_id, startedAt: out.startedAt };
      }
      return { status: 'ok', data: out };
    };

    if (!cls.needsConfirmation || scriptApproved) {
      try {
        const res = await executeNow();
        audit.tool({
          run_id,
          step,
          id,
          name,
          decision: res.status === 'running' ? 'running' : 'ok',
          ms: now() - t0,
          args: safeArgs,
          riskMode,
          sessionId,
          mode,
        });
        return res;
      } catch (err) {
        audit.tool({
          run_id,
          step,
          id,
          name,
          decision: 'denied',
          ms: now() - t0,
          args: safeArgs,
          error: err.code || 'INTERNAL',
          riskMode,
          sessionId,
          mode,
        });
        throw err;
      }
    }

    const sub = approval.submit(
      prepared,
      async () => {
        const out = await runWithLocks(lockTargets, () => tool.run(prepared, baseCtx));
        // 异步工具的 __asyncExec 由 approval 统一转换成 status=running。
        return out;
      },
      {
        riskLevel: cls.level || 'L2',
        sessionScope: cls.sessionScope || null,
        sessionId,
        workspaceEpoch: workspace ? workspace.workspaceEpoch : 1,
      },
    );

    audit.tool({
      run_id,
      step,
      id,
      name,
      decision: 'pending_confirmation',
      ms: now() - t0,
      args: safeArgs,
      riskMode,
      sessionId,
      mode,
    });

    return {
      status: sub.queue_position > 1 ? 'queued' : 'pending_confirmation',
      confirm_id: sub.confirm_id,
      plan_hash: sub.plan_hash,
      riskLevel: sub.riskLevel,
      sessionScope: sub.sessionScope,
      summary: sub.summary,
      diff: prepared.summary?.diff,
      expires_in: sub.expires_in,
      queue_position: sub.queue_position,
    };
  }

  return { exec, ctx };
}
