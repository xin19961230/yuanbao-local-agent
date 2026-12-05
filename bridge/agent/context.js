// 上下文引擎：账本、工作记忆、记忆/技能读取、预算裁剪与 prompt 选择。
import fs from 'node:fs';
import path from 'node:path';
import {
  buildFullPrompt,
  buildDeltaPrompt,
  buildRefreshPrompt,
  buildHandoverPrompt,
  choosePromptMode,
  planSummary,
} from './prompts.js';

function readCapped(file, cap) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return { text: text.slice(0, cap), truncated: text.length > cap, path: file };
  } catch {
    return null;
  }
}

function skillList(workspace, cap = 1200) {
  if (!workspace) return '';
  const dir = path.join(workspace, '.yba', 'skills');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).slice(0, 20);
  } catch {
    return '';
  }
  const lines = [];
  let used = 0;
  for (const f of names) {
    let title = f.replace(/\.md$/i, '');
    let desc = '';
    try {
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      const fm = /^---\s*([\s\S]*?)---/.exec(text);
      const body = fm ? text.slice(fm[0].length) : text;
      const nameM = fm && /(?:^|\n)name\s*:\s*(.+)/.exec(fm[1]);
      const descM = fm && /(?:^|\n)description\s*:\s*(.+)/.exec(fm[1]);
      if (nameM) title = nameM[1].trim();
      if (descM) desc = descM[1].trim();
      else {
        const h = /^#\s+(.+)$/m.exec(body);
        if (h) title = h[1].trim();
      }
    } catch {}
    const line = `- ${title}${desc ? `：${desc}` : ''}`;
    if (used + line.length > cap) break;
    lines.push(line);
    used += line.length;
  }
  return lines.join('\n');
}

export function createContextEngine({ cfg, store, workspace, now = Date.now } = {}) {
  function loadMemory(run) {
    const cap = cfg.memory?.injectChars || 2000;
    const ws = run.workspace || workspace?.activeWorkspace || '';
    const candidates = [];
    if (ws) {
      candidates.push(path.join(ws, cfg.memory?.legacyProjectFile || '.yba/MEMORY.md'));
      candidates.push(path.join(ws, 'AGENTS.md'));
    }
    if (process.env.USERPROFILE) {
      candidates.push(path.join(process.env.USERPROFILE, '.yba-memory', 'MEMORY.md'));
    }
    const parts = [];
    for (const f of candidates) {
      const r = readCapped(f, cap);
      if (r && r.text.trim()) parts.push(`[${path.basename(f)}]\n${r.text.trim()}`);
      if (parts.join('\n').length >= cap) break;
    }
    return parts.join('\n').slice(0, cap);
  }

  function instruction(run) {
    if (!run.plan || !Array.isArray(run.plan.steps) || !run.plan.steps.length) {
      return '先调用 update_plan 制定 3-8 步计划，再开始检索/修改。';
    }
    const active = run.plan.steps.find((s) => s.status === 'in_progress');
    if (active) return `执行计划步骤「${active.title}」；完成后用 update_plan 更新状态。`;
    const pending = run.plan.steps.find((s) => s.status === 'pending');
    if (pending) return `开始计划步骤「${pending.title}」；先把状态更新为 in_progress。`;
    return '计划步骤都已完成；请运行必要测试并输出最终总结。';
  }

  function build(run, mode, { tools = [], wsMeta = {}, forceRefresh = false, recent = '' } = {}) {
    const memory = loadMemory(run);
    const skills = skillList(run.workspace || workspace?.activeWorkspace || '');
    const ins = instruction(run);
    let text;
    if (mode === 'full') {
      text = buildFullPrompt(run, { tools, wsMeta, memory, skills, instruction: ins });
    } else if (mode === 'refresh') {
      text = buildRefreshPrompt(run, {
        tools,
        wsMeta,
        memory,
        skills,
        instruction: ins,
        recent,
      });
    } else if (mode === 'handover') {
      text = buildHandoverPrompt(run, { tools, wsMeta, memory, instruction: ins, recent });
    } else {
      const last = run.ledger?.turns?.[run.ledger.turns.length - 1];
      text = buildDeltaPrompt(run, {
        resultText: last?.resultText || '',
        instruction: ins,
      });
    }
    const budgetKey =
      mode === 'full' ? 'promptBudgetChars' : mode === 'refresh' ? 'refreshBudgetChars' : mode === 'handover' ? 'handoverBudgetChars' : 'deltaBudgetChars';
    const budget = cfg.context?.[budgetKey] || 9000;
    return { text: hardTrim(text, budget), mode, chars: Math.min(text.length, budget), originalChars: text.length };
  }

  function buildDelta(run, resultText) {
    const text = buildDeltaPrompt(run, {
      resultText,
      instruction: instruction(run),
    });
    const budget = cfg.context?.deltaBudgetChars || 2500;
    return { text: hardTrim(text, budget), mode: 'delta', chars: Math.min(text.length, budget), originalChars: text.length };
  }

  function hardTrim(text, budget) {
    if (text.length <= budget) return text;
    // 保留头（角色/协议）与尾（下一步指令），中间截断。
    const tailLen = Math.min(400, Math.floor(budget * 0.2));
    const headLen = Math.max(0, budget - tailLen - 60);
    return `${text.slice(0, headLen)}\n…（上下文已压缩 ${text.length - budget} 字）…\n${text.slice(-tailLen)}`;
  }

  function chooseMode(run) {
    if (run.flags?.forceRefresh) return 'refresh';
    const chatChars = run.ledger?.chatChars || 0;
    const cfgThreshold = cfg.context?.handoverAtChars || 90000;
    if (chatChars > cfgThreshold && !run.flags?.handoverDisabled) return 'handover';
    if (chatChars > cfgThreshold) return 'refresh';
    const every = cfg.context?.refreshEverySteps || 6;
    if (run.step > 0 && run.step % every === 0) return 'refresh';
    if (run.step === 0) return 'full';
    return 'delta';
  }

  function recordTurn(run, turn) {
    const ledger = run.ledger || (run.ledger = { turns: [], older: [], chatChars: 0, totalChars: 0 });
    ledger.turns.push(turn);
    const keep = cfg.context?.keepRecentTurns || 12;
    while (ledger.turns.length > keep) {
      const old = ledger.turns.shift();
      ledger.older.push({ step: old.step, summary: `step ${old.step}: ${(old.calls || []).map((c) => c.name).join(',') || '无工具'}` });
      if (ledger.older.length > 100) ledger.older.shift();
    }
    const chars = Number(turn.promptChars || 0) + Number(turn.replyChars || 0) + (turn.results || []).reduce((n, r) => n + Number(r.chars || 0), 0);
    ledger.chatChars = Number(ledger.chatChars || 0) + chars;
    ledger.totalChars = Number(ledger.totalChars || 0) + chars;
  }

  function addFile(run, file) {
    if (!run.files) run.files = [];
    const i = run.files.findIndex((f) => f.path === file.path);
    if (i >= 0) run.files.splice(i, 1);
    run.files.push({ ...file, at: new Date(now()).toISOString() });
    if (run.files.length > 200) run.files.shift();
  }

  function spool(run, payload) {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const id = store.writeSpool(run.runId, text);
    return { id, bytes: Buffer.byteLength(text, 'utf8'), preview: text.slice(0, cfg.context?.spoolPreviewChars || 600) };
  }

  return {
    build,
    buildDelta,
    chooseMode,
    recordTurn,
    addFile,
    spool,
    loadMemory,
    instruction,
    planSummary,
  };
}
