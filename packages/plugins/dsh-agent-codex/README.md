# @plusls/dsh-agent-codex

基于 `@plusls/dsh-agent-hub` 的 Codex adapter。插件面向 DSH 0.4.0-alpha.1（`engines.dsh` 为 `^0.4.0-0`，与 Hub 使用相同的 cordis ~4.2.2-alpha.3、dsh-brand ^0.4.0-0 与 schemastery ~3.20.2-alpha.3），通过本机 Codex CLI 的 `codex app-server` JSON-RPC 协议把 Codex 接入为普通 DSH Session：Codex 保持原生工具、原生 system prompt 与 AGENTS.md/配置加载，负责本地工具执行与审批；DSH 负责 Session 日志、模型与模式选择、Checkout、分支和生命周期，并通过标准输入输出的 MCP 工具桥与 Hub 共享 `dsh` skill 提供 DSH 侧能力；Codex 原生工具调用及其结果通过 Hub 的 `externalTools` 契约以 `external-tool-call`/`external-tool-result` 事件写入统一 timeline 插件记录并渲染在会话主线。

## 安装

先安装并启用 Agent Hub 插件，再安装本插件。Agent Hub 构建并导出公开类型、MCP 命名常量、共享 skill 读取函数与 `skills/dsh/SKILL.md`，本插件把 `@plusls/dsh-agent-hub` 作为运行时 peer 依赖，通过包名导入契约类型与约定常量：

```sh
dsh plugin --profile web add 'github:plusls/dsh-plugins#<commit>&path:/packages/plugins/dsh-agent-hub'
dsh plugin --profile web add 'github:plusls/dsh-plugins#<commit>&path:/packages/plugins/dsh-agent-codex'
```

从 Agent Hub 的 Workspace 行、Checkout 行、右键菜单或右侧面板新建入口先选择运行时，确认后直接创建 Codex 的真实空白 Session 并进入 composer；选择或取消不创建会话，运行时创建后固定，不支持发送首条消息前切换。首次消息由 composer 发送；也可以由对话里的 Agent 调用带初始消息的 `hub_start_agent`（runtime 为 `{ kind: 'adapter', adapterId }` 或 `{ kind: 'dsh' }` 判别联合）。模型与推理强度在 composer 的 Hub 模型 chip 中按二级菜单选择，切换调用 `selectModel({ model, reasoningEffort })`；权限模式在 composer 权限控件选择并经 `configure` 修改。Hub Session 的原生回退入口按 messageId 定位并创建子 Session；只有 adapter 声明 `revertConversation` 且消息有恢复点时显示。当前会话 fork 与对话回退为实验性能力，语义尚未最终确定。

## 本机 Codex 发现

- 默认在 `PATH` 与常见安装目录查找 `codex`（候选目录与最低版本常量见 `src/discovery.ts`），执行 `codex --version` 并检查版本不低于最低要求。
- 实例由插件配置显式添加，键名是实例 id；没有配置任何实例时插件不注册 adapter，Hub 运行时选择器里不会出现 Codex。配置示例：

```yaml
- id: dsh-agent-codex
  config:
    instances:
      codex:
        displayName: Codex
        executable: null
        configDir: null
        env: {}
        defaultModel: gpt-6.2-sol
        defaultMode: default
        defaultReasoningEfforts:
          gpt-6.2-sol: low
        disableNativeSubagents: true
      codex-ds:
        displayName: Codex (DS)
        executable: /path/to/codex
        configDir: /home/plusls/.codex-ds
        env: {}
        defaultModel: gpt-6.3-astra
        defaultMode: plan
        defaultReasoningEfforts:
          gpt-6.3-astra: medium
```

- 每个实例的 `executable` 为 `null` 时自动发现，`configDir` 为 `null` 时沿用 Codex 默认配置目录；非 `null` 时注入到子进程环境变量 `CODEX_HOME`，必须是显式路径，空字符串会被配置校验拒绝。`env` 没有覆盖时为空对象，键名只接受标准环境变量名，并拒绝 `TOKEN`、`SECRET`、`PASSWORD`、`API_KEY`、`PRIVATE_KEY` 等认证或密钥类变量名；`configDir` 也不能与 `env` 中任意大小写的 `CODEX_HOME` 同时配置。
- `defaultModel` 是新会话默认使用的具体模型 id；`defaultModel: null` 会在目录查询时通过 Codex `config/read` 解析为生效的具体模型。`defaultReasoningEfforts` 是按模型 id 覆盖默认推理强度的字典；目录内模型未配置覆盖时使用 Codex `model/list` 返回的 `defaultReasoningEffort`，目录外自定义模型必须在标准档位中选择一个默认档位。
- `defaultMode` 取值为 `default`、`auto-review`、`read-only`、`full-access`、`plan`。
- `disableNativeSubagents` 默认为 `true`，勾选时在 `thread/start`、`thread/resume`、`thread/fork` 的 `config` 中传入 `agents.enabled = false` 与 `features.multi_agent_v2 = false`，强制关闭 Codex 原生 multi-agent/subagent 工具；设为 `false` 时不覆盖这些配置，沿用 Codex 自身的配置。设置页中对应复选框默认勾选。
- 实例 id 只允许以小写字母开头，并包含小写字母、数字和连字符；实例创建后 id 不可修改。所有实例都注册为 `type = 'codex'`、`id = 实例 id` 的独立 adapter，Hub 模型路由为 `agent-hub:<实例 id>`。
- `status()` 按 Hub status 契约始终返回 `warnings` 与 `info` 数组，检查实例实际发现的可执行文件与版本，并在 `info` 中展示可执行文件路径、版本、配置目录、默认模型和默认权限模式；可用时在 `warnings` 中标记 fork 与对话回退为实验性能力；不可用时给出 `diagnostic` 与空 `info`；登录状态和 API 可用性在真正启动会话或首个 turn 时才暴露。
- 插件提供 `./client` 设置页，在 DSH 设置页和插件管理页的行详情中新增、编辑、删除实例；环境变量在设置页用 JSON 对象编辑。添加或编辑实例时会按草稿的可执行文件、配置目录和环境变量调用 Host 的 `/api/agent-codex/catalog` 查询 Codex 模型列表并过滤隐藏模型；默认模型留空保存为 `null`，表示按 Codex 配置解析。目录内模型可以留空推理强度以沿用模型默认档位，目录外模型或没有默认档位的模型需要从标准档位中选一个默认档位，其他模型可以按模型添加、修改或删除默认档位覆盖；目录尚未查询或查询失败时保存只校验通用字段，不因缺少模型目录阻止保存；执行文件、配置目录或环境变量变化会使旧的模型查询结果失效并重新查询；原生 subagent 屏蔽开关默认勾选。修改显示名会重新注册该实例 adapter，Hub 会释放该实例正在运行的会话，设置页保存前会提示确认；其余字段变更原地生效于新会话和目录查询并刷新 Hub 状态缓存，运行中的会话保持原进程。

## 能力映射

- 契约类型、MCP 命名常量（`HARNESS_MCP_SERVER_NAME`、`HARNESS_MCP_TOOL_PREFIX`、`harnessMcpToolName`）与共享 skill 读取函数 `readSharedSkill()` 从 `@plusls/dsh-agent-hub` 包根导入；build 将 `@plusls/dsh-agent-hub` 作为外部运行时 peer 依赖。
- adapter 实现类型 `type` 固定为 `codex`；插件为配置里的每个显式实例注册独立 adapter，adapter id 为实例 id，显示名来自实例 `displayName`。空配置不注册任何实例。
- system prompt 直接使用 Codex 原生行为，不追加 Hub 组装的完整 DSH system prompt；Codex 会按自身规则加载用户/项目配置与 AGENTS.md。DSH 工具说明通过 stdio MCP server（server 名 `dsh`，工具名前缀 `mcp__dsh__<name>`）的工具 description/schema 提供。
- Hub 拥有唯一的跨外部 harness 共享 `dsh` skill（`packages/plugins/dsh-agent-hub/skills/dsh/SKILL.md`）：adapter 在打开会话时调用 `readSharedSkill()` 写入会话专属临时目录（`<root>/<name>/SKILL.md`），通过 app-server 的 `skills/extraRoots/set` 挂载，初始化失败或 session dispose 时删除该临时目录；不写入用户 `~/.codex`。
- 可用模型列表来自 app-server 的 `model/list`（过滤 `hidden: true` 的模型）与 `config/read` 的生效配置；`config/read` 失败会直接报错而不静默回退。配置里的自定义 provider 模型不在 `model/list` 返回时，adapter 会用标准档位补进目录，并使用 `config.model_reasoning_effort` 作为默认档位；配置未给出推理强度时该模型没有默认档位，需要在 `defaultReasoningEfforts` 中显式指定后才能建目录。配置中的推理强度若不在标准档位中也会作为目录外档位保留。标准推理档位为 `minimal`、`low`、`medium`、`high`、`xhigh`、`max`、`ultra`；目录外显式模型按该标准档位补进目录。目录里每个模型都必须带 `reasoningEfforts` 与具体的 `defaultReasoningEffort`（没有推理档位概念的模型为 `[]` 与 `null`）。`providerOptionsSchema` 为空对象 schema（Codex adapter 不接受 providerOptions，传入非空值时明确拒绝）。
- 权限模式映射为 Codex 的审批策略、审批审查者、沙箱策略与 collaboration mode：
  - `default`：`approvalPolicy: on-request`，`approvalsReviewer: user`，`sandbox: workspace-write`，collaboration mode 默认；
  - `auto-review`：`approvalPolicy: on-request`，`approvalsReviewer: auto_review`，`sandbox: workspace-write`，collaboration mode 默认；审批请求由 Codex 的 reviewer 自动审查；
  - `read-only`：`approvalPolicy: on-request`，`approvalsReviewer: user`，`sandbox: read-only`；
  - `full-access`：`approvalPolicy: never`，`approvalsReviewer: user`，`sandbox: danger-full-access`；
  - `plan`：`approvalPolicy: on-request`，`approvalsReviewer: user`，`sandbox: read-only`；每轮 `turn/start` 都会显式传入 `collaborationMode`：`default`、`auto-review`、`read-only`、`full-access` 传 `mode: 'default'`，`plan` 传 `mode: 'plan'`，`settings` 带当前模型、推理强度与 `developer_instructions: null`。
  - 每个模式都显式传入 `approvalsReviewer`，`thread/start`、`thread/resume`、`thread/fork` 与每轮 `turn/start` 均携带该字段，因此 `~/.codex/config.toml` 的 `approvals_reviewer` 设置不会改变插件会话的审批审查者；需要新会话默认自动审查时把实例的 `defaultMode` 设为 `auto-review`。
  - `setModel` 与 `configure` 只更新 adapter 配置并在下一轮 `turn/start` 应用；`describeCatalog()` 与 `describe()` 始终上报解析后的具体模式与模型档位。
- `describeCatalog` 按请求的 cwd、mode、model、reasoningEffort 启动短命 app-server 读取 `config/read` 与 `model/list`，校验模型和推理强度，使用实例环境与默认值，返回空命令和 skill 列表、模型列表、模式列表与 `providerOptionsSchema`，在返回前关闭进程，不创建 thread 或持久化会话。设置页草稿模型查询复用同一套 `config/read` + `model/list` 查询。
- `openSession` 为每个会话启动独立 `codex app-server --stdio` 进程；通过 `thread/start`、`thread/resume`、`thread/fork` 的 `config.mcp_servers.dsh` 注入本地 stdio MCP 桥配置，并设置 `default_tools_approval_mode: approve` 让 DSH 工具调用统一进入 Hub 工具 pipeline 而不是 Codex 侧再次审批。`thread/start`、`thread/resume`、`thread/fork` 同时传入 cwd、model、approvalPolicy、approvalsReviewer、sandbox 与 config；持久化句柄保存为 `{ version: 2, data: { threadId, models } }`；读取时兼容 version 1（缺失 `models` 视为空数组，旧版 `default` 别名迁移时丢弃）。
- 原生会话生命周期：
  - `create` 调 `thread/start`；`resume`/`import` 用持久化句柄调 `thread/resume`；`fork` 调 `thread/fork`；`revert` 解析 `revertToken` 并用 `thread/fork lastTurnId` 创建子 thread。`fork` 与 `revert` 目前为实验性能力。
  - `listSessions` 启动短命 app-server 调 `thread/list`（`sortKey: updated_at`、`sortDirection: desc`），跟随 `nextCursor` 分页并支持 `cwd`、`searchTerm`、`limit`，返回 Hub `HarnessSessionSummary`。
  - `readHistory` 先读 `thread/read includeTurns: false` 判断 `historyMode`：分页线程通过 `thread/items/list` 分页读取 `userMessage`/`agentMessage`；旧线程用 `thread/read includeTurns: true` 读取 turns；没有可导入文本时明确报错。
  - `archive` / `unarchive` 分别调用 `thread/archive` 与 `thread/unarchive`。
- 启动阶段监听 `launch.signal`；启动被取消或创建 thread 后校验失败时，会关闭已启动的 app-server、MCP 桥与共享 skill，并归档本次新建的原生 thread。
- DSH 工具通过本地 stdio MCP 桥接入：adapter 在 `127.0.0.1` 随机端口启动带随机 token 鉴权的本地 socket 服务，Codex 拉起的 `lib/mcp-bridge.js` 作为 MCP server `dsh` 连接该服务；`tools/list` 从 `launch.tools.listTools()` 获取定义并按安全 wire name 映射，`tools/call` 从 Codex MCP `params._meta.callId` 取原生调用 id，adapter 先合成带同 id `tool-call` 块的 `assistant` 事件再以同一 callId 调用 `launch.tools.callTool()`。工具结果支持 text、image、file/resource；每次 `followup` 前刷新目录，变化时向 MCP 连接发送 `notifications/tools/list_changed`。Codex 取消 MCP 请求时桥接层 abort 对应调用。
- Codex 事件翻译：
  - `item/agentMessage/delta` 与 `item/reasoning/summaryTextDelta`/`item/reasoning/textDelta` 映射为 `assistant-delta` 的 `text`/`reasoning` 块，按流内 attempt 重新编码连续 index；
  - `agentMessage` 完成时保留为 pending，在下个 item 开始或 turn 结束时提交 `assistant` 事件，`reasoning` item 在完成时收集为 reasoning 块并在下一条 assistant 事件中提交；
  - `thread/tokenUsage/updated` 的 `last` 用量累加并在下一条 assistant 事件上报 `usage`；`turn/completed` 时最后一条 assistant 事件带 `revertToken: { version: 1, lastTurnId }`；
  - 仅处理当前 thread 与当前轮的事件，Codex 内部的子线程事件被过滤；`thread/settings/updated` 携带的 cwd 变化通过会话级 `cwd` 事件上报 Hub。
- 原生工具通过 `externalTools` 契约上报：
  - `commandExecution` → `shell`（结果携带 exitCode；失败时输出或错误文本说明，declined 为 failed）；
  - `fileChange` → `edit_patch`（diff 组成的 patch 与 paths；无 diff 时回退 `adapter_custom`）；
  - 非 `dsh` 的 `mcpToolCall` → `adapter_custom`（name 为 `mcp__<server>__<tool>`）；`dsh` MCP 工具走 DSH tool-call 不重复上报外部工具；
  - `webSearch` → `web_search`；`dynamicToolCall` → `adapter_custom`（adapter 本身不声明 dynamicTools，仅兜底上报）；
  - 未收到结果的调用在 turn 结束标 failed（取消时 cancelled）。
- 权限与交互：
  - `item/commandExecution/requestApproval` 与 `item/fileChange/requestApproval` → Hub `permission` 交互，动作包含 Allow、Allow for session、Deny；命令审批在 Codex 提供 `acceptWithExecpolicyAmendment`/`applyNetworkPolicyAmendment` 选项时提供对应动作并回传原始 amendment；拒绝与取消按 fail closed 处理。
  - `item/permissions/requestApproval` → Hub `permission` 交互，允许后回传原附加权限（turn 或 session scope），拒绝/取消直接报错不授予权限。
  - `item/tool/requestUserInput`（以及旧名 `tool/requestUserInput`）→ Hub `questions` 交互，答案映射回 `ToolRequestUserInputAnswer.answers`。
  - `mcpServer/elicitation/request`：`_meta.codex_approval_kind === mcp_tool_call` 的 MCP 工具审批映射为 Hub `permission`；普通 `form` 模式映射为 Hub `form` 并转换字段类型；`url`、`openai/form`、`openai/userVerification` 等未接入模式明确 decline 而不是静默放行。
  - 兼容旧版 `execCommandApproval`/`applyPatchApproval` 请求；`currentTime/read` 返回当前 Unix 秒；未知服务端请求明确报错。
- 输入支持 text 与 image：image 通过 `launch.attachments.readImage()` 取得字节并写入会话专属临时图片文件，以 Codex `localImage` 输入发送；file 输入明确报错。逐条带来源输入会把 `message.messages` 中的全部内容按顺序转换成同一 turn 的 `input` 数组；`inject` 输入暂存并在下一次 `followup`/`steer` 前置合并。
- 取消协议：`interrupt` 在拿到原生 turn id 后调用 `turn/interrupt` 并等待 turn/completed；取消时先把 pending assistant 以 `interrupted: true` 上报，再结束未完成外部工具结果并发送 `turn-end aborted`。`turn/steer` 需要活动轮次并携带 `expectedTurnId`，校验回执 turnId。
- app-server 进程退出或关闭时，活动轮次报错并附 stderr 尾部，然后关闭事件流；空闲时直接关闭事件流，使 Hub 释放当前连接并在下一轮通过 resume 重新打开。dispose 关闭 app-server、MCP 桥、事件队列并清理临时 skill/图片目录。

## 限制

- 每个会话启动一个独立 Codex app-server 进程；`describeCatalog`、`listSessions`、`readHistory`、`archive`、`unarchive` 每次都会启动一个短命 app-server 进程。
- Codex app-server 没有等价于 Claude Code `shouldQuery: false` 的无查询上下文注入；turn 中途到达的 `inject` 会缓冲到下一次用户输入或 steer，缓冲只在当前会话进程中有效，会话被释放或重新打开时会丢失。
- 消息级 revert 只支持 turn 收尾 assistant 消息：turn 中间的 assistant 消息没有 `revertToken`，因此不会产生与 Codex 原生历史不一致的子会话。
- Codex 内部的子线程/子代理通知被过滤，不会映射为当前 DSH 主会话事件；异步用户提问（`agentMessage.questions`）未映射为 Hub 交互，仍按普通 assistant 文本显示。
- 能力关闭：`commands`、`skills`、`timeline` 为 false；不暴露 Codex 原生斜杠命令和 skill 列表，Codex plan item 仅在 turn 没有其他 assistant 文本时作为 fallback 文本上报，不生成自定义时间线卡片。
- `model/list` 默认不包含配置里的自定义 provider 模型时，adapter 只能按标准档位推测其支持档位；实际不支持的档位会在 Codex 侧报错。
- `configDir` 改变不会重新注册实例，只作用于新会话和目录查询；已运行会话保持原进程。
- Codex 原生工具与配置行为继续由 Codex CLI 决定；本插件不拦截或改写 Codex 的 hooks、AGENTS.md、MCP server 配置与 sandbox 实现。完整过程仍以 Codex 原生 rollout 为准。

## 开发与测试

```sh
pnpm --filter @plusls/dsh-agent-hub run build
pnpm --filter @plusls/dsh-agent-codex run typecheck
pnpm exec vitest run packages/plugins/dsh-agent-codex/tests
```

测试默认不调用真实 Codex。单元测试覆盖实例配置、发现、目录查询、事件翻译、权限映射、会话生命周期与 adapter 方法；真实 CLI 冒烟测试使用本机已登录的 Codex CLI（默认使用其配置目录），通过标准输入输出 MCP 桥执行 DSH 的 `smoke_echo` 工具并检查 turn/end 与工具事件：

```sh
CODEX_LIVE_TEST=1 pnpm exec vitest run packages/plugins/dsh-agent-codex/tests/live.test.ts
```

## 框架问题

接入过程中发现的 Agent Hub 框架缺口与改进点记录在 [docs/FRAMEWORK-ISSUES.md](docs/FRAMEWORK-ISSUES.md)。本插件没有修改 Agent Hub 或其他现有插件。
