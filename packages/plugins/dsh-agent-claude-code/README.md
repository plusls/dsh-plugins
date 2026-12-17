# @plusls/dsh-agent-claude-code

基于 `@plusls/dsh-agent-hub` 的 Claude Code adapter。插件面向 DSH 0.3.0-rc.1（`engines.dsh` 为 `^0.3.0-0`，与 Hub 使用相同的 cordis ~4.2.0、dsh-brand ^0.3.0-0 与 schemastery ^3.20.0），把本机 Claude Code CLI 接入为普通 DSH Session：Claude Code 保持原生工具、system prompt preset 与权限模式，负责本地工具执行与审批；DSH 负责 Session 日志、模型与模式选择、Checkout、分支和生命周期，并通过进程内 MCP 工具桥与 Hub 共享 `dsh` skill 提供 DSH 侧能力；原生工具调用及其结果通过 Hub 的 `externalTools` 契约以 `external-tool-call`/`external-tool-result` 事件写入统一 timeline 插件记录，并渲染在会话主线。

## 安装

先安装并启用 Agent Hub 插件，再安装本插件。Agent Hub 构建并导出公开类型、MCP 命名常量、共享 skill 读取函数与 `skills/dsh/SKILL.md`，本插件把 `@plusls/dsh-agent-hub` 作为运行时 peer 依赖，通过包名导入契约类型与约定常量：

```sh
dsh plugin --profile web add 'github:plusls/dsh-plugins#<commit>&path:/packages/plugins/dsh-agent-hub'
dsh plugin --profile web add 'github:plusls/dsh-plugins#<commit>&path:/packages/plugins/dsh-agent-claude-code'
```

从 Agent Hub 的 Workspace 行、Checkout 行、右键菜单或右侧面板新建入口先选择运行时，确认后直接创建 Claude Code 的真实空白 Session 并进入 composer；选择或取消不创建会话，运行时创建后固定，不支持发送首条消息前切换。首条消息由 composer 发送，发送后在 composer 右侧显示当前运行时的只读标识；也可以由对话里的 Agent 调用带初始消息的 `hub_start_agent`（runtime 为 `{ kind: 'adapter', adapterId }` 或 `{ kind: 'dsh' }` 判别联合）。Hub Session 的模型与推理强度在 composer 的同一个 Hub 模型 chip 中按分组菜单选择，切换模型或推理强度都调用 `selectModel({ model, reasoningEffort })`；权限模式在 composer 的权限控件选择并经 `configure` 修改。右侧 Session Panel 的 Harness section 只保留 adapter 标识与状态和刷新按钮，模型、推理强度、模式、providerOptions 控件和检查点回退列表都已从 Session Panel 移除；providerOptions 由 adapter 的 `providerOptionsSchema` 描述；conversation revert 改为 Hub Session 用户消息和模型输出消息底部官方操作栏里的回退按钮，按 messageId 定位并创建子 Session，HTTP revert action 与 `hub_revert_agent` 管理工具同样接受 messageId，只有 adapter 声明 `revertConversation` 且消息已有恢复点时显示；普通原生会话保留官方 rewind。Hub 侧栏包含注意力队列与 Workspace → Checkout 导航：左侧只渲染 Workspace 与 Checkout，点击 Checkout 打开其当前或最近活跃 Agent，空 Checkout 复用或创建 blank Session；Workspace 行保留等待、运行、未读与失败计数，其新建按钮通过 `beginPendingCheckout` 在项目 Workspace 创建或复用 blank 原生 Session 并打开新会话 Hero（不提供路径输入，标题与“跟随会话标题”字段显示在 composer 底部 dock 并于首条消息发送时保存，首轮 turn/start 时按当前工作目录登记 local 或 worktree Checkout，复用 Forge 工作树创建流程；待创建 Checkout 的 Hero 保留 Forge 工作树开关，已有 Checkout 下的新会话隐藏该开关）；侧栏标题栏提供新增项目按钮，通过 `directory.browser` Factory 复用原生目录选择流程并调用 `workspaces.create` 登记 Workspace，随后打开该 Workspace 的空白新会话（首轮 turn/start 才自动登记 Checkout）；Hero 工作区控件对普通会话委托原生 `workspace.picker` Factory，对待创建 Checkout 或已绑定 Checkout 的会话显示锁定的“项目 / Checkout”只读标签并隐藏原生选择器；Checkout 行相对 Workspace 缩进，行首状态槽按等待、运行中、未读绿点与失败红点独立计数（有运行成员时始终显示旋转指示器），随后是区别于文件夹的分支检查点图标与标题，路径放在 title 提示，标题为 null 时跟随首个成员 Session；已归档 Checkout 默认隐藏，可从侧栏标题栏切换到归档列表并点击确认取消归档；首会话归档按 Checkout 归档语义处理且首会话最后归档；取消归档不重建已被 DSH worktree 收回的目录，目录仍存在则继续在原 worktree 工作，缺失时下一次 ensure 退回 header.cwd 项目目录并写 `workspace-root/change`；归档 Checkout 会按批次级联归档未归档成员 Session，存在活动成员或 worktree Checkout 时先弹出确认弹窗（可停止活动后归档），取消归档只恢复该批次中仍处于归档状态的成员；Hub 包装 `workspaceRegistry.archiveSession` 覆盖 DSH 原生 Session 菜单与快捷键，归档首会话时按 Checkout 归档语义先归档其余未归档成员、最后归档首会话并标记整个 Checkout 归档，取消归档不重建已被 DSH worktree 清理的目录（目录缺失时退回项目目录并记录 `workspace-root/change`）。右侧 Session Panel 的 Agents section 列出当前 Checkout 的成员 Agent、状态、计数、折叠、详情卡、右键菜单与切换或新建入口，成员会话目录优先显示 DSH workingDirectory 投影而非 header.cwd，成员行与悬停卡片同时显示外部 Hub 会话的 adapter 与未启动冷状态，侧栏注意力队列同样补充 adapter 信息；右侧成员行与侧栏注意力队列行的右键菜单改用原生 session 目标，权限检查、快捷键提示、重命名与归档弹窗由原生 ui-workspace 提供，不再由 Hub 自绘重复的会话菜单，行与菜单按钮保留共享的菜单打开态高亮与悬停卡片抑制；Checkout 概览行补齐共享菜单 opener、菜单按钮与打开态高亮，Checkout 行右键菜单提供新建会话、重命名对话框、复制路径、归档或取消归档；工作区分组行新增右键菜单、行尾菜单按钮以及重命名、删除弹窗；Hub Session 的原生 fork 入口经 Host 校验 adapter fork 能力后走 adapter 原生 fork，以同一 Checkout 创建不带初始消息的子 Hub Session，普通 Session 的原生 fork 也归属源 Checkout。管理页采用原生一级页面布局，只保留 adapter 状态与 warnings、显式刷新 adapter 状态的按钮、原生会话导入，以及 Checkout 与已归档 Checkout 过滤列表（仅对已归档 Checkout 提供取消归档）；adapter 状态由 Hub 缓存并由刷新按钮通过显式刷新 action 更新；管理页不再提供新建 Checkout、标题自动标签与归档按钮，Checkout 新建与归档入口统一在侧栏；改名只通过 Checkout 右键或重命名弹窗。Hub 工具面已重构为 hub_list_adapters/hub_inspect_adapter、支持冷会话与分页过滤的 hub_list_agents、hub_list_checkouts、hub_session_activity 和精简后的 hub_session_state；hub_send_message 可自动恢复 cold 会话并以调用方运行时身份作为 agent-message source，hub_configure_agent 支持标题与运行配置修改及冷会话自动恢复；hub_start_agent 通过 runtime 判别联合选择创建 adapter 会话或绑定 Checkout 的原生 dsh 会话，Hub 从 SQLite 会话记录推导 dsh/adapter 运行时并统一分流生命周期、管理工具、归档与桥接；管理工具同时覆盖绑定 Checkout 的原生 DSH 会话（列表返回 adapterId 为 null，状态、活动、发送、配置与取消按 DSH 原生接口处理，配置的 mode 映射 DSH 权限预设并拒绝 providerOptions，hub_revert_agent 仍只支持 adapter 会话）。HubState 由插件级共享 store 维护，Host 通过 `/api/agent-hub/events` SSE 推送 adapter、agent、state 与 Session 归档变化，浏览器同时监听同页动作广播、焦点与可见性恢复及网络恢复，刷新请求按 60ms 窗口合并且在请求在途时最多登记一次重跑；Hub 客户端运行时复用 `@deepseek-ai/dsh-client-ui-primitives/client` 的 Modal、Menu、Button、Input、Checkbox、Tag、SegmentedTabs、HoverCard、StateDot、writeClipboard、relativeTime 与图标，成员行悬停详情通过原生 `conversation.session.panel.details` Factory 渲染，不运行时导入其他 client feature 包的值。开发验证运行 `pnpm check`。

## 本机 Claude Code 发现

- 默认在 `PATH`、`~/.local/bin`、`~/.claude/local`、`/usr/local/bin`、`/opt/homebrew/bin` 查找 `claude`，执行 `claude --version` 并检查版本不低于 `2.1.326`。
- 实例由插件配置显式添加，键名是实例 id；没有配置任何实例时插件不注册 adapter，Hub 运行时选择器里不会出现 Claude Code。旧版顶层 `executable` 配置不再读取；已有 `claude-code` 会话需要添加 id 为 `claude-code` 的实例才能恢复。
- 配置示例：

```yaml
- id: dsh-agent-claude-code
  config:
    instances:
      claude-code:
        displayName: Claude Code
        executable: /path/to/claude
        configDir: null
        env:
          ANTHROPIC_BASE_URL: http://127.0.0.1:37123/claude/_aio/provider/1
        defaultModel: null
        defaultMode: default
        defaultReasoningEffort: null
      claude-ds:
        displayName: Claude Code (DS)
        executable: null
        configDir: /home/plusls/.claude-ds
        env: {}
        defaultModel: null
        defaultMode: auto
        defaultReasoningEffort: high
```

- 每个实例的 `executable` 为 `null` 时自动发现，`configDir` 为 `null` 时沿用 Claude Code 默认配置目录；非 `null` 时必须是显式路径，空字符串会被配置校验拒绝。`env` 没有覆盖时为空对象，键名只接受标准环境变量名，并拒绝 `TOKEN`、`SECRET`、`PASSWORD`、`API_KEY`、`PRIVATE_KEY` 等认证或密钥类变量名，这类值应通过宿主环境或 Claude Code 设置提供；`configDir` 也不能与 `env.CLAUDE_CONFIG_DIR` 同时配置。`defaultModel` 与 `defaultReasoningEffort` 的 `null` 分别表示使用模型目录默认模型和跟随模型默认推理强度；`defaultMode` 取值为 `default`、`acceptEdits`、`plan`、`dontAsk`、`auto`。
- 实例 id 只允许以小写字母开头，并包含小写字母、数字和连字符；实例创建后 id 不可修改。所有实例都注册为 `type = 'claude-code'`、`id = 实例 id` 的独立 adapter，Hub 模型路由为 `agent-hub:<实例 id>`。
- `status()` 按 Hub status 契约始终返回 `warnings` 与 `info` 数组，检查实例实际发现的可执行文件与版本，并在 `info` 中展示可执行文件路径、版本、配置目录、默认模型和默认权限模式；不可用时给出 `diagnostic` 与空 `info`；登录状态和 API 可用性在真正启动会话或首个 turn 时才暴露。
- 插件提供 `./client` 设置页，在 DSH 设置页和插件管理页的行详情中新增、编辑、删除实例；环境变量在设置页用 JSON 对象编辑。删除实例、修改显示名，或修改 `configDir`/`CLAUDE_CONFIG_DIR` 导致会话列表与历史能力变化时会重新注册该实例 adapter，Hub 会释放该实例正在运行的会话，设置页保存前会提示确认；其余字段变更原地生效于新会话和目录查询并刷新 Hub 状态缓存，运行中的会话保持原进程。
- 插件使用官方 `@anthropic-ai/claude-agent-sdk` 驱动本机 CLI，设置 `pathToClaudeCodeExecutable`，不会改用 SDK 自带的平台二进制。
- 各实例继承父进程环境，再应用实例的 `env` 与 `configDir`（注入 `CLAUDE_CONFIG_DIR`），并设置 `CLAUDE_CODE_ENTRYPOINT=cli` 与 `CLAUDE_CODE_ENTRYPOINT_ON_REQUESTS=cli`：本机 claude 包装器和网关通常只接受 Claude Code CLI 客户端，而 SDK 默认标记为 `sdk-ts`。已经显式设置这些变量时保留原值。
- 主会话按 Claude Code 原生形态加载 `user`、`project`、`local` 设置源与 CLAUDE.md、项目 hooks/skills 以及这些配置里的 MCP server；DSH 工具另外通过进程内 SDK MCP server `dsh` 挂载，工具名前缀为 `mcp__dsh__`，并挂载 Hub 拥有的共享 `dsh` skill。

## 能力映射

- 契约类型、MCP 命名常量（`HARNESS_MCP_SERVER_NAME`、`HARNESS_MCP_TOOL_PREFIX`、`harnessMcpToolName`）与共享 skill 读取函数 `readSharedSkill()` 从 `@plusls/dsh-agent-hub` 包根导入；Hub 包根只导出共享契约、skill、插件入口和窄化的 `AgentHubService` 接口，构建 `lib/index.d.ts`，adapter 不引用 Hub 源码路径。build 将 `@plusls/dsh-agent-hub` 作为外部运行时 peer 依赖，不内联 Hub 实现。
- adapter 实现类型 `type` 固定为 `claude-code`；插件为配置里的每个显式实例注册独立 adapter，adapter id 为实例 id，显示名来自实例 `displayName`。空配置不注册任何实例。
- system prompt 直接使用 Claude Code 的 `claude_code` preset，不追加 Hub 组装的完整 DSH system prompt，避免与 Claude Code 自带提示重复以及工具说明与 `mcp__dsh__*` 命名不一致；resume 时设置 `snapshot: false`。DSH 工具说明通过进程内 MCP server（server 名 `dsh`，工具名前缀 `mcp__dsh__<name>`）的工具 description/schema 提供。
- Hub 拥有唯一的跨外部 harness 共享 `dsh` skill（`packages/plugins/dsh-agent-hub/skills/dsh/SKILL.md`）：adapter 在打开会话时调用 `readSharedSkill()` 读取它，写入一个会话专属临时 Claude Code local plugin 目录（`.claude-plugin/plugin.json` 与按 skill 名存放的 `skills/<name>/SKILL.md`），通过 SDK 的 `plugins: [{ type: 'local', path }]` 以 `--plugin-dir` 挂载给 Claude Code，初始化失败或 session dispose 时删除该临时目录。adapter 不改写共享 skill 内容、不写入用户 `~/.claude`，也不自己另写一份 DSH 说明；Claude Code 内显示为 `dsh-agent-hub:dsh` 并带 `dsh` 别名。
- Hub 的 `dispatchRuntimeUpdates` 在 turn 中途只把变化的 runtime context 快照通过带 turnId 的 inject 输入发送，消息 source 标记为 `agent-hub-context`（`form: 'snapshot'` 与 `sections`），不再中途注入完整 system prompt。
- 模型目录来自 live 会话的 `initializationResult().models`；模型切换走 `Query.setModel()`，reasoning effort 走 `applyFlagSettings({ effortLevel })`。新会话的模型按 Hub launch 显式选择、实例 `defaultModel`、模型目录默认模型（优先 `default` 别名，否则首个模型）的顺序解析；推理强度同理，实例 `defaultReasoningEffort` 为 `null` 时不指定，且只在所选模型支持该档位时应用，Hub 显式请求不支持的档位仍会报错。模型与推理强度都通过 composer 的 Hub 模型 chip 调用 `selectModel`（优先目标模型的 defaultReasoningEffort），Session Panel 不再提供这些控件。
- 实现 `describeCatalog`：按请求的 cwd、mode、model、reasoningEffort 启动一个短命 SDK query 读取初始化模型目录，使用该实例的环境与默认值，请求未指定 model、reasoningEffort、mode 时使用实例默认值并校验模型目录，使用隔离选项且 `persistSession: false`，不创建原生会话，遵守 AbortSignal 并在 finally 关闭；返回空命令和 skill 目录、模型和模式目录，以及 `providerOptionsSchema`（空对象 schema，因为 Claude Code adapter 不接受 providerOptions）。目录结果只用于创建前选择与校验。Hub 组装首个 system prompt 前会用请求模型或该查询的默认模型解析 `{{model}}`，因此 standard 等 preset 可以正常启动。正式 Session 打开后的 `describe()` 仍是权威目录。
- `describeCatalog` 与 Session `describe()` 返回的 catalog 使用 Hub 新契约的 `providerOptionsSchema` 字段，移除旧的 `catalog.controls`；传入或配置非空 providerOptions 时 adapter 仍明确拒绝。
- 权限模式直接使用 Claude Code 原生 `permissionMode`：`default`、`acceptEdits`、`plan`、`dontAsk`、`auto`，不提供 `bypassPermissions`；adapter 声明 `modes` 能力，Hub 的 composer 权限控件读取 adapter `catalog.modes` 并通过 `configure` 调用 `setPermissionMode()`。Hub 启动配置的 `mode: null` 与 `configure({ mode: null })` 都会使用实例 `defaultMode`，adapter 在 `describeCatalog()` 与 `describe()` 中始终上报解析后的具体模式 id；`reasoningEffort` 为 `null` 表示未指定推理强度。
- Hub 在 announce 之前显式写入 Hub Session 的 DSH 全通权限事件（`permission/preset` 与 `sandbox/mode` 为 `danger-full-access`、`approval/policy` 为 `never`），`dsh-auto-review-default` 尊重创建方显式权限并跳过；恢复旧 Hub Session 时会把非全通权限纠正为全通。经 MCP 桥调用的 DSH 工具不经过 DSH approval 与 auto-review；Claude Code 原生工具的权限完全由 adapter 的 Claude Code 权限模式决定，需要询问用户时走下面的 Hub permission 交互通道。
- `canUseTool` 把 Claude Code 需要宿主决定的权限请求桥接到 Hub 交互：通用工具发 `kind: 'permission'`（Allow/Deny，Hub 写 approval/asked 与 approval/decided 审计事件，不读取也不受 DSH Session approval policy 影响）；`AskUserQuestion` 发 `kind: 'questions'` 并按问题文本回填 `updatedInput.answers`；`ExitPlanMode` 发 `kind: 'plan'`，批准后切换到 `acceptEdits` 并发送 `config` 事件。Hub 交互不要求存在打开的 turn，后台或 turn 之间到达的请求也可以向用户询问，请求信号与 adapter signal 及会话生命周期信号合并，取消或 dispose 时中止等待；Hub 权限响应中 `allowed-once` 携带非空 `actionId` 与可空 `updatedInput`，`rejected` 的 `actionId`、`reason` 可为 `null`，`cancelled` 与 `unavailable` 不再带 `reason`，plan 驳回的 `feedback` 可为 `null`；adapter 对非空 reason 原样透传，否则使用默认拒绝文案，拒绝、取消、错误与缺少回答者都返回 deny（fail closed）。`canUseTool` 读取 SDK 的 `options.suggestions`（`PermissionUpdate[]`）：在未设置 `suppressAlwaysAllowRule` 且建议非空时，额外提供一个带 destination 提示的 `Always allow` 类 action（如 `Always allow this session`、`Always allow in this project`，混合 destination 回退为 `Always allow`），Hub 返回选中 `actionId` 后 adapter 将完整建议数组作为 `updatedPermissions` 返回给 SDK，并设置 `decisionClassification` 为 `user_permanent`（单次允许为 `user_temporary`）；规则持久化、会话级记忆与后续跳过询问由 Claude Code 自己完成。
- 工具保持 Claude Code 原生形态：`tools: { type: 'preset', preset: 'claude_code' }` 启用默认内置工具（Bash、Read、Edit、Write、Grep、Glob、AskUserQuestion、ExitPlanMode 等），并用 `disallowedTools` 禁用原生子代理创建与控制工具 `Agent`、`Workflow`、`ListAgents`、`SendMessage`、`SubagentHandback`（旧名如 `Task` 由 SDK 别名映射）。原生工具由 Claude Code 自己执行、审批和记录；翻译层只把 `mcp__dsh__*` 的 `tool_use` 翻译成 DSH tool-call，其余原生工具调用及其 tool_result 按 Hub 契约发送 `external-tool-call` 与 `external-tool-result` 事件：调用携带 `id`、`name`、标准 `kind`/`kindVersion` 与固定 `data`（Bash→shell、Read→read、Write→write、Edit→edit_replace、Glob→file_search、Grep→content_search、WebSearch→web_search、WebFetch→fetch，TodoWrite、Agent 及其他 MCP/未知工具或不完整参数使用 `adapter_custom`、`adapterCustomKindVersion: 1` 与原始参数副本）；结果按 `completed`、`failed`、`cancelled` 携带同 id、kind 与版本、完整文本输出或错误信息，以及结果侧 data（shell 在正常完成时上报 exitCode 0，失败时从 Claude Code 的 `Exit code N` 文本解析退出码，无法解析或取消时为 null；其余标准 kind 与 adapter_custom 上报 null）；未收到结果的调用在 turn 结束标 `failed`，turn 取消标 `cancelled`。历史重放消息和子代理消息不发送外部工具记录，Hub 将调用与结果写入统一 `plugin:agent-hub/timeline` 记录并在会话主线渲染标准卡片。
- 实现 Hub 新契约的会话级 `cwd` 事件：注册 Claude Agent SDK 的 `CwdChanged` 内联 hook，在 Claude Code 主动切换自己的工作目录（例如原生 `EnterWorktree`、`ExitWorktree`）后向 Hub 发送 `{ type: 'cwd', cwd }`（无 turnId）；初始化期间发生的目录变化在会话构造完成后补发，与上次目录相同的变更去重，初始目录以 `launch.cwd` 为基线不重复上报。Hub 收到后更新 DSH workingDirectory 投影并刷新目录相关策略，不向 harness 注入 working-directory 变更通知，也不修改 Checkout 的 path、kind、成员归属或拆分 Checkout。
- DSH 工具通过 Hub 的进程内 `launch.tools` 接入：adapter 用官方 MCP SDK 构造进程内 MCP Server，server 名与工具名前缀直接取 Hub 常量（server `dsh`、工具名前缀 `mcp__dsh__`），把 `listTools()` 返回的 JSON Schema 原样暴露为 `mcp__dsh__<name>`；目标 harness 不允许的字符会安全化为 wire name 并保留 wire name 与原始 DSH tool name 映射；每次 followup 前刷新目录，变化时发送 `tools/list_changed`。MCP 调用通过 `_meta` 的 `claudecode/toolUseId` 取回原生 tool_use id，并以原生 MCP signal 直接调用 `launch.tools.callTool()`，使 assistant tool-call、DSH tool/call 与 tool/result 共用同一 callId。Hub 以 callId 在 Agent 级等待表挂起工具请求，直到同名 assistant tool-call 声明登记到某个活动 step，再从声明所属的 turn/step/toolStep 快照执行；事件流与 `callTool`/`listTools` 可以并发乱序到达，Hub 不向 adapter 暴露 step 内部状态错误，因此 adapter 不做 step 切换重试，只需保证 callId 与名称一致、原生调用取消时 abort signal，并在上一轮 DSH 工具结果交回模型后再发送下一条 assistant 事件。名称不一致、重复执行、声明所属 step 已关闭或等待超时（常量 `TOOL_CLAIM_TIMEOUT_MS`，定义于 Hub 的 `src/host/agent.ts`）都会明确失败；`listTools` 在没有活动 step 时使用最近捕获的工具声明。
- 工具结果内容支持 text、image、file：image 通过 `launch.attachments.readImage()` 转 base64，file 通过 `readFile()` 转嵌入式 resource blob。
- 输入支持 text 和 image：image 通过 `launch.attachments.readImage()` 取得字节并转换为 Anthropic image block。file 输入暂未接入，capability 里不声明。
- 支持 Hub 新契约的逐条带来源输入：message 输入是 `messages` 数组，每条消息有 content 与 source；adapter 显式跳过 `time-context`（Claude Code 自带时间上下文，避免重复），把其余来源按进入 turn 的顺序拼接成一条 Anthropic 用户消息发给 Claude Code，包括 user、agent-message、agent-instructions、runtime-context、agent-hub-context、working-directory、plan-mode、user-question-reply 以及任务板提醒等插件扩展的未知 source kind，避免丢失 DSH 宿主上下文。过滤后没有任何内容的 inject 输入直接忽略不推送；过滤后为空 followup 或 steer 会明确抛错，避免留下永远不结束的 turn。
- Hub 为每个 turn 生成 `turnId`；assistant、assistant-delta、turn-end 事件都复制同一 turnId，活动 turn 之外或旧 turn 的迟到事件直接丢弃。
- 流式文本和 reasoning 增量映射为 assistant-delta：空增量丢弃；按 `stream_event` 的 `message_start` 识别 Claude API 消息边界，并把每条消息内的 content block index 重新编码为 Hub 流内唯一的连续 index，切换消息时先提交上一条待发的 assistant 事件，避免同一 step 内两个 Claude 消息复用 block 0 触发 Hub 的 block 类型冲突。完整 assistant 消息、usage、模型和 tool-call 块映射为 DSH assistant 消息。Claude Code SDK 会把同一条 API 响应按 content block 拆成多条共享 `message.id` 的 assistant 消息，adapter 按 `message.id` 合并成一条 DSH assistant 事件后提交：遇到 DSH tool-call 块立即提交，纯文本在消息 id 切换、result 或 turn 失败前提交，空 text/thinking 块丢弃，避免 Hub 为同一响应的每个块推进 step。每次提交 assistant 事件后重置流式块映射。不带 tool-call 的合并消息 uuid 作为 assistant 消息的 `revertToken` 发给 Hub，由 Hub 按 messageId 写入 SQLite 恢复点。
- 取消协议：interrupt 只中断当前原生 turn 并等待 SDK 收尾；收尾前的部分 assistant 内容标记 `interrupted: true` 上报，随后发送 `turn-end aborted`，interrupt Promise 在原生 settle 后完成。新输入在旧 turn 结束前进入 Hub inbox。
- followup 启动新 turn；steer 以 `priority: next` 送入当前 live 会话；inject 用 `shouldQuery: false` 附带到下一次用户消息。
 - 持久化句柄是 `{ version: 1, data: { sessionId } }`，保存原生 UUID，由 Hub 保存在自己的 SQLite 中（Session 日志不再保存 session、config、persistence record）；`launch.persistence.read()` 未保存过句柄时返回 `null`。create 写入新句柄；resume/import 从句柄恢复；fork 使用父句柄 `resume + forkSession + 新 sessionId` 写入子句柄；revert 使用带 token 的独立 origin，额外传 `resumeSessionAt` 到 assistant uuid。Hub 把 assistant 消息的 `revertToken` 及随后仍有效的用户消息恢复点按 messageId 保存到 SQLite `session_revert_points`，Session 日志不再保存 checkpoint record。
- 使用默认配置目录的实例声明 `listSessions` 与 `history` 并支持 Hub 管理页导入本机 Claude Code 会话；设置了 `configDir` 或 `env.CLAUDE_CONFIG_DIR` 的实例不声明这两个能力，因为 SDK 的会话列表和消息读取没有实例环境参数。
- `externalTools` capability 开启，用于上报 Hub 标准 `external-tool-call`/`external-tool-result` 事件并写入统一 timeline 记录；`timeline` capability 关闭，不发送 `adapter_custom` 非工具时间线条目。不支持的能力在 `describe()` 里明确关闭：commands、skills、archive；inputs 为 text 与 image。

## 限制

- 文件输入不支持；Hub 已提供附件字节读取器，当前 adapter 只把 image 转成 Claude Code 输入块，file 会明确报错。
- Claude Code 原生工具调用不在 DSH Session 写 tool/call 与 tool/result 事件，改为通过 Hub `externalTools` 契约把标准工具公共语义或 adapter_custom 调用载荷与结果写入统一 timeline 记录，由 Hub 在会话主线渲染；完整过程仍以 Claude Code 原生 transcript 为准。
- 禁用的是 Claude Code 自带子代理工具；Hub 的 Session preset 决定经 MCP 暴露哪些 DSH 工具，如果 DSH 工具目录本身包含 subagent 原语，adapter 不会自动过滤它（目前 ptc preset 只暴露 `run_code` 等入口，内层工具由 DSH 控制）。
- SDK 的 MCP elicitation 与单独的用户对话框回调未接入，保持 SDK 默认行为。
- Claude Code 内部事件（compact、task notification、status 等）不写入外部工具记录，也不发送 Hub `adapter_custom` 非工具时间线条目，完整细节仍在 Claude Code 原生 transcript。
- fork 从父原生会话创建完整上下文的新原生会话，DSH 侧前缀由 Hub 复制到最后一个 completed turn；Hub Session 的原生 fork 入口与 `hub_start_agent(fork=true)` 共用 Hub fork 协议，子 Session 归属源 Checkout 且没有初始消息；DSH 原生聊天分支按钮、原生 Session 菜单与快捷键的按能力隐藏不由 Hub 接管（adapter 支持 fork，因此 Hub 自绘会话菜单会显示分叉入口）。revert 使用 Hub 传入的 assistant 消息恢复 token 通过 `resumeSessionAt` 恢复原生状态，Hub 按 messageId 选择用户或模型消息并创建子 Session。两者都依赖 Claude Agent SDK 的 resume/forkSession/resumeSessionAt 行为。
- describeCatalog 每次查询都会启动一个 Claude Code 进程做 SDK 初始化，开销接近一次会话启动；命令与 skill 目录始终为空。
- `configDir` 与 `env` 作用于目录查询、`status()` 和新建或恢复的 Claude Code 会话进程；设置了 `configDir` 或 `env.CLAUDE_CONFIG_DIR` 的实例关闭 `listSessions` 与 `history` 能力，避免 Hub 用默认目录列出无法在该实例恢复的会话。
- 保持原生形态后 Claude Code 自己的 EnterWorktree、ExitWorktree、Bash 和文件工具由 Claude Code 执行；Hub 对经 MCP 的 `enter_worktree`、`exit_worktree` 工具仍隐藏且 callTool 拒绝调用，不约束 Claude Code 原生工具。原生工具或会话自身切换工作目录后，adapter 通过 `CwdChanged` hook 发 Hub `cwd` 事件同步 DSH workingDirectory；Checkout 路径固定在登记时的工作目录，成员目录变化不会修改 Checkout 路径或拆分成员；原生工具的工作目录初始为当前会话工作目录并受 Claude Code 自身权限模式管理。Hub Agent 的创建、恢复与 fork 走项目 Workspace 两步流程：Session header.cwd 固定为 Checkout 所属项目 Workspace 路径用于 DSH Workspace 归属，创建时 Hub 同步 workingDirectory 到 Checkout 默认路径后再初始化 harness，因此 adapter 的 `launch.cwd` 与 `describeCatalog.request.cwd` 使用 Hub 当前工作目录；Hub summaries 也读取当前工作目录而非 header.cwd。
- 主会话现在会加载 user/project/local Claude 设置、CLAUDE.md、hooks、skills 和配置中的 MCP server，不再被 adapter 隔离或禁用。
- blank Hub Session 在创建时就会打开 Claude Code 会话进程并完成目录查询与 system prompt 组装，即使首条消息还没发送；Session 被归档或释放时进程随之释放。
- Hub 只在插件加载时扫描并补建 Checkout 归属：已绑定 Checkout 的 Session 完全跳过；未绑定且未开始任何 turn 的空白主 Session（无论是否归档）跳过，不再创建空 Checkout，其中未入库且未开始首轮的 `hub-*` 壳子在启动时归档；其余未绑定主 Session 按当前目录各建一个归属 Workspace 的 Checkout，已归档且有内容的 Session 仍建 archived Checkout。待建 Checkout 状态只驻留 Hub 内存（不写 Session 日志、重启不恢复），运行时在新建入口选择并固定，创建后不支持首条消息前切换；外部会话的初始配置与句柄也仅暂存内存，首轮 turn/start 才建组入库并绑定；加载后新建的普通主 Session（包括 DSH 原生 `session.new` 快捷键和空白流程创建、未走 Hub 待建流程的会话）在空白阶段不建 Checkout，也不出现在侧栏；首轮 turn/start 时 Hub 自动按其当前工作目录创建并绑定归属 Workspace 的 Checkout（根据工作树记录识别 local 或 worktree，不在 Checkout 记录中保存分支字段），subagent、side 与已归档会话跳过；从这样的空白 Session 调用 `hub_start_agent` 时仍需先让它开始首轮或显式提供 checkoutId/cwd。每个新 Checkout 必须归属已存在的 Workspace（未指定 workspaceId 时按同路径或最长祖先匹配，匹配不到则通过 `workspaceRegistry.create(path)` 新建），`cwd` 创建入口要求目录已存在且不自动 mkdir；Checkout 路径固定在登记时的工作目录，成员自行切换目录不会移动或拆分 Checkout。取消归档 Checkout 不重建已被 DSH worktree 清理的目录，目录缺失时下一次 ensure 退回 Session header.cwd 记录的项目目录并追加 `workspace-root/change`。

## 开发与测试

```sh
pnpm --filter @plusls/dsh-agent-hub run build
pnpm --filter @plusls/dsh-agent-claude-code run typecheck
pnpm exec vitest run packages/plugins/dsh-agent-claude-code/tests
```

测试默认不调用真实 Claude API。真实 CLI 冒烟测试会启动最小 Hub 环境、读取真实模型目录、挂载 Hub 共享 `dsh` skill，自动应答 Hub 权限询问，并让 Claude Code 经过进程内 MCP 工具桥执行 DSH 的 `smoke_echo` 工具。本地网关偶发拒绝 Claude Code 客户端，遇到时重试：

```sh
CLAUDE_CODE_LIVE_TEST=1 pnpm exec vitest run packages/plugins/dsh-agent-claude-code/tests/live.test.ts
```

## 框架问题

接入过程中发现的 Agent Hub 框架缺口与改进点在 [docs/FRAMEWORK-ISSUES.md](docs/FRAMEWORK-ISSUES.md)。本插件没有修改 Agent Hub 或其他现有插件。
