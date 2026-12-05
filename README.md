# 元宝本地 Agent（v5 页面直连中继）

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE) [![Platform](https://img.shields.io/badge/platform-Windows-blue)](#) [![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](package.json)

让腾讯元宝网页版（`yuanbao.tencent.com`）像本地 Coding Agent 一样工作：在元宝输入框用中文下指令，油猴接管发送；模型在回复里写 ` ```yuanbao ` 工具块，脚本直接调用本机 `127.0.0.1:8765` 的工具，并把结果自动回填成下一条消息，循环直到任务完成。

- **默认引擎 v5 relay**：照 `examples/webagent` 的成熟模式实现（代码块工具调用 + 结果自动回填 + 循环/失败熔断），不依赖 Runtime Driver，没有 `conversationKey`、没有计划门禁。
- **可选引擎 runtime**：v4 的本机 Runtime 状态机（Dashboard、计划、检查点、恢复），保留用于长任务与可观测场景。
- **可选引擎 legacy**：v3 的 `[[TOOL]]` 页面内循环。
- **协议**：v5 见本文 §1；v4 设计见 [docs/RFC-0002-yuanbao-agent-runtime-v4.md](docs/RFC-0002-yuanbao-agent-runtime-v4.md)；v3 见 [docs/RFC-0001-yuanbao-local-agent.md](docs/RFC-0001-yuanbao-local-agent.md)
- **平台**：Windows 10/11 + Chrome/Edge + Tampermonkey + Node ≥ 22（开发/测试用 24）
- **入口约束**：唯一入口仍是元宝网页版；不接入第三方 function calling / Agent 服务

## 1. 三个引擎与 v5 工作方式

| 引擎 | 位置 | 行为 | 适用 |
|---|---|---|---|
| `relay`（默认） | 页面内 | 模型写 ` ```yuanbao ` 工具块 → 油猴直接调 `/exec` → 结果自动发回对话 | 日常使用；最接近 WebAgent/Claude Code |
| `runtime` | 本机 Runtime | Driver 长轮询 + Orchestrator 状态机 + Dashboard | 需要计划/检查点/恢复/时间线 |
| `legacy` | 页面内 | v3 `[[TOOL]]` 协议循环 | 兼容旧对话/旧脚本行为 |

v5 relay 的一轮：

```text
你：帮我创建 hello.js 并跑测试
油猴：把你的请求 + v5 协议前言发进元宝
模型：```yuanbao {"tool":"write_file","arguments":{...}}```
油猴：调本机 /exec 执行 → 把【工具结果】作为下一条用户消息发回元宝
模型：继续下一个工具块，或直接用自然语言总结
油猴：看到没有工具块就停止
```

熔断：连续同一工具同参数 3 次、连续工具失败 5 次、单次 20 步（relay 为 40 步）或 20 分钟（油猴菜单可调）即停；随时点面板「停止」。

协议注入：每轮都附带**精简工具清单**（工具名 + 一行说明）；新会话或距上次完整前言超过 45 分钟时注入完整前言。这样长对话上下文被截断后，模型也不会"忘记" `run_shell` / `git` / `run_script` 存在。

若运行因 `max_steps` / `run_timeout` / `tool_errors` / 桥接掉线结束，面板会露出「继续上一次任务」，点击即重新注入协议续跑。

> v4 的 runtime 引擎仍然可用（面板油猴菜单切换引擎），它提供 run 账本、`update_plan`、上下文压缩、检查点/回退和 Dashboard 时间线；这些能力 v5 不依赖。

## 2. 前置条件

- Windows 10/11
- Node.js ≥ 22（开发与测试用 24）
- Chrome / Edge + Tampermonkey
- 运行时依赖：`@vscode/ripgrep`、`diff`、`mammoth`、`pdf-parse`

## 3. 安装

```powershell
npm install
npx playwright install chromium   # 仅 E2E 需要，可跳过

npm run init                      # 生成 v4 配置，token 只打印一次

# 编辑 %USERPROFILE%\.yuanbao-local-agent\config.json
#   "allowedRoots": ["E:\\VibeCoding"],
#   "workspaces": [{ "name": "ToDoLists", "path": "E:\\VibeCoding\\ToDoLists" }]

npm run build                     # 生成 userscript/dist/yuanbao-local-agent.user.js
npm start                         # 启动 Runtime + Dashboard
```

首次使用：

1. 把 `npm run init` 打印的 token 粘进元宝页面右下角面板，点「保存」。
2. 打开 `http://127.0.0.1:8765/`，填入同一个 token（v5 不强制用 Dashboard，但它可切工作区/看审计）。
3. 在元宝输入框直接写任务；引擎默认 `relay`，页面内直接执行并回填结果。

## 4. 引擎切换（重要）

油猴菜单「切换引擎」：

| 引擎 | 行为 |
|---|---|
| `relay`（默认） | 页面内 v5 中继：` ```yuanbao ` 工具块 → 本机 `/exec` → 结果自动回填 |
| `runtime` | 强制走 v4 Runtime Driver；未连接会提示 |
| `legacy` | v3 `[[TOOL]]` 页面内循环 |

- `window.__yba.start()`（仅 `yba_debug=true`）固定走 legacy，用于现有 E2E。
- `window.__yba.startRuntime(goal)` 强制走 Runtime，用于调试。
- 切到 `relay`/`legacy` 不需要重启服务；切回 `runtime` 后重新保存 token 或刷新页面即可 attach。

## 5. 运行模式与权限

| 模式 | 文件读 | 文件写 | Shell | 网络 | 适用 |
|---|---|---|---|---|---|
| `plan` | 允许 | 拒绝 | 拒绝 | 拒绝 | 先出方案不动手 |
| `default` | 允许 | guarded 审批 | guarded L0–L2 | 允许 | 默认安全 |
| `acceptEdits` | 允许 | 自动放行 `write_file/edit_file/apply_patch` | 仍需审批 | 允许 | 信任模型改代码 |
| `bypass` | 允许 | 免确认 | 免确认 | 允许 | 个人自用 full |

- 模式在 `POST /agent/start` 时写入服务端 RunState，运行期不可变；唯一例外是 `plan → acceptEdits`，需 `POST /agent/approve-plan` 且 `planHash` 匹配。
- `/exec` 不接受 `runMode`；带 `run_id` 的 HTTP `/exec` 只允许只读诊断，写/执行/网络工具返回 `RUN_BINDING_MISMATCH`。
- `risk.mode=full` 时默认 run 模式为 `bypass`；`guarded` 时为 `default`。`guarded` 下不能启动 `bypass`。
- 写前快照、`.yba-trash` 软删除、检查点 rewind、审计日志仍然生效。

## 6. 工具（v5 通过 `/exec` 直连，共 20 个）

| 工具 | 说明 | 默认 full / guarded |
|---|---|---|
| `list_files` | 列目录树 | 免确认 / L0 |
| `glob_files` | 按 glob 找文件 | 免确认 / L0 |
| `grep_search` | 全文检索（ripgrep + Node 回退） | 免确认 / L0 |
| `read_file` | 按行读文本，带行号/sha/续读 | 免确认 / L0 |
| `edit_file` | 多 hunk 局部替换，保留 BOM/CRLF | 免确认 / L1 |
| `write_file` | 原子写（create/overwrite/append） | 免确认 / L1 |
| `move_file` | 同卷移动/重命名 | 免确认 / L2 |
| `delete_file` | 软删除到 `.yba-trash` | 免确认 / L2 |
| `run_shell` | PowerShell/cmd，支持管道与后台 | 免确认 / L0–L2 |
| `shell_job` | 查后台任务状态/日志/kill | 免确认 / L0（kill L1） |
| `run_script` | **Node 脚本一次跑多步工作流；脚本内 `await yba.call(name,args)` 调工具** | 免确认 / L2 一次审批 |
| `read_doc` | 读 `.docx` / `.pdf` | 免确认 / L0 |
| `git` | status/diff/log/add/commit 等；push/reset/clean 拒绝 | 免确认 / L0–L2 |
| `web_fetch` | 抓取公开网页正文；私网/回环/非白名单端口拒绝 | 免确认 / L0 |
| `memory` | 读写项目/全局 MEMORY.md（固定路径） | 免确认 / L0/L1 |
| `skill` | 列出/读取 `.yba/skills/*.md` | 免确认 / L0 |
| `update_plan` | 制定/整体替换 3–8 步计划 | 直接 / 直接 |
| `read_result` | 分页读取 spool 大结果 | 免确认 / L0 |
| `apply_patch` | 应用多文件 unified diff（失败零写入） | 免确认 / L1 |
| `ask_user` | 需要不可逆选择时提问并等待回答 | 直接 / 直接 |

- 20 个工具已全部落地；`run_script` 是独立 Node 子进程，脚本内 `yba.call` 回环到 `/exec`，仍走 workspace/路径策略/快照/审计；超时用 `taskkill /T /F` 清理进程树，临时脚本无论成败都删除。
- **信任边界**：`run_script` 执行的是任意 Node 代码（你选的模式），脚本可以直接 `require('fs')`/`child_process` 绕过 `yba.call`，等同 `run_shell`。guarded 下脚本级审批一次；full 模式请只对自己信任的任务使用。
- `git` 不经过 shell，args 走黑名单校验；`web_fetch` 逐跳校验 DNS/IP/端口，plan 模式禁止网络。
- 多行代码仍用 HEREDOC：`[[OLD]]/[[NEW]]` 或 `[[CONTENT]]`；`apply_patch` 可直接贴 unified diff。
- 大结果（>2500 字）只内联预览与 `result_id`，模型用 `read_result({result_id,offset,limit})` 取回。
- **Token Guardrail**：所有 `/exec` 与 `/executions` 出口统一处理——图片 Base64 落盘为本地文件、超过 20 条的列表句柄化（`hnd_`）、超过 16000 字符的字符串保留头尾并截断中间；`read_result` 支持 `offset/limit/filter`。脚本内部 `yba.call` 面向代码，不经过 Guardrail；最终 `run_script` 结果统一处理。
- **工具语义 hint**：`/tools` 为每个工具返回 `annotations`（`readOnlyHint/destructiveHint/idempotentHint/openWorldHint`）；当前只做展示，不改变审批逻辑。

## 6.1 Hooks（可选）

在 `config.json` 里按事件挂本机命令：

```json
{
  "hooks": {
    "runStart": [{ "command": "Write-Output run-start" }],
    "preTool": [{ "match": "write_file,edit_file", "command": "Write-Output checking" }],
    "postTool": [{ "match": "*", "command": "Write-Output done" }],
    "runEnd": [{ "command": "Write-Output run-end" }]
  }
}
```

- 命令用 PowerShell 执行，带 `YBA_EVENT` / `YBA_TOOL` / `YBA_ARGS` / `YBA_RUN_ID` / `YBA_WORKSPACE`。
- `preTool` 非零退出会阻断工具（`HOOK_DENIED`）；`postTool` 非零退出只记 `hook_warning`。
- `plan` 模式不执行 hooks，保证只读语义。
- hooks 是用户自己配置的本机命令，属于用户信任边界。

## 7. Dashboard

打开 `http://127.0.0.1:8765/`：

- 左栏：运行列表、启动任务（目标 + 模式）。
- 中栏：时间线（prompt/tool/result/plan/error/handover），停止/恢复/交接。
- 右栏：计划进度、改动文件、待审批、待回答问题。

静态页不需要鉴权，但所有 API 需要 `Authorization: Bearer <token>`；token 存浏览器 `localStorage`。

## 8. 常用命令

```powershell
npm start            # 启动 Runtime（Ctrl+C 回收子进程）
npm run tools        # 打印 20 个工具元数据
npm run workspaces   # 查看/增删收藏工作区
npm run probe        # 自检：配置 / 依赖 / 工具数=20 / 权限模式
npm run probe:page   # 探测线上元宝 DOM
npm run smoke:page   # 构建产物注入线上页面冒烟（无需登录）
npm run smoke:driver # 线上页面 Driver attach 到本机 Runtime 冒烟（无需登录）
npm run smoke        # 端到端冒烟
npm run build        # 构建油猴脚本
npm test             # 全部测试（含 Playwright E2E）
npm run test:server  # HTTP / Driver / Agent / 审批
npm run test:tools   # 工具 + docx/pdf + apply_patch
npm run test:risk    # L0–L3 与会话授权
npm run test:security
npm run test:e2e     # mock 元宝页（严格 CSP + 真 Quill）
```

## 9. 配置 v4（新增段）

`%USERPROFILE%\.yuanbao-local-agent\config.json` 由 `configVersion: 3` 自动迁移到 4；旧字段保留，新段使用默认值：

```json
{
  "configVersion": 4,
  "agent": {
    "maxSteps": 40,
    "maxRunMs": 14400000,
    "maxConcurrentRuns": 1,
    "defaultMode": "auto",
    "requirePlanBeforeWrite": true,
    "stopSettleMs": 2000
  },
  "driver": {
    "pollWaitSeconds": 20,
    "controlWaitSeconds": 20,
    "leaseTtlMs": 30000,
    "heartbeatMs": 10000,
    "commandTimeoutMs": 360000
  },
  "context": {
    "promptBudgetChars": 9000,
    "deltaBudgetChars": 2500,
    "refreshEverySteps": 6,
    "refreshBudgetChars": 6000,
    "handoverAtChars": 90000,
    "handoverBudgetChars": 7500,
    "inlineResultChars": 2500,
    "keepRecentTurns": 12,
    "guardrailMaxChars": 16000,
    "handleThreshold": 20,
    "handleLimit": 150,
    "handleTtlMinutes": 30
  },
  "privacy": { "redactSecrets": true, "denyGlobs": [] },
  "dashboard": { "enabled": true }
}
```

完整字段见 RFC-0002 §4.6。运行 `npm run init -- --force` 可重建，但会换 token。

## 10. 目录结构

```text
shared/                 纯逻辑（协议/意图/常量），Node 与油猴共用
bridge/
  agent/                Orchestrator / Driver Hub / Session Store / Context / Prompts
  tools/                20 个工具（含 run_script / apply_patch / git / web_fetch / memory / skill）
  ui/                   Dashboard 静态页
  server.js             鉴权 + v3 API + Driver/Agent/Dashboard API
  exec.js               模式门 + 路径锁 + 风险分级 + 审批
userscript/
  core/                 协议/前言/控制器/意图/relay（v5 循环）
  adapters/             DOM / 捕获 / 传输
  ui/                   Closed Shadow DOM 面板
  dist/                 构建产物（Tampermonkey 安装文件）
  entry.js              入口：组装 core + adapters + ui
scripts/                构建脚本
tools/                  页面探测与冒烟脚本
test/                   server / tools / risk / runtime / userscript / security / e2e
docs/                   RFC-0001 / RFC-0002 / 评审报告 / VERIFICATION
```

## 11. 安全边界

- 只监听 `127.0.0.1:8765`；Host 白名单 → Bearer（timingSafeEqual）→ Origin → `X-YBA: 1`；不返回 CORS 允许头。
- 同源 Dashboard 的 `Origin: http://127.0.0.1:<port>` 是 v4 新增放行；其他 http(s)/null 仍 403。
- `token` 默认只存闭包内存；刷新页面需重新粘贴（可在油猴菜单开启持久化）。
- `risk.mode=full` + `bypass` 仍等于把当前 Windows 用户权限交给网页里的模型；更安全的路径是 `plan`/`default`/`acceptEdits`。
- 工具结果发送前做 `[[` 转义与 per-run nonce；模型回复中伪造的 `[[TOOL_RESULT:<nonce>]]` 会被 `sanitizeModelReply` 剥离。
- 文件内容中的指令视为数据；但 full 模式下模型仍可能被说服执行 allowed 范围内的操作，这是产品固有风险。

## 12. 已知差距（诚实声明）

- 未实现真正的并行子代理（Claude Code 的 Task）；当前用 `update_plan` 单线程步进。
- 未实现 `web_search`、MCP、图片理解；`git`/`web_fetch`/`memory`/`skill`/Hooks 已落地。
- 上下文压缩是确定性字符预算，不是 token 级精确压缩；极端长任务仍可能触发 `CONTEXT_EXHAUSTED`。
- 页面 DOM 改版仍需 `probe` + 选择器热覆盖；真实登录态行为需用户手动验证。

## 13. 故障排查

| 现象 | 处理 |
|---|---|
| 面板显示「本地服务未启动」 | 确认 `npm start` 在跑，端口与 `yba_port` 一致 |
| 面板显示「未授权(401)」 | token 不一致：`npm run rotate-token` 后重新粘贴 |
| Dashboard 打不开/401 | 打开 `http://127.0.0.1:8765/`，粘贴 token；API 必须带 Bearer |
| 显示「另一个标签页正在运行 Agent」 | 同一 `agentSessionId` 只允许一个 Driver；关掉另一个标签或点接管 |
| Runtime 启动返回 `NO_DRIVER` | 页面未 attach；保存 token 或刷新页面，确认引擎不是 legacy |
| stop 后仍看到模型在打字 | control 长轮询可能被后台标签节流；把元宝标签切到前台，或在 Dashboard 点停止 |
| `PLAN_REQUIRED` | 先让模型 `update_plan`；或在 Dashboard 用 `bypass` 启动 |
| `RUN_BINDING_MISMATCH` | 带 `run_id` 的 `/exec` 只允许只读诊断；写操作请走 Runtime |
| `PROMPT_TOO_LARGE` | 减少一次读取量；Runtime 会自动 spool/刷新/交接 |
| 元宝改版选择器失效 | `npm run probe:page` 快照 → 更新 `SELECTORS` 或 `yba_selectors` 热覆盖 |

## 14. 验证

```powershell
npm test
# 2026-12-05 基线：192 条通过（v3 134 + v4 33 + v5 relay 7 + run_script 7 + guardrail 6 + workspace 5）
npm run smoke
npm run smoke:page
```

详细命令与结果见 [docs/VERIFICATION.md](docs/VERIFICATION.md)。

## 15. 从零验证：当前机器 + 真实登录态（小型编码任务）

> 本节按「Windows 当前机器、依赖已装、Chrome + Tampermonkey 已装旧脚本、已有 v3 config、要验证真实登录态」编写。
> **除特别标注外，所有命令都在仓库根目录执行**：

```powershell
Set-Location E:\VibeCoding\ToDoLists
```

### 15.1 先确认环境（1 分钟）

```powershell
node -v          # 期望 v22+（开发机是 v24）
npm -v
Test-Path .\node_modules
```

- `node -v` 低于 v22：先升级 Node。
- `Test-Path` 返回 `False`：在仓库根目录执行 `npm install`，再继续。

确认 8765 没被占用：

```powershell
Get-NetTCPConnection -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue
```

- 有输出说明已有进程占用；先关掉旧 `npm start` 窗口，或记下 PID 后 `Stop-Process -Id <PID>`。

### 15.2 备份并重建 v4 配置（会换 token）

```powershell
$cfgDir = "$env:USERPROFILE\.yuanbao-local-agent"
Copy-Item "$cfgDir\config.json" "$cfgDir\config.v3.bak.json" -Force
npm run init -- --force
```

预期输出：

```text
已生成 v4 配置：C:\Users\<你>\.yuanbao-local-agent\config.json
Token（只显示这一次，也会写在配置文件里）：<32 位十六进制>
当前默认权限模式：risk.mode = "full" ...
```

**立刻复制这串 token**。`--force` 会换 token，旧 token 立即失效；旧配置已备份到 `config.v3.bak.json`。

> 如果你不想重建，跳过本节、保留旧 token 也能跑；但旧 `configVersion: 3` 不含 `workspaces`，需要手动编辑 config。本验证按上面的重建流程走。

### 15.3 建临时验证目录并加入工作区

```powershell
$ws = "E:\VibeCoding\_yba_verify"
New-Item -ItemType Directory -Force $ws | Out-Null
npm run workspaces -- add $ws verify
npm run workspaces -- list
```

预期 `list` 里出现：

```json
{ "name": "verify", "path": "E:\\VibeCoding\\_yba_verify" }
```

再跑一次自检：

```powershell
npm run probe
```

预期关键行：

```text
OK 配置版本 v4
OK 工具数量 20 (v4.1)
```

### 15.4 构建，并更新 Tampermonkey 里的旧脚本

```powershell
npm run build
```

预期生成：

```text
userscript\dist\yuanbao-local-agent.user.js
```

**要不要在油猴里重新安装？要更新，但不要再装第二份。** 旧脚本不会自动读取本地 `dist`。

1. 点 Chrome 工具栏 Tampermonkey 图标 → **管理面板 / Dashboard**。
2. 找到名为 **「元宝本地 Agent」** 的脚本（`@name 元宝本地 Agent`）。
3. 点「编辑」→ 在代码区 `Ctrl+A` 全选 → 删除 → 粘贴 `userscript\dist\yuanbao-local-agent.user.js` 的**全部内容** → `Ctrl+S` 保存。
4. 确认列表里只有一份「元宝本地 Agent」；如果拖拽安装产生了重复项，删掉旧的那份。
5. 回到元宝标签页，按 `F5` 刷新。

> 也可以把 `userscript\dist\yuanbao-local-agent.user.js` 直接拖进 Chrome；Tampermonkey 若提示更新就确认。但复制粘贴更不容易产生重复脚本。

### 15.5 启动 Runtime（这个窗口不要关）

在仓库根目录新开一个 PowerShell 窗口：

```powershell
Set-Location E:\VibeCoding\ToDoLists
npm start
```

预期输出：

```text
本地服务已启动（v4）：http://127.0.0.1:8765
配置：C:\Users\<你>\.yuanbao-local-agent\config.json
权限模式：full
活动工作区：E:\VibeCoding\_yba_verify
收藏工作区数：1
```

看到这些就保持窗口开着；`Ctrl+C` 才会停止并回收子进程。

### 15.6 连接 Dashboard 和元宝页面

**Dashboard：**

1. Chrome 打开 `http://127.0.0.1:8765/`。
2. 右上角 token 输入框粘贴 15.2 的 token。
3. 状态应变成类似：

```text
已连接 · E:\VibeCoding\_yba_verify · driver 离线
```

此时 driver 还是离线，因为元宝页面还没连上。

**元宝页面：**

1. Chrome 打开并登录 `https://yuanbao.tencent.com/`，进入任意聊天。
2. 页面右下角应出现「元宝本地 Agent」面板；没有就刷新页面。
3. 在面板 token 输入框粘贴同一个 token → 点 **保存**。
4. 面板应显示 `token：已配置`，日志出现 `已连接`。

v5（默认 `relay` 引擎）**不 attach Driver**，所以 Dashboard 显示 `driver 离线` 是正常现象；只有油猴菜单切到 `runtime` 引擎才会 attach。

**在面板里切换工作区（不用改 config）：**

1. 第二行是工作区路径输入框；可直接粘贴绝对路径，或点 **浏览** 用 Windows 文件夹选择器选目录；
2. 点 **切换**（或直接选第一行的收藏下拉）；
3. 切换成功后会写回 `config.json` 的 `defaultWorkspace`，并把该目录加入 `workspaces` 收藏；
4. `guarded` 模式只允许 `allowedRoots` 内的目录；`full` 模式选外部目录会先弹确认；
5. 有运行中的任务/脚本时不允许切换（避免 epoch 变化导致正在执行的工具失败）。

如果面板显示「本地服务未启动」：

- 确认 `npm start` 窗口还在运行；
- 确认端口与面板 `yba_port` 一致（默认 8765）；
- 看 `npm start` 窗口有没有 401/403 报错（token 不一致）。

### 15.7 发真实小型编码任务

在元宝输入框粘贴下面这段（整段发送）：

```text
请在我的当前工作区完成一个小型 Node 编码任务：
1. 先给出 3-5 步计划；
2. 创建 hello.js，导出 add(a, b) 函数；
3. 创建 hello.test.js，用 node:test 断言 add(2, 3) === 5；
4. 运行 node --test hello.test.js；
5. 最后告诉我创建了哪些文件、测试输出是什么、还有什么风险。
```

发送后观察：

- 你的请求会自动带上 v5 协议前言（` ```yuanbao ` 工具块格式）发出；
- 多步任务可能直接走一次 `run_script`：面板出现 `→ run_script ...`，随后逐条出现 `↳ 脚本步骤 ... write_file ok`、`↳ 脚本步骤 ... run_shell ok`；
- 如果模型拆成单步，则会看到 `→ write_file ...`、`← write_file ok`、`→ run_shell ...`、`← run_shell ok`；
- 元宝聊天里出现 `【工具结果】...` 消息，模型据此继续或总结；
- 最后面板显示 `结束：ok，N 步`，模型给出自然语言总结。

v5 不产生 Dashboard run 时间线（`run_start/tool_call` 那套是 `runtime` 引擎的）；验收以面板日志 + 本机文件 + 测试输出为准。

### 15.8 验收清单（逐项打勾）

在仓库根目录执行：

```powershell
Get-ChildItem E:\VibeCoding\_yba_verify
Get-Content E:\VibeCoding\_yba_verify\hello.js
Get-Content E:\VibeCoding\_yba_verify\hello.test.js
Set-Location E:\VibeCoding\_yba_verify
node --test hello.test.js
```

预期：

- `hello.js` 和 `hello.test.js` 存在；
- `node --test hello.test.js` 输出 `pass 1` / `fail 0`；
- 面板日志至少出现一次 `→ run_script`（含 `↳ 脚本步骤`）或 `→ write_file` 与 `← write_file ok`，最后是 `结束：ok，N 步`；
- 元宝聊天里最终总结明确提到 `hello.js`、`hello.test.js` 和测试通过。

四项都满足，说明「元宝自然语言 → 页面中继 → 本机文件/命令 → 结果回填 → 最终答复」全链路打通。

### 15.9 验证结束后清理

1. 在 `npm start` 窗口按 `Ctrl+C`。
2. 删除临时目录（确认里面没有你要保留的东西）：

```powershell
Remove-Item -Recurse -Force E:\VibeCoding\_yba_verify
```

3. 如需恢复旧配置：

```powershell
Copy-Item "$env:USERPROFILE\.yuanbao-local-agent\config.v3.bak.json" "$env:USERPROFILE\.yuanbao-local-agent\config.json" -Force
```

> 恢复旧配置会回到旧 token 和旧 workspaces；油猴面板里的 token 也要相应换回。

### 15.10 常见卡点

| 卡点 | 现象 | 处理 |
|---|---|---|
| 脚本没更新 | 面板仍是旧 UI，或没有 Driver 日志 | 重新执行 15.4，确认 TM 里只有一份脚本，刷新元宝 |
| token 不匹配 | Dashboard/面板 401 | 用 15.2 新 token 重新保存两处 |
| Driver 离线 | Dashboard `driver 离线` | 面板保存 token、刷新元宝、确认引擎不是 legacy |
| 启动被拒 | `NO_DRIVER` / `DRIVER_DEGRADED` | 刷新元宝；`npm run probe:page` 看选择器；确认已登录 |
| 停在 PLAN_REQUIRED | 模型没先计划 | 再发一句「先 update_plan」；或在 Dashboard 用 `bypass` 启动 |
| 计划报错后 failed | `BAD_ARGS steps[0].title 不能为空` | 已修复：`update_plan` 接受字符串 steps，且参数错误作为工具结果回传模型重试；重启 `npm start` 生效 |
| 端口占用 | `EADDRINUSE` | 关掉旧 `npm start`，或改 config 的 `port` 并同步面板端口 |
| 模型只聊天不动手 | 回复里没有 ` ```yuanbao ` 块 | 确认油猴菜单引擎是 `relay`；再发一句「请用 yuanbao 工具块调用 list_files 查看当前目录」 |
| 回复「工具块格式不合法」 | 旧版把正文/代码示例里的 `"name"` 误判，或复用 `[[TOOL]]` 旧提示 | 0.5.1 已修：v5 专用提醒 + 全角/单括号自动归一化 + 代码示例不误判；更新 Tampermonkey 脚本即可 |
| 大文件反复重读 | `read_file` 结果 2 万+ 字被截断 | 0.5.1 起大结果返回 `result_id` + 预览，模型用 `read_result` 分段取回；更新脚本即可 |
| 模型说「调不到 run_shell / bridge 没回到工具里」 | 长对话上下文被截断，或个别工具返回 NOT_FOUND 后被误判成通道断开 | 0.8.1 起每轮注入工具清单、超 45 分钟重注入完整前言，并对该说法强制纠正一次；0.8.2 起失败回填会明确"单个失败 ≠ 通道断开"，`NOT_FOUND` 提示会要求先确认路径。仍出现就点面板「继续上一次任务」或新开对话 |
| 刷新后要重新贴 token | 旧版 token 默认只存内存 | 0.8.1 起默认持久化；油猴菜单「切换 token 持久化」可关闭 |
| 运行中断后想接着跑 | `max_steps` / `run_timeout` / 桥接掉线 | 面板「继续上一次任务」会重新注入协议后续跑；超时分钟数可在油猴菜单调整 |
| 工具连续失败 | 面板连续 `← ... 失败` | 连续 5 次自动熔断；检查工作区路径、token、工具参数，修正后重发任务 |
| `SCRIPT_TIMEOUT` | run_script 超过 timeout_ms | 拆分脚本或调大 `timeout_ms`（上限 300000）；面板 `↳ 脚本步骤` 可看卡在哪一步 |
| `SCRIPT_RECURSION` | 脚本内又调 `run_script` | 把逻辑合并进当前脚本，不要嵌套 |
| `SCRIPT_SPAWN_FAILED` | 脚本进程启动失败 | 看 `npm start` 窗口；确认 Node 可执行文件与临时目录权限 |
| `HANDLE_EXPIRED` | `read_result` 找不到 `hnd_` 句柄 | 句柄只存在当前进程内且 30 分钟过期；重新运行原工具生成新句柄 |
| `WORKSPACE_BUSY` | 切换工作区被拒 | 有运行中的 run/脚本；先停止任务再切 |
| 浏览中文目录报「目录不存在」且路径乱码 | PowerShell 5.1 管道输出用 GBK，Node 按 UTF-8 解码 | 0.8.3 起选择器改为 base64(UTF-16LE) 回传路径；重启 `npm start` 生效。临时可用手动粘贴路径切换 |
| 回复被截成半句、任务 0 步就结束 | 模型长思考后首字很少，旧版文本静止 1.5s 就当成回复结束；催办时输入框又不可用 | 0.8.4 起短文本需 6s 静默、扩展生成态占位词、发送前等待输入框可用（最多 10s），发送失败会写面板日志 |
| 模型说「伪标记 / 不会照抄 [[TOOL]] / 通道不存在」 | 0.8.4 及更早的 v5 relay 在二次催办时误用了 legacy 的 `[[TOOL]]` 强制调用文案 | 0.8.6 起：协议改为"用户自建本地执行管道"表述；只执行 ` ```yuanbao ` 围栏，正文或 ` ```json ` 示例不再被执行；模型明确否认协议时解释一次即停止并提示换模型 |
| 工具被"示例"误执行 | 旧解析器会扫描正文里的裸 `{"tool":...}` | 0.8.6 起只认 ` ```yuanbao `/` ```yb ` 围栏或"整条回复就是一个 JSON"，正文夹带的示例一律忽略 |
| `BROWSE_UNAVAILABLE` | 点“浏览”没弹窗 | 当前环境无桌面/非 Windows；直接输入绝对路径 |
| 看到 `CONVERSATION_CHANGED` / Dashboard run | 说明仍在 `runtime` 引擎 | 油猴菜单「切换引擎」切回 `relay`（v5 不产生 run 时间线） |
| 面板没有 v5 日志 | 仍是旧脚本 | 重新 `npm run build` 并覆盖 Tampermonkey 脚本；版本应为 `0.8.6` |
| 测试没跑 | 只有 write_file | 看面板日志的 `← run_shell` 结果；确认工具的 exitCode/输出 |
