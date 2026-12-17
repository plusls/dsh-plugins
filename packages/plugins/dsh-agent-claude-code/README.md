# @plusls/dsh-agent-claude-code

基于 `@plusls/dsh-agent-hub` 的 Claude Code adapter。插件把本机 Claude Code CLI 接入为普通 DSH Session：Claude Code 保持原生工具、system prompt preset 与权限模式，负责本地工具执行与审批；DSH 负责 Session 日志、模型与模式选择、Checkout、分支和生命周期，并通过进程内 MCP 工具桥额外提供 DSH 工具；原生工具调用及其结果通过 Hub timeline 的 `external-harness-tool-call` 条目展示状态与摘要。

## 安装

先安装并启用 Agent Hub 插件，再安装本插件。Agent Hub 构建并导出公开类型，本插件通过 `@plusls/dsh-agent-hub` 包名导入契约类型：

```sh
dsh plugin --profile web add 'github:plusls/dsh-plugins#<commit>&path:/packages/plugins/dsh-agent-hub'
dsh plugin --profile web add 'github:plusls/dsh-plugins#<commit>&path:/packages/plugins/dsh-agent-claude-code'
```

从 Agent Hub 侧栏 Checkout 行的新建按钮创建或复用普通 DSH blank Session，再在 composer 的运行时控件把运行时切换为 Claude Code（发送首条消息前可在原生和各 harness 间切换），首条消息由 composer 发送，发送后运行时固定；也可以由对话里的 Agent 调用带初始消息的 `hub_start_agent`。Hub Session 的模型在 composer 的 Hub 选择器选择，权限模式在 composer 的权限控件选择并经 `configure` 修改；Session Panel 提供 Harness 配置与检查点回退。Hub 侧栏包含注意力队列与 Workspace → Checkout 导航：左侧只渲染 Workspace 与 Checkout，点击 Checkout 打开其当前或最近活跃 Agent，空 Checkout 复用或创建 blank Session，等待交互显示 warning 徽章；右侧 Session Panel 的 Agents section 列出当前 Checkout 的成员 Agent、状态与切换或新建入口；管理页提供原生会话导入与 Checkout 管理。开发验证运行 `pnpm check`。

## 本机 Claude Code 发现

- 默认在 `PATH`、`~/.local/bin`、`~/.claude/local`、`/usr/local/bin`、`/opt/homebrew/bin` 查找 `claude`，执行 `claude --version` 并检查版本不低于 `2.1.326`。
- 可用插件配置覆盖路径：

```yaml
- id: dsh-agent-claude-code
  config:
    executable: /path/to/claude
```

- `status()` 只检查可执行文件与版本；登录状态和 API 可用性在真正启动会话或首个 turn 时才暴露。
 - `status()` 只检查可执行文件与版本，并按 Hub status 契约始终返回 `warnings` 与 `info` 数组：可用时 `info` 给出实际发现的可执行文件写入路径和版本，不可用时给出 `diagnostic` 与空 `info`；登录状态和 API 可用性在真正启动会话或首个 turn 时才暴露。
- 插件使用官方 `@anthropic-ai/claude-agent-sdk` 驱动本机 CLI，设置 `pathToClaudeCodeExecutable`，不会改用 SDK 自带的平台二进制。
- 环境继承父进程环境并设置 `CLAUDE_CODE_ENTRYPOINT=cli` 与 `CLAUDE_CODE_ENTRYPOINT_ON_REQUESTS=cli`：本机 claude 包装器和网关通常只接受 Claude Code CLI 客户端，而 SDK 默认标记为 `sdk-ts`。已经显式设置这些变量时保留原值。
- 主会话按 Claude Code 原生形态加载 `user`、`project`、`local` 设置源与 CLAUDE.md、项目 hooks/skills 以及这些配置里的 MCP server；DSH 工具另外通过进程内 SDK MCP server `dsh` 挂载，工具名前缀为 `mcp__dsh__`。

## 能力映射

- 契约类型从 `@plusls/dsh-agent-hub` 包根导入；Hub 构建 `lib/index.d.ts`，adapter 不引用 Hub 源码路径。
- system prompt 直接使用 Claude Code 的 `claude_code` preset，不再追加 Hub 组装的完整 DSH system prompt，避免与 Claude Code 自带提示重复以及工具说明与 `mcp__dsh__*` 命名不一致；resume 时设置 `snapshot: false`。DSH 工具说明通过进程内 MCP server（server 名 `dsh`，工具名前缀 `mcp__dsh__`）的工具 description/schema 提供，跨 harness 共享的 DSH skill 与统一命名约定由 Hub 负责提供并在其文档中说明。Hub 在 turn 中途通过 inject 输入发送的 runtime context 或 system prompt 变化仍会作为消息送入会话，其中不应包含对完整 DSH system prompt 的注入。
- 模型目录来自 live 会话的 `initializationResult().models`；模型切换走 `Query.setModel()`，reasoning effort 走 `applyFlagSettings({ effortLevel })`。默认选中 `default` 别名，其余模型通过 composer 的 Hub 模型选择器或 Session Panel 选择。
- 实现 `describeCatalog`：按请求的 cwd、mode、model、reasoningEffort 启动一个短命 SDK query 读取初始化模型目录，使用隔离选项且 `persistSession: false`，不创建原生会话，遵守 AbortSignal 并在 finally 关闭；返回空命令和 skill 目录，只用于创建前选择与校验。Hub 组装首个 system prompt 前会用请求模型或该查询的默认模型解析 `{{model}}`，因此 standard 等 preset 可以正常启动。正式 Session 打开后的 `describe()` 仍是权威目录。
- 权限模式直接使用 Claude Code 原生 `permissionMode`：`default`、`acceptEdits`、`plan`、`dontAsk`、`auto`，不提供 `bypassPermissions`；adapter 声明 `modes` 能力，Hub 的 composer 权限控件读取 adapter `catalog.modes` 并通过 `configure` 调用 `setPermissionMode()`。配置状态始终上报解析后的具体 `mode` id，Hub 启动配置的 `mode: null` 与 `configure({ mode: null })` 都解析为 Claude Code `default` 模式。
- `canUseTool` 把 Claude Code 需要宿主决定的权限请求桥接到 Hub 交互：通用工具发 `kind: 'permission'`（Allow/Deny，Hub 写 approval 审计并遵守 Session approval policy）；`AskUserQuestion` 发 `kind: 'questions'` 并按问题文本回填 `updatedInput.answers`；`ExitPlanMode` 发 `kind: 'plan'`，批准后切换到 `acceptEdits` 并发送 `config` 事件。拒绝、取消、错误与缺少回答者都返回 deny（fail closed）。Hub permission 响应没有 `updatedPermissions`，SDK 的 `suggestions` 暂不持久化。
- 工具保持 Claude Code 原生形态：`tools: { type: 'preset', preset: 'claude_code' }` 启用默认内置工具（Bash、Read、Edit、Write、Grep、Glob、AskUserQuestion、ExitPlanMode 等），并用 `disallowedTools` 禁用原生子代理创建与控制工具 `Agent`、`Workflow`、`ListAgents`、`SendMessage`、`SubagentHandback`（旧名如 `Task` 由 SDK 别名映射）。原生工具由 Claude Code 自己执行、审批和记录；翻译层只把 `mcp__dsh__*` 的 `tool_use` 翻译成 DSH tool-call，其余原生工具调用及其 tool_result 按 Hub 契约通过 timeline 事件写 Hub 标准 `external-harness-tool-call` 条目：发现 tool_use 时写 `running`，收到 tool_result 时更新为 `completed` 或 `failed` 并附最多 160 字符的空白压缩摘要；未收到结果的调用在 turn 结束标 `failed`，turn 取消标 `cancelled`。历史重放消息和子代理消息不写 timeline，原始输入输出仍只保存在原生 transcript。
- DSH 工具通过 Hub 的进程内 `launch.tools` 接入：adapter 用官方 MCP SDK 构造进程内 MCP Server，把 `listTools()` 返回的 JSON Schema 原样暴露为 `mcp__dsh__<name>`；每次 followup 前刷新目录，变化时发送 `tools/list_changed`。MCP 调用通过 `_meta` 的 `claudecode/toolUseId` 取回原生 tool_use id 调用 `launch.tools.callTool()`，使 assistant tool-call、DSH tool/call 与 tool/result 共用同一 callId；Hub 会等待当前 turn 对该 callId 的声明，名称不符、重复调用、turn 结束或取消都会明确失败。Hub 在 step 切换的 `prepareStep` 期间会以 `harness tool call arrived outside an active step` 或 `outside an open step` 拒绝提前到达的 MCP 工具请求，bridge 对这两个发生在执行前的瞬态错误做有界短暂重试（默认最多 50 次、间隔 20ms，遵守 abort），其余错误立即返回。
- 工具结果内容支持 text、image、file：image 通过 `launch.attachments.readImage()` 转 base64，file 通过 `readFile()` 转嵌入式 resource blob。
- 输入支持 text 和 image：image 通过 `launch.attachments.readImage()` 取得字节并转换为 Anthropic image block。file 输入暂未接入，capability 里不声明。
- Hub 为每个 turn 生成 `turnId`；assistant、assistant-delta、turn-end 事件都复制同一 turnId，活动 turn 之外或旧 turn 的迟到事件直接丢弃。
- 流式文本和 reasoning 增量映射为 assistant-delta；完整 assistant 消息、usage、模型和 tool-call 块映射为 DSH assistant 消息。Claude Code SDK 会把同一条 API 响应按 content block 拆成多条共享 `message.id` 的 assistant 消息，adapter 按 `message.id` 合并成一条 DSH assistant 事件后提交：遇到 DSH tool-call 块立即提交，纯文本在消息 id 切换、result 或 turn 失败前提交，空 text/thinking 块丢弃，避免 Hub 为同一响应的每个块推进 step。不带 tool-call 的合并消息 uuid 记为 revert checkpoint。
- 取消协议：interrupt 只中断当前原生 turn 并等待 SDK 收尾；收尾前的部分 assistant 内容标记 `interrupted: true` 上报，随后发送 `turn-end aborted`，interrupt Promise 在原生 settle 后完成。新输入在旧 turn 结束前进入 Hub inbox。
- followup 启动新 turn；steer 以 `priority: next` 送入当前 live 会话；inject 用 `shouldQuery: false` 附带到下一次用户消息。
- 持久化句柄是 `{ version: 1, data: { sessionId } }`，保存原生 UUID。create 写入新句柄；resume/import 从句柄恢复；fork 使用父句柄 `resume + forkSession + 新 sessionId` 写入子句柄；revert 使用带 token 的独立 origin，额外传 `resumeSessionAt` 到 assistant uuid。
- 支持原生会话 `listSessions` 和按文本消息构造历史的 `readHistory`，因此 Hub 管理页可以导入本机 Claude Code 会话。
- `timeline` capability 开启，用于上报 Hub 标准 `external-harness-tool-call` 条目，不发送 adapter 私有 timeline 条目。不支持的能力在 `describe()` 里明确关闭：commands、skills、archive、outputSchema；inputs 为 text 与 image。

## 限制

- 文件输入不支持；Hub 已提供附件字节读取器，当前 adapter 只把 image 转成 Claude Code 输入块，file 会明确报错。
- Claude Code 原生工具调用不在 DSH Session 写 tool/call 与 tool/result 事件，只通过 Hub timeline 的 `external-harness-tool-call` 记录 callId、工具名、状态和短摘要；原始输入输出不进入 DSH Session 日志或搜索，完整过程保存在 Claude Code 原生 transcript。
- 禁用的是 Claude Code 自带子代理工具；Hub 的 Session preset 决定经 MCP 暴露哪些 DSH 工具，如果 DSH 工具目录本身包含 subagent 原语，adapter 不会自动过滤它（目前 ptc preset 只暴露 `run_code` 等入口，内层工具由 DSH 控制）。
- SDK 的 MCP elicitation 与单独的用户对话框回调未接入，保持 SDK 默认行为。
- Claude Code 内部事件（compact、task notification、status 等）不映射到 Hub timeline，完整细节仍在 Claude Code 原生 transcript。
- fork 从父原生会话创建完整上下文的新原生会话，DSH 侧前缀由 Hub 复制到最后一个 completed turn；revert 使用 assistant checkpoint token 通过 `resumeSessionAt` 恢复原生状态。两者都依赖 Claude Agent SDK 的 resume/forkSession/resumeSessionAt 行为。
- describeCatalog 每次查询都会启动一个 Claude Code 进程做 SDK 初始化，开销接近一次会话启动；命令与 skill 目录始终为空。
- 保持原生形态后 Claude Code 自己的 EnterWorktree、ExitWorktree、Bash 和文件工具由 Claude Code 执行；Hub 对 `enter_worktree`、`exit_worktree` 的隐藏与拒绝只作用于经 MCP 的 DSH 工具，不约束 Claude Code 原生工具，原生工具的工作目录初始为 Checkout 路径并受 Claude Code 自身权限模式管理。
- 主会话现在会加载 user/project/local Claude 设置、CLAUDE.md、hooks、skills 和配置中的 MCP server，不再被 adapter 隔离或禁用。
- blank Hub Session 在创建时就会打开 Claude Code 会话进程并完成目录查询与 system prompt 组装，即使首条消息还没发送；Session 被归档或释放时进程随之释放。
- Auto review 权限预设与 Hub Session 不兼容：Auto review 依赖 DSH 原生 `request/header` 事件，Hub Session 没有这个事件；当前 DSH 原语经 MCP 调用时会被 Auto review 拒绝，Claude Code 原生工具不受影响。另外 Hub Session 的 DSH approval policy 为 `never` 时 Hub permission 交互会直接拒绝 adapter 权限请求；详见 [docs/FRAMEWORK-ISSUES.md](docs/FRAMEWORK-ISSUES.md) 第 1 条与第 5 条。
- Hub 只在插件加载时扫描并补建 Checkout 归属；加载后新建的普通 DSH Session 没有 Checkout，从这样的 Session 调用 `hub_start_agent` 时需要显式提供 checkoutId 或 cwd，或者先重新加载 Hub。扫描时已归档的 Session 也会得到 Checkout，但该 Checkout 直接标记为 archived，侧栏不会显示。

## 开发与测试

```sh
pnpm --filter @plusls/dsh-agent-hub run build
pnpm --filter @plusls/dsh-agent-claude-code run typecheck
pnpm exec vitest run packages/plugins/dsh-agent-claude-code/tests
```

测试默认不调用真实 Claude API。真实 CLI 冒烟测试会启动最小 Hub 环境、读取真实模型目录，自动应答 Hub 权限询问，并让 Claude Code 经过进程内 MCP 工具桥执行 DSH 的 `smoke_echo` 工具。本地网关偶发拒绝 Claude Code 客户端，遇到时重试：

```sh
CLAUDE_CODE_LIVE_TEST=1 pnpm exec vitest run packages/plugins/dsh-agent-claude-code/tests/live.test.ts
```

## 框架问题

接入过程中发现的 Agent Hub 框架缺口与改进点在 [docs/FRAMEWORK-ISSUES.md](docs/FRAMEWORK-ISSUES.md)。本插件没有修改 Agent Hub 或其他现有插件。