# 验证记录

本文件只记录**可复现的命令与结果**，不写主观结论。最近一次全量验证：2026-12-05。

## 1. 构建

```powershell
npm run build
```

产物：`userscript/dist/yuanbao-local-agent.user.js`，147,222 字节，sha256 `a6958968a57b…`（v0.8.0，relay + run_script + Guardrail + 面板工作区切换）。

构建脚本内置断言：首行元数据、`@version` 与 package.json 一致、含 `@sandbox raw`、无裸 ESM/require、`GM_*` 集合 ⊆ `@grant`。

## 2. 测试

```powershell
node --test "test/**/*.test.js"
# tests 192  pass 192  fail 0
```

| 套件 | 覆盖 |
|---|---|
| `test/tools/*` | 11 个 v3 工具、docx/pdf、GBK/BOM、`apply_patch` 多文件/零写入/dry-run、`git` 危险 flag、`web_fetch` SSRF 清单、`read_result` 分页、`update_plan` 规范化、`memory`/`skill`、快照索引跨重启 |
| `test/server/*` | 路径攻击、审批状态机、HTTP 鉴权/限流/幂等、Driver attach/next/control/ack、Agent start/state、Dashboard CSP/鉴权、run 绑定、`run_script` 多步/超时/guarded 审批/policy/递归/进度/去重/取消、Guardrail 截断/图片落盘/句柄分页/tool annotations、工作区切换持久化/去重/guarded 拒绝/运行中保护/无 GUI 浏览 |
| `test/runtime/*` | Orchestrator plan→write→final、stop 中途取消、跨重启 rewind（write/delete/move）、ask_user、handover、approve-plan、preTool/postTool hooks、plan 模式零写入 |
| `test/security/*` | v3 安全 + v4 plan 门禁、nonce 剥离、YBA 信封、密钥脱敏 |
| `test/userscript/*` | 协议解析 + 200 例 fuzz、v5 relay（```yuanbao 解析/全角括号修复/大结果 spool/5 次失败熔断）、legacy controller、DOM 信封锚点、构建产物、选择器快照 |
| `test/e2e/*` | legacy 两轮/接管/拒绝/虚拟列表/realish；Runtime 两轮工具 + 长生成 stop；严格 CSP + 真 Quill |

## 3. 本地服务冒烟

```powershell
$env:YBA_HOME="<临时目录>"
node bridge/cli.js init
node bridge/cli.js smoke
# OK health / health 需要 token / 无 token 被拒 401 / tools 20 / list_files 正例 / guarded 越界被拒
# SMOKE PASS
```

## 4. 自检

```powershell
$env:YBA_HOME="<临时目录>"
node bridge/cli.js probe
# OK 配置文件 / 配置版本 v4 / 权限模式 full / ripgrep / 工具数量 20 (v4.1)
```

## 5. 真实元宝页面（未登录）冒烟

```powershell
npm run smoke:page
```

- 输入框 `#search-bar .ql-editor`、发送键 `#yuanbao-send-btn`、新建对话 `.yb-new-chat-entry__item` 命中；
- 捕获钩子安装成功；
- 无本脚本抛出的错误。

## 5.1 线上页面 Driver attach 冒烟（无需登录）

```powershell
npm run smoke:driver
```

结果（`ok: true`）：

| 检查项 | 结果 |
|---|---|
| 脚本加载 | true |
| Driver attach | true（`driverId` 已注册） |
| Runtime 侧状态 | `active` |
| 选择器 | input 1 / send 1 / newChat 1；bubble 0（未登录新会话，属预期） |
| `new_chat` 命令 | true（点击真实页面「New Chat」并 ack） |
| 脚本错误 | 无 |

这证明 v4 油猴 Driver 能在真实 `yuanbao.tencent.com` 页面上通过 GM_xmlhttpRequest 连接本机 Runtime，并完成 attach/heartbeat。

登录态仍需用户手动验证：发送消息 → DOM 抓取 → Runtime 工具执行 → 结果回填 → 继续推理。

## 6. 2026-12-04 登录态实测（历史）

- 面板、输入框、发送键、气泡选择器全部命中。
- 元宝聊天流不在页面主世界，`captureMode` 恒为 `unknown`；线上以 DOM 为主通道。
- 已据此改造 DOM 抽取（锚点法）、完成判定（停止按钮 + 占位过滤 + 静默防抖）与虚拟列表 E2E。

## 7. 尚未验证 / 已知边界

- v5 relay 真实登录态全链路（2026-12-05 新增；单元测试只覆盖解析/回填/熔断，页面发送仍需用户实测）。
- 真实登录态下 v4 Runtime 全链路（2026-12-05 首次实测已暴露并修复 `CONVERSATION_CHANGED` 误判与 `update_plan` 参数问题；现为可选引擎）。
- 真实页面的 `new_chat` 选择器与超长会话交接。
- `web_fetch` 公网抓取（测试只覆盖 SSRF 拒绝路径）。
- `memory` / `skill` 已实现固定路径/只读语义；并行子代理 / Hooks / MCP（非目标）。

## 8. 当前构建

- 版本 `0.8.0`
- 产物 `userscript/dist/yuanbao-local-agent.user.js`
- 体积 147,222 字节，sha256 `a6958968a57b…`
- 默认引擎 `relay`（v5 页面直连中继）；`runtime`（v4）与 `legacy`（v3）可选。
- 工具 20 个（含 `run_script`）；`/exec`/`/executions` 出口统一 Guardrail；`/tools` 暴露四个 annotations；面板支持工作区下拉、路径输入、Windows 文件夹选择器，并写回默认工作区与收藏。
