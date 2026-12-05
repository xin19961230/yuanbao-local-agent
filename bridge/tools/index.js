// 工具注册表：v4.1 20 个标准工具的唯一真理源，/tools 与协议前言均从此读取。
import { listFiles } from './fs-list.js';
import { globFiles } from './fs-glob.js';
import { grepSearch } from './fs-grep.js';
import { readFile } from './fs-read.js';
import { editFile } from './fs-edit.js';
import { writeFile } from './fs-write.js';
import { moveFile } from './fs-move.js';
import { deleteFile } from './fs-delete.js';
import { runShell } from './shell-run.js';
import { shellJob } from './shell-job.js';
import { runScript } from './run-script.js';
import { readDoc } from './doc-read.js';
import { updatePlan } from './plan.js';
import { askUser } from './ask-user.js';
import { readResult } from './read-result.js';
import { applyPatchTool } from './apply-patch.js';
import { gitTool } from './git.js';
import { webFetch } from './web-fetch.js';
import { memoryTool } from './memory.js';
import { skillTool } from './skill.js';

const CAPABILITIES = {
  list_files: { fsRead: true },
  glob_files: { fsRead: true },
  grep_search: { fsRead: true },
  read_file: { fsRead: true },
  edit_file: { fsWrite: true },
  write_file: { fsWrite: true },
  move_file: { fsWrite: true },
  delete_file: { fsWrite: true },
  run_shell: { exec: true },
  shell_job: { exec: true },
  run_script: { exec: true, fsRead: true, fsWrite: true },
  read_doc: { fsRead: true },
  update_plan: { meta: true },
  read_result: { fsRead: true },
  apply_patch: { fsWrite: true },
  git: { exec: true, fsRead: true },
  web_fetch: { net: true },
  memory: { fsRead: true, fsWrite: true },
  skill: { fsRead: true },
  ask_user: { meta: true },
};

const DIGESTS = {
  list_files: '列目录树',
  glob_files: '按 glob 找文件',
  grep_search: '全文检索',
  read_file: '按行读文件',
  edit_file: '局部精准替换',
  write_file: '整文件写入',
  move_file: '重命名/移动',
  delete_file: '软删除到回收站',
  run_shell: '执行 PowerShell/cmd',
  shell_job: '查/杀后台任务',
  run_script: '多步工作流：脚本内 yba.call 调工具',
  read_doc: '读 docx/pdf',
  update_plan: '制定/更新 3-8 步计划',
  read_result: '分页读取大结果',
  apply_patch: '应用多文件 unified diff',
  git: 'git status/diff/log/add/commit',
  web_fetch: '抓取网页正文（只读）',
  memory: '读写项目长期记忆',
  skill: '列出/读取项目技能',
  ask_user: '向用户提问（不可逆选择）',
};

export const ALL_TOOLS = [
  listFiles,
  globFiles,
  grepSearch,
  readFile,
  editFile,
  writeFile,
  moveFile,
  deleteFile,
  runShell,
  shellJob,
  runScript,
  readDoc,
  updatePlan,
  readResult,
  applyPatchTool,
  gitTool,
  webFetch,
  memoryTool,
  skillTool,
  askUser,
];

const ANNOTATIONS = {
  list_files: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  glob_files: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  grep_search: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  read_file: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  read_doc: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  read_result: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  skill: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  web_fetch: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  edit_file: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  write_file: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  move_file: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  delete_file: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  apply_patch: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  git: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  memory: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  run_shell: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  shell_job: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  run_script: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  update_plan: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  ask_user: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const DEFAULT_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

for (const t of ALL_TOOLS) {
  if (!t.capabilities) t.capabilities = CAPABILITIES[t.name] || {};
  if (!t.digestHint) t.digestHint = DIGESTS[t.name] || String(t.description || '').slice(0, 24);
  if (!t.annotations) t.annotations = { ...DEFAULT_ANNOTATIONS, ...(ANNOTATIONS[t.name] || {}) };
}

export function createRegistry() {
  const map = new Map();
  for (const t of ALL_TOOLS) map.set(t.name, t);
  return map;
}

export function describeTools() {
  return ALL_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    risk: t.risk,
    params: t.params,
    schema: t.schema,
    capabilities: t.capabilities,
    digestHint: t.digestHint,
    orchestrationOnly: Boolean(t.orchestrationOnly),
    annotations: t.annotations || null,
  }));
}

export {
  listFiles,
  globFiles,
  grepSearch,
  readFile,
  editFile,
  writeFile,
  moveFile,
  deleteFile,
  runShell,
  shellJob,
  runScript,
  readDoc,
  updatePlan,
  readResult,
  applyPatchTool,
  gitTool,
  webFetch,
  memoryTool,
  skillTool,
  askUser,
};
