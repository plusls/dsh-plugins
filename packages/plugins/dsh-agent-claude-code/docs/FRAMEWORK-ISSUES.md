# 接入 Claude Code 时发现的 Agent Hub 框架问题

以下问题只记录，不在本插件里修改 `packages/plugins/dsh-agent-hub`。已在新 Hub 中修复的条目已移除，剩余条目按影响排序。

## 1. Auto review 在 Hub Session 中因缺少 request/header 失败，DSH 工具被拒绝

`dsh-auto-review-default` 会把新建的普通会话默认设为 Auto review 权限预设，Hub Agent 也属于这类会话。Auto review 的 `snapshotAutoReview` 要求 `session.requestHeader()` 提供完整 provider/model 路由，而 Hub Session 由 adapter 驱动事件，只写 `model/selection` 与 `request/context`，没有 DSH 原生 agent-loop 写入的 `request/header` 事件，因此经 DSH tools pipeline 的工具调用（包括 PTC 内层调用）在审查阶段抛出 `auto-review: no complete request-header route is available`，工具本体不执行。除了路由，`snapshotAutoReview` 生成原生调用 schema 时也依赖 `header.tools`（`nativeAction(exec, header.tools, ...)`），Hub Session 同样没有这份工具清单。adapter 当前已恢复 Claude Code 原生工具形态，Claude Code 自己的工具不经过 DSH tools pipeline，不受这条问题影响；但经 MCP 桥进入 DSH 的工具仍会失败。对于外部 harness 会话，更合理的做法是默认不挂 Auto review（例如 `dsh-auto-review-default` 跳过 `hub-` Session，或 Hub 为外部 harness 会话选择非 auto 预设），由外部 harness 自己的权限机制审批。如果仍要在 Hub Session 上审查 DSH 工具，则需要 Auto review 用 `session.requestContext()` 取 provider/model、从工具执行上下文获取原生工具 schema，或让 Hub 写入与原生 agent-loop 等价的请求头与工具声明事件。

修复点：`packages/experimental/auto-review/src/index.ts` 的 `snapshotAutoReview`、DSH Session 事件来源、`packages/plugins/dsh-auto-review-default` 的 Agent 过滤条件。

## 2. Hub 在 assistant step 切换期间拒绝工具请求，旧 tool-call 未完成导致 turn-end 失败

Hub Agent 把每条 harness assistant 事件视为一个 step：`commitAssistant` 收到下一条 assistant 事件时先 `await advanceStep(turn)`，其中 `prepareStep` 耗时约 70-120ms；在这期间 `turn.stepOpen` 为 false，`HubToolHost.executeTool` 在进入 `claimToolCall` 等待声明之前就调用 `currentTurn()`，当请求在窗口内到达时直接抛出 `harness tool call arrived outside an active step`（或 `outside an open step`）。Claude Code 在发出 tool_use 后会立即调用进程内 MCP 工具桥，因此请求很容易落在这个窗口；失败后 Claude Code 会重试并产生新的 tool_use id，旧 tool-call 在 turn.toolCalls 中从未 started/completed，adapter 发出 completed turn-end 时 Hub 便报 `adapter ended turn with unanswered DSH tool calls`（`HUB_EVENT_ERROR`）。adapter 侧已合并同一 Claude API message 的分块 assistant 事件，并对这两个发生在执行前的瞬态错误做有界重试；Hub 侧仍应在 `advanceStep` 期间保证工具调用可以被认领或等待 step 就绪，并避免失败工具声明留下永久未完成状态。

修复点：`src/agent.ts` 的 `commitAssistant`/`advanceStep`/`currentTurn` 与 `src/tool-host.ts` 的 `executeTool` 前置检查顺序。

## 3. Session record 协议与存储版本升级缺少通用迁移，旧记录无法读取

Hub Session 的 plugin record 在 `protocolVersion: 1` 下经历过多次不兼容变化：新增 describeCatalog、turnId、附件读取、in-process 工具桥、revert origin 等需要 adapter 配合的字段，随后又从 strict `session record` 移除了 `checkoutId`，并把 Session→Checkout 归属迁到插件 SQLite 关系表。此前 839727e、93958df 创建的 Session record 带有 `checkoutId`，读取时会被 strict schema 拒绝，冷恢复、getSessionState、fork/revert 都失败，没有迁移路径或可识别版本号。SQLite storage domain 现在引入了 `migrations` 表并在 v4 声明兼容 v3，解决了从 v3 到 v4 的可空标题迁移；但更早的 v2→v3 变化（Checkout 新增必填 `titleSource`）没有声明兼容版本也没有迁移，当时只能删库重启。建议不兼容记录变更时提升 `HARNESS_PROTOCOL_VERSION` 或提供迁移，至少在解析旧 record 时返回可处理的迁移错误；同时为 storage domain 的历史不兼容版本保留链式迁移或明确版本误差策略。

修复点：`schema/records.ts`、`records.ts` 的解析路径与协议版本管理，`relations.ts` 的 hubDomainSpec 版本与 migrations 覆盖范围。

## 4. 权限交互缺少会话级放行和持久规则

Hub 的 permission response 只有 allowed-once、rejected、cancelled、unavailable，没有 Claude Code `PermissionResult` 的 `updatedPermissions`，也没有会话级 allow；Claude Code `canUseTool` 回调给出的 `suggestions`（例如 always allow）无法表达成 Hub 交互结果。另外 HubInteractions 仍要求当前 turn 的 signal，后台权限请求会失败。adapter 现在的 `canUseTool` 通过 Hub permission、questions、plan 交互承接 Claude Code 权限请求，因此这些限制会同时影响 Claude Code 原生工具的审批体验。建议扩展权限交互响应支持持久规则与会话级放行，并允许 permission 请求在非当前 turn 的生命周期内处理。

修复点：`schema/interactions.ts`、`interactions.ts`。

## 5. Hub permission 交互在 Session approval policy 为 never 时直接拒绝 adapter 权限请求

`HubInteractions.permission` 在执行前读取 Session 的 approval policy，并规定 policy 为 `never` 时直接返回 `rejected` 与理由 `approval policy never allows harness requests`，不进入 `ctx.userQuestions.ask`。当 Hub Session 使用 `danger-full-access` 预设或通过 approval policy 关闭 DSH 审批时，外部 harness 即使只想用 Hub 交互向用户询问一次工具权限也无法弹出询问，Claude Code 的 `canUseTool` 会拿到拒绝并因此阻断所有需要确认的工具。建议把 adapter 发起的 permission 交互与 DSH tools pipeline 的 approval policy 解耦，例如允许显式询问用户，或提供不经过 approval policy 的用户确认通道。

修复点：`src/interactions.ts` 的 `permission()` 与 `src/schema/interactions.ts` 的权限请求语义。
