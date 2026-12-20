# 接入过程中发现的 Agent Hub 框架缺口

以下是实现 Codex adapter 时发现、但本插件没有修改 Agent Hub 或其他现有插件的问题与缺口。插件内已经通过适配层规避的条目会说明当前规避方式。

## 1. Adapter SDK 未定义外部进程型 MCP 工具桥与工具调用元数据契约

- **现象**：`docs/adapter-sdk.md` 与共享 `dsh` skill 要求外部 harness 使用 MCP server 名 `dsh`、工具名前缀 `mcp__dsh__`，但没有说明外部 harness 自己负责拉取 MCP server 时，adapter 应如何把进程内 `launch.tools` 暴露给独立进程，也没有约定跨进程工具调用的 callId 携带方式。
- **Codex 实际情况**：Codex app-server 通过 `thread/start`、`thread/resume`、`thread/fork` 的 `config.mcp_servers` 注入 MCP server；MCP `tools/call` 请求用 `params._meta.callId` 携带 Codex 自己的 `mcpToolCall` item id；同时 Codex 不会在 assistant 文本里给出原始 tool-call block，只会先发 `item/started`（`mcpToolCall`）再调用 MCP server。
- **当前规避**：插件在 adapter 进程启动本地 TCP 桥，子进程 `mcp-bridge.js` 作为 stdio MCP server 被 Codex 拉起；adapter 在工具调用前合成一条带同 callId `tool-call` 块的 `assistant` 事件，再调用 `launch.tools.callTool()`。另外必须在 Codex 侧设置 `default_tools_approval_mode: "approve"`，否则 Codex 会对 DSH 工具再次弹 MCP 审批。
- **建议**：在 adapter SDK 文档补充“独立进程 harness 挂载 MCP 工具服务”的最小流程、Codex `_meta.callId` 与 Claude Code `claudecode/toolUseId` 之类元数据的约定，以及外部 harness 工具审批必须旁路给 DSH pipeline 的要求。

## 2. Hub 的 `inject` 输入没有为不支持无查询注入的 harness 定义降级协议

- **现象**：`send(input, 'inject', ...)` 的契约语义是“在轮次开始前或上下文变化时注入宿主运行时环境快照”，Claude Code adapter 通过 SDK 的 `shouldQuery: false` 实现；但 Codex app-server 0.170 的 `turn/start`、`turn/steer` 都会进入模型输入并可能触发新的模型步骤，没有等价的只附加上下文 API。
- **当前规避**：插件把 `inject` 输入暂存，在下一次 `followup` 或 `steer` 时前置合并到输入数组。turn 中途到达的运行时上下文更新因此要到下一次用户输入才送达 Codex 模型。
- **建议**：在 adapter SDK 文档中明确缺少无查询注入能力的 harness 应如何降级（缓冲到下一轮、即时合成 steer 或忽略），避免不同 adapter 行为不一致；或者在 Hub 侧定义通用的待合并上下文队列。

## 3. 消息级 revert 契约与 Codex 的 turn 级 fork 粒度不匹配

- **现象**：Agent Hub 的 `revertConversation` 按 DSH assistant 消息记录恢复点，并在恢复点所在消息边界创建子 Session；Codex app-server 只提供 `thread/fork` 的 `lastTurnId`/`beforeTurnId` 以及 `thread/revert` 的整 turn 回退，无法在一个 turn 内部（例如 steered 消息或中间 commentary 消息之后）切分原生历史。
- **当前规避**：插件只在本轮收尾的最后一条 assistant 事件写入 `revertToken = { version: 1, lastTurnId }`，并用 `thread/fork lastTurnId` 创建子 thread。这样 turn 收尾消息和下一轮用户消息的回退都与 DSH 前缀对齐；turn 中间的 assistant 消息不提供恢复点，避免出现 DSH 前缀与 Codex 原生历史不一致的子会话。插件目前将 fork 与对话回退标记为实验性能力。
- **建议**：Hub 文档可以明确恢复点是 adapter 可选提供的、按原生粒度受限的能力；也可以为只有 turn 粒度的 harness 提供“回退到前一 turn”的显式语义，而不是假设所有 harness 都支持消息级恢复。

## 4. 插件 live 测试示例缺少 AgentHubService 当前必需的 `sessionQuery` 挂载

- **现象**：`packages/plugins/dsh-agent-claude-code/tests/live.test.ts` 的上下文组合没有挂载 `sessionQuery` 服务；当前 `AgentHubService.inject` 包含 `sessionQuery`，直接运行该模式的 live 测试时 `ctx.agentHub` 为 `undefined`。Hub 自身测试通过 `packages/plugins/dsh-agent-hub/tests/support/hub-harness.ts` 里的 `TestSessionQuery` 补齐。
- **当前规避**：本插件的 live 测试额外挂载 `@deepseek-ai/dsh-session-query` 的默认 `SessionQueryEngine`。
- **建议**：把插件 live 测试依赖的最小宿主上下文抽成共享测试 harness，或同步更新已有插件 live 测试，避免新 adapter 只能从 Hub 内部测试文件复制 setup。

## 5. 共享 skill 与 MCP 工具名的提示依赖模型自行发现工具

- **现象**：当前共享 `dsh` skill 说明“MCP server 名 `dsh`、工具名 `mcp__dsh__*`”，但 Codex 的 MCP 工具在部分模型或本地网关下工具名展示与 schema 由 Codex MCP client 拼装，adapter 只能保证 MCP server 名与工具名在实际协议层正确。实测 0.170.0 下模型可以按 `mcp__dsh__smoke_echo` 调用。
- **建议**：若后续需要跨 harness 的稳定提示，可在 Hub 的共享 skill 中补充“以实际工具列表为准”的说明（现有文本已包含这一条），并考虑在 adapter SDK 中记录已知 harness 的名字映射差异。
