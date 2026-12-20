# @plusls/dsh-agent-hub

DSH 的通用 harness adapter 基础框架。外部 harness 插件把原生 agent 接入为普通 DSH Session：Session 日志、preset、system prompt、工具管线、审批、交互、导入、归档和生命周期由 DSH 管理，adapter 负责驱动原生 runtime、提供会话级目录并翻译事件。

## 能力

- 包装 ctx.agents 的 create、resume、createFromData，Hub Session 使用 hub-<adapterId>-uuid 身份；不改 DSH core，原生 Session 仍由 dsh-agent-loop 管理。
- 外部 Session 产生标准 turn、step、message、attempt、tool 事件，可直接查看、搜索、归档和冷恢复。turn 级事件通过 turnId 归属；取消等待原生 settle，并在旧 turn 结束前保留 interrupted 部分回复。
- 每个 Agent 必须属于某个 Checkout；Checkout 是类似 Workspace 的工作目录容器，可包含多个 Agent Session，同一规范路径允许多个 Checkout。归属只存在于 Hub SQLite 的 Checkout 关系表，不写入 Session 日志。
- 创建普通 Agent 或 fork 都必须提供初始用户消息；该消息写入 DSH Session 并启动第一个 turn。blank Hub Session 由 startBlankAgent 创建（没有首条消息），供首次发送前切换运行时使用，首条消息仍由普通 composer 发送。
- fork 是同一 adapter 内的原生上下文继承：创建独立 peer Agent，继承父 Session 到最后一个 completed turn 的 DSH 历史，adapter 从父 persistence 创建新的原生会话；fork 不建立所有权、父子生命周期或依赖边。
- conversation revert 按 messageId 定位用户消息或 assistant 消息，assistant 消息使用 adapter 提供的恢复 token，用户消息复用此前最近的有效 token；Hub 在 SQLite 保存恢复点并创建子 Session，它与 fork 是两个独立能力。
- adapter 的模型、模式和配置控件目录属于 live HarnessSession，describe 返回当前 config 与 catalog，包含 context window、输入模态、reasoning 档位等信息；目录随状态读取、配置和模型切换重新查询，不写入 Session。声明 describeCatalog 的 adapter 还能按工作目录查询目录、命令与 skill，供浏览器表单与 hub_inspect_adapter 使用，结果不写 Session。
- 版本化契约与能力协商：宿主能力和 adapter 申报能力取交集，未声明的操作在入口明确拒绝。
- Session 配置：当前选择值、配置值、configure 与 config 事件；只把 selection 与 mode/providerOptions 写入 Session，重启后按记录恢复。模型与推理强度选择通过 composer 的 Hub 模型选择器与 selectModel 动作完成，权限模式通过 composer 的 Hub 权限控件与 configure 完成，fork 也允许显式覆盖模型和配置。
- launch.tools 提供进程内直连的 listTools/callTool；adapter 使用原生 assistant tool-call id 调用 DSH tools pipeline，assistant tool-call、DSH tool/call 与 tool/result 共享同一 callId。callTool 会等待当前 turn 对应 callId 的 assistant tool-call 声明提交；名称不符、重复调用、turn 结束或取消都会明确失败。
- HarnessLaunch.tools 是同进程对象，不是网络 MCP 地址。adapter 必须保证原生 harness 执行器能够调用它：SDK 型 adapter 可直接注入进程内 MCP；独立 CLI 型 harness 由 adapter 自己提供 stdio 或本地 socket 的 MCP bridge（或等价工具桥），把外部进程请求转回 launch.tools，并处理生命周期、鉴权边界与关闭。Hub 核心不内置跨进程 MCP transport。外部 harness 挂载时统一使用 MCP server 名 dsh 与工具名前缀 mcp__dsh__<name>，并挂载 Hub 拥有的共享 DSH skill；详见“MCP、共享 skill 与 system prompt”。
- 命令与 skill 目录、目录更新事件和原生 command 输入，注册为 agent-scoped DSH commands。
- 问题、计划确认、表单和权限交互；权限请求支持多动作、updatedInput 和拒绝原因，写 approval 审计事件，不读取也不受 DSH Session approval policy 影响。
- HarnessLaunch 提供只读附件读取器，adapter 可读取 image/file 的实际字节，不接触宿主存储路径。
- adapter status 支持非致命 warnings，并显示在管理页；available 判定与失败诊断语义不变。
- 流式 assistant delta、版本化时间线条目、revision 化的 turn 错误与 fatal 运行时失败。
- 版本化原生句柄通过 launch.persistence 保存为 Session plugin record，卸载 adapter 后仍随 Session 保留。
- 原生 Session 列表与历史导入进入普通 DSH Session。
- 归档检查合并 native activity；stop 时依次取消 turn、停止原生工作并释放 harness；归档与取消归档调用 adapter 原生 hook。
- 关系数据存储在独立 SQLite：出生关系、依赖边和 Checkout 记录；出生关系与依赖关系都不表示生命周期所有权。
- Web 客户端用更低 priority shadow 内置 `sidebar.workspaces`，渲染注意力队列与 Workspace → Checkout 导航；左侧不展开 Agent，点击 Checkout 打开当前或最近等待、运行、更新的 Agent，空 Checkout 创建或复用普通 DSH blank Session，当前会话所属 Checkout 高亮；Workspace 可展开收起并保留等待与运行计数，Checkout 行保留新建 Agent 入口，Workspace 行的新建按钮创建或复用项目下 blank Session 并打开新会话 Hero（首条消息发送后登记 Checkout），待创建与已绑定 Checkout 的 Hero 工作区标签锁定只读并显示“项目 / Checkout”，普通会话保留原生工作区选择器；内置 ui-workspace 服务继续提供 Session/Workspace 操作。右侧 Session panel 的 Agents section 显示当前 Checkout 概览、成员 Agent 列表、切换与新建入口，Harness section 只保留 adapter 状态、刷新、providerOptions controls 与时间线。composer 右侧提供运行时控件；Hub Session 在 `conversation.input.model` 槽用同一个 chip 展示并选择模型与推理强度、在 `conversation.input.permission` 槽展示 adapter mode 目录，普通 Session 保留原生选择器。管理页提供适配器状态、原生导入与 Checkout 管理；Checkout 成员行、悬停卡片与注意力队列展示外部会话的 adapter 与 cold 未启动状态。
- 管理工具：hub_list_adapters、hub_inspect_adapter、hub_start_agent、hub_list_agents、hub_list_checkouts、hub_session_state、hub_session_activity、hub_configure_agent、hub_revert_agent、hub_list_native_sessions、hub_import_session、hub_send_message、hub_cancel_agent、hub_link_agents、hub_unlink_agents。
- 工具面按 Agent 决策裁剪：hub_list_adapters 只返回 id、可用性与不可用原因；hub_inspect_adapter 只返回当前目录的默认配置、模型、模式与 provider 选项。hub_list_agents 合并 live 与 cold 会话，默认隐藏归档，支持 statuses、adapterId、checkoutId、includeArchived、limit 与 cursor 翻页，返回 title、cwd、模型、创建关系与时间戳。hub_list_checkouts 支持 cwd、workspaceId、归档过滤与 cursor 翻页。hub_session_state 返回精简身份、状态、目录、时间与配置；活动由 hub_session_activity 提供，投影消息、assistant 文本、工具调用摘要与 turn-end，支持 limit 与 beforeSeq。hub_send_message 自动恢复 cold 会话，使用调用方运行时身份作为 agent-message source，支持 queue、steer、interrupt 并返回 messageId、disposition、status、resumed；hub_configure_agent 支持标题与运行配置修改，运行配置校验合法取值，并在冷会话上自动恢复。管理工具同时覆盖绑定 Checkout 的原生 DSH 会话：从 Hub SQLite sessions 表判定运行时，原生 dsh 会话的 adapterId 为 null，hub_list_agents 会列出它们，状态、活动、发送、配置与取消按 DSH 原生接口处理，hub_configure_agent 用 mode 映射 DSH 权限预设并拒绝 providerOptions，hub_revert_agent 仍只支持 adapter 会话。hub_start_agent 通过 runtime 判别联合选择 { kind: 'dsh' } 或 { kind: 'adapter', adapterId }：dsh 分支创建绑定 Checkout 的原生 DSH 会话并发送首条消息，支持标题、preset、<provider>/<model> 路由与权限预设，拒绝 providerOptions 与 fork；replaceBlankRuntime 使用同一套 dsh/adapter 运行时命名。
- 包根导出公开 contract 类型、MCP 命名常量与共享 skill 读取函数并构建 lib/index.d.ts，adapter 通过包名导入类型与约定常量，不引用 Hub 源码路径。
- 同源接口：GET /api/agent-hub/state、GET /api/agent-hub/session?sessionId=、POST /api/agent-hub/action。

## Adapter 契约

所有操作返回 Promise，数据字段是只读值。完整类型从包根 `@plusls/dsh-agent-hub` 导入；adapter 以包名依赖 Hub 的公开类型。下面只列结构关系。

```ts
interface HarnessAdapter {
  readonly id: string
  status(): Promise<HarnessStatus>
  describe(): Promise<HarnessAdapterInfo>
  describeCatalog?(request: HarnessCatalogRequest, signal: AbortSignal): Promise<HarnessCatalogInfo>
  openSession(launch: HarnessLaunch): Promise<HarnessSession>
  listSessions?(request: HarnessListSessionsRequest): Promise<readonly HarnessSessionSummary[]>
  readHistory?(persistence: HarnessPersistence): Promise<readonly HarnessHistoryMessage[]>
  archive?(persistence: HarnessPersistence): Promise<void>
  unarchive?(persistence: HarnessPersistence): Promise<void>
}
```

status 返回 {available: true, warnings?} 或 {available: false, diagnostic, warnings?}；warnings 是非致命提示，不影响 available，返回时校验字符串数组。不可用时宿主拒绝启动和导入，并在管理页显示诊断与 warnings。describe 只返回稳定身份：protocolVersion（当前 HARNESS_PROTOCOL_VERSION）、capabilities，可带 displayName。live 模型、模式和配置控件目录在打开 Session 后的 describe() 返回；未创建 Agent 时可由可选 adapter.describeCatalog() 按目录上下文查询，结果不持久化。adapter 实例由 adapter 插件创建并调用 ctx.agentHub.registerAdapter(adapter) 注册；返回的注销函数异步释放，调用后立即从注册表移除并拒绝新操作，然后取消并释放该 adapter 名下所有 live Agent 与 harness，等待完成；Session 日志与 persistence 保留，重新注册相同 adapter id 后可恢复。Hub 只保留运行时注册表，不保存实例配置，也不管理实例 UI。adapter id 必须是稳定实例 id，provider id 由它派生。

能力键定义在 HARNESS_CAPABILITY_KEYS：steer、modelSwitch、resume、fork、revertConversation、streaming、timeline、externalTools、commands、skills、listSessions、history、configure、archive、describeCatalog，加上 inputs（'text'、'image'、'file'）。声明 describeCatalog 时必须提供同名方法。send、interrupt、activity、stopActivity、events、dispose 是每位 adapter session 的必备方法，取消与归档停止总会调用 interrupt。宿主能力见 HOST_CAPABILITIES，按 adapter 申报取交集。声明能力时，对应方法或事件必须在运行时存在或被正确处理，否则该 turn 明确失败。

fork 和 revertConversation 是独立能力。fork 表示 adapter 能从父 persistence 指向的原生会话创建新的原生会话，保持完整原生上下文；Hub 不提供历史文本摘要 fallback，不支持原生 fork 的 adapter 必须不声明 fork。revertConversation 表示 adapter 能在 assistant 消息事件上提供用于恢复原生会话状态的 revertToken，不要求 fork 能力。Hub 只把带 token 的 assistant 消息以及此前仍有有效 token 的用户消息写入恢复点；没有 token 的模型消息不写记录，工具调用和 timeline 条目不是 revert 目标。

skills 能力依赖 commands，因为 skill 通过 command 输入执行。HarnessLaunch 包含 sessionId、cwd、model、reasoningEffort、config、origin、systemPrompt、tools、persistence、interactions、attachments 和 AbortSignal。attachments.readImage(ref, signal) 返回校验后的 attachment 元数据与 Uint8Array 字节，readFile(ref, signal) 返回文件字节；attachment ref 属于 DSH attachment store，adapter 不解析宿主路径。config 是初始 mode 与 providerOptions；model 与 reasoningEffort 是创建或 import 时的初始选择请求，adapter 应应用并在 describe() 的 config 中如实报告。origin 区分：

- {kind: 'create'}
- {kind: 'resume'}
- {kind: 'fork', parentSessionId}：创建 fork 时父 Session id；adapter 通过 persistence.read() 取得父句柄。
- {kind: 'revert', parentSessionId, token}：按消息恢复点创建子 Session 时传给 adapter 的原生 token。
- {kind: 'import'}

HarnessSession 包含 describe、send、interrupt、activity、stopActivity、events、dispose，以及按能力启用的 setModel、configure、listCommands、listSkills。send(input, mode, {turnId}) 的 turnId 由 Hub 为每个 turn 生成。describe 返回 {config, catalog}：config 包含当前 model、reasoningEffort（null 表示未启用或使用模型默认推理强度）、mode（null 表示使用 adapter 默认模式）、providerOptions；catalog.models 非空时 config.model 必须属于目录，models 可以为空，此时 config.model 是 adapter 报告的默认选择且目录内没有可切换模型；catalog 还包含 modes、controls。setModel 与 configure 返回同样结构的 HarnessSessionInfo。catalog 只能在打开后的运行时会话上查询，宿主不持久化目录。

HarnessInput 是 message 或 command 判别联合；mode 区分 followup、steer、inject。message 输入包含按进入 turn 的顺序排列的非空 messages 数组，每条对应一条 DSH UserMessage 的 content 与完整 source；command 输入包含 name、arguments、attachments 与 source。source 是至少包含非空 kind 的 JSON 对象，并原样保留该来源的其他 JSON 字段（例如 form、sections、changes）。一个主 turn 的输入可能同时包含多条不同来源的消息；Hub 不再把它们扁平合并成无来源文本。可能出现的 source kind 包括 user、time-context、agent-instructions、runtime-context、working-directory、plan-mode、user-question-reply，Hub 自身的 agent-hub-context（runtime context 快照，form='snapshot' 与 sections）与 agent-hub-command，以及插件按 MessageSourceMap 扩展的其他 kind；该集合是开放的，adapter 应显式处理已知 kind，并对未知 kind 按自身策略决定跳过或原样转发。投递策略由 adapter 决定：adapter 可以按 source.kind 过滤、转换或透传，例如外部 harness 已有自己的时间或工作区指令机制时可以跳过 time-context 或 agent-instructions，而不应把所有来源默认当作用户文本转发。inputs 能力控制消息可用的内容块类型。

HarnessEvent 是判别联合：assistant（内容、usage、model、可选 revertToken、可选 interrupted）、assistant-delta（text 或 reasoning 增量）、timeline（adapter_custom 非工具时间线条目）、external-tool-call（外部 harness 原生工具调用）、external-tool-result（外部工具结果）、catalog（命令与 skill 目录更新通知）、config（完整 config + catalog）、cwd（外部 harness 切换自己的目录后上报新 cwd）、turn-end（completed、aborted、max-tokens、refusal 禁止携带 error，error 必须携带结构化错误）和 fatal（运行时终止）。assistant、assistant-delta、timeline、external-tool-call、external-tool-result 与 turn-end 强制携带 send 提供的 turnId；config、catalog、cwd、fatal 是会话级事件，不带 turnId。cwd 事件由外部 harness 在主动切换进程目录后发出，Hub 用它更新 DSH workingDirectory 投影（追加 workspace-root/change）并刷新目录相关策略，不反向把目录变更当作指令推给 harness，也不向 harness 注入目录变更通知；Hub 发起后续 describe/resume 时使用更新后的当前目录。Hub 不接受缺少 turnId 的 turn 级事件；旧 turn 的迟到事件被拒绝并记录错误，不会写入当前 turn。

取消协议：Hub 调用 interrupt() 后仍保持当前 turn 开启，等待 adapter 原生 turn settle。interrupt 返回 Promise 只在原生 turn 收尾完成后完成；adapter 在原生上下文仍保留部分回复时先发送 interrupted: true 的 assistant 事件，再发送 turn-end aborted。Hub 只在收到对应 turnId 的 turn-end 后写 turn/end。取消收尾期间的新输入进入 inbox，旧 turn 结束前不会开启新 turn。interrupt 失败时宿主以明确错误结束当前 turn。

### 创建前目录查询

describeCatalog 用于尚未创建 Agent 时的目录预览与选择校验，不替代 live HarnessSession 目录。HarnessCatalogRequest 包含规范化 cwd、可选 model 与 reasoningEffort，以及 launch config（mode、providerOptions）。HarnessCatalogInfo 返回 config、catalog、commands、skills；Hub 校验 config 与 catalog 自洽、命令与 skill 名称不重复，并要求 commands/skills 只在声明相应能力时非空。查询不创建 Checkout、不创建目录（cwd 必须是已有目录）、不写 Session 记录、不持久化结果；宿主不缓存，每次表单需要最新结果时直接调用。adapter 可以在方法内部启动短命原生进程或临时原生会话，但必须遵守传入的 AbortSignal，并在成功、失败、取消时通过 finally 等方式关闭资源。正式 Session 打开后仍以 describe()/listCommands()/listSkills() 的 live 结果为权威，并可能变化。宿主提供 describeCatalog HTTP action 供浏览器表单联动；工具层的 hub_inspect_adapter 只按当前目录返回默认配置、模型、模式与 provider 选项，不转发 commands、skills 或草稿试算参数。

错误分类：单条输入校验或发送失败只结束当前 turn；turn-end error 表示该 turn 失败；fatal 表示原生 runtime 终止，宿主结束当前 turn、释放 harness 并在该 Agent 后续输入中明确报告 runtime failed，直到重建 Agent。

所有 adapter 可序列化数据、交互请求、plugin record 和 Hub HTTP 请求/响应都在 src/shared/schema 中用 zod 定义一次；src/shared/contract.ts 只保留函数式接口并导出 schema 推导类型。记录、HTTP、工具和浏览器客户端使用同一份 schema 解析，models.ts 只校验 schema 无法表达的语义，例如方法是否存在、能力关系和 selection 匹配。

### 配置

HarnessConfigState 保存当前选择值：model、reasoningEffort、mode、providerOptions；reasoningEffort 或 mode 为 null 时分别表示使用模型默认推理强度或 adapter 默认模式。可选项在 HarnessCatalog 中：models 描述 context window、输入模态、reasoning 档位；modes 描述模式；controls 是 toggle 或 select 及其 choices、defaultValue。configure(changes) 可修改 mode（null 清除）或完整替换 providerOptions，并返回新的 HarnessSessionInfo；setModel 切换模型与 reasoning effort，同样返回 HarnessSessionInfo。宿主在打开、读取状态、配置和切换模型时重新查询会话目录，并把 mode/providerOptions 写入 config record，把模型选择写入 Session 的 model/selection 事件。adapter 运行中可用 config 事件推送新的 config + catalog。configure 或 modelSwitch 能力未声明时调用明确失败。

### 工具

launch.tools 是进程内直连工具服务：

```ts
interface HarnessToolServer {
  listTools(): Promise<readonly HarnessToolDefinition[]>
  callTool(request: HarnessToolCall): Promise<HarnessToolResult>
}
interface HarnessToolCall {
  callId: string
  name: string
  arguments: string
  signal: AbortSignal
}
```

adapter 从原生模型输出取得 tool_use/tool_result，并按工具归属分开处理：

- DSH tool：assistant 事件内容保留 tool-call 块，其 id/name 与原生调用一致；adapter 用同一个 callId 调用 launch.tools.callTool。Hub 的 DSH tools pipeline 记录 tool/call 与 tool/result，并负责 sandbox 和结果；adapter 将返回内容作为原生 tool result 交回模型，不在 Session 写第二份原生工具结果，也不再发 external timeline。工具请求可以在 turn、step 存在之前的任意时刻到达，Hub 以 callId 在 Agent 级等待表挂起请求，直到同名 assistant tool-call 声明登记到某个活动 step，再用声明所属的 turn、step 与 toolStep 执行；turn 不存在或关闭都不会丢弃尚未匹配的请求，请求会跨 turn 等待。名称不一致、同一 callId 重复执行或声明所属 step 已关闭的调用会明确失败；adapter 在 turn-end 时仍有未完成声明会让该 turn 以错误结束。等待由请求 signal、Agent dispose 或超时（常量 TOOL_CLAIM_TIMEOUT_MS，定义于 src/host/agent.ts）终止；工具执行阶段不受该超时限制。adapter 不需要也不应该为 step 切换做重试，只需保证 callId/name 与 assistant 声明一致并在原生调用取消时 abort signal；adapter 应在上一轮工具调用结果交回模型后再发送下一条 assistant 事件。
- external-tool（需要 externalTools 能力）：用于通用外部 harness 原生工具的主线展示，不调用 launch.tools.callTool，也不写 DSH tool-call 内容、tool/call 或 tool/result。adapter 先发 external-tool-call，携带 `{ id, name, kind, kindVersion, data }`；结束后发同 id 的 external-tool-result，携带 `{ id, kind, kindVersion, outcome, data }`，结果只保存结果侧字段。公共 kind 为 shell、read、write、edit_replace、edit_patch、fetch、file_search、content_search、web_search，各 kind 的 data 固定字段由 schema 校验；adapter 无法归类的工具使用 `kind: 'adapter_custom'`、`adapterCustomKindVersion` 和自定义 data，kindVersion 只表示标准 kind 的协议版本。调用与结果都通过 id 合并，outcome 的 status 固定为 completed、failed 或 cancelled，failed 的 error 非空，cancelled 可以保留取消前的部分 output；空字符串、null 与空数组各有明确含义，不使用可选属性表达空状态。公共工具协议没有 title 和 description 字段，description 只作为 shell 的私有字段。Hub 校验 id 唯一、结果必须先有调用且只能结束一次，kind 与版本必须与调用一致；turn 关闭时仍未结束的工具会由 Hub 以 failed 或 cancelled 补写结果。工具调用与结果都写入非 surface 的 plugin:agent-hub/timeline 记录，并进入 hub_session_activity 的工具活动条目。

adapter 自己的非工具条目通过 `timeline` 事件上报，entry 为 `{ type: 'adapter_custom', id, kind, kindVersion, data }`。Hub 写入同一个 plugin:agent-hub/timeline 记录，外层补 `timelineVersion: 1`；同一 id 再次写入时保持 kind 与 kindVersion 不变并替换 data；写入后 Hub 发出带 sessionId、seq 与完整 record 的 agent-hub/timeline Cordis 事件。

tools.listTools 返回当前 DSH tool step（活动 step 不存在时使用最近捕获的工具声明）的工具声明；结果 ContentBlock 可以是 text、image、file，由 adapter 转换为原生工具结果，附件字节通过 launch.attachments 读取。HarnessEvent 事件流与 tools.callTool/listTools 没有顺序保证，可以并发、乱序到达；Hub 负责等待声明就绪，不向 adapter 暴露 step 内部状态错误。创建和恢复时会打开 harness 以获取会话目录与配置，此时工具面已经可用。

Hub 在每个 step 与 turn 的关闭边界使用 DSH ToolCallRecovery 检查已声明但未闭合的 DSH tool-call：尚未写入 tool/call 的声明在 step/end 前补写符合 Session 修复规范的 TOOL_NOT_STARTED tool/result 错误，已开始但缺少结果的调用补写 TOOL_OUTCOME_UNKNOWN tool/result，保证 assistant 声明、tool/call、tool/result、step/end 与 turn/end 的关系始终闭合；adapter 在 turn-end 时仍有未应答 DSH 工具调用仍会以 HUB_EVENT_ERROR 结束 turn，但日志保留可读。此修复只覆盖新写入的 Hub 日志，已经落盘的不一致历史日志仍需另行修复。

### MCP、共享 skill 与 system prompt

- DSH 通过 MCP 向外部 harness 暴露 launch.tools 时，server 名固定为 `dsh`，工具名前缀固定为 `mcp__dsh__<name>`。包根导出常量 `HARNESS_MCP_SERVER_NAME = 'dsh'`、`HARNESS_MCP_TOOL_PREFIX = 'mcp__dsh__'` 与 `harnessMcpToolName(name)`，adapter 直接引用这些约定，不自行另起 server 名。工具名需要目标 harness 安全化时可改写 wire name，但 adapter 必须维护 wire name 与 DSH tool name 的映射，并把原始调用与结果按同一 callId 交回 launch.tools。
- Hub 拥有唯一的跨 harness 共享 DSH skill：源文件是 `skills/dsh/SKILL.md`（仓库内 `packages/plugins/dsh-agent-hub/skills/dsh/SKILL.md`），包内通过 `@plusls/dsh-agent-hub/skills/dsh/SKILL.md` 导出，运行中的 Host 也可调用 `ctx.agentHub.sharedSkill()` 或包根 `readSharedSkill()` 取得 `{ name, path, content }`（name 固定 `dsh`）。skill 说明 MCP 命名、工具发现和 DSH 原语边界。adapter 只负责按目标 harness 的 skill 挂载机制提供这一份文件（例如写入或指向目标 harness 的 skills 配置），不复制或改写说明，也不在每个 adapter 里另写一份。adapter 也可在各自 describeCatalog/listSkills 中暴露自身能力目录，但共享 DSH 说明只由 Hub 维护。
- `HarnessLaunch.systemPrompt` 是 Hub 用 DSH systemPrompt.assemble 组装的完整原生 DSH system prompt。自带成熟 system prompt preset 的外部 harness 应保留自身原生 preset，不应把它整段 append 到自己的 system prompt（会与原生提示重复，且其中工具说明与 `mcp__dsh__*` 命名不一致）；DSH 能力说明由上面的共享 skill 与 MCP 工具 description/schema 承担。需要原生 DSH system prompt 的 adapter 才使用 launch.systemPrompt。
- turn 进行中 `HubAgent.dispatchRuntimeUpdates` 只把变化的 runtime context 快照通过带 turnId 的 inject 输入送给 harness，输入中的消息带 `source: { kind: 'agent-hub-context', form: 'snapshot', sections }` 标记；system prompt 变化不会在中途再次注入完整 prompt。runtime context 快照同时以同一种 source 写入 DSH Session 日志。adapter 按 HarnessInput 的逐条 source 决定是否注入、转换或跳过；Hub 本身不对来源做过滤。

### 持久化

HarnessPersistence 是 {version: number, data: JSON} 版本化信封。launch.persistence.read() 返回上次保存的值，尚未保存时返回 null；write(value) 追加持久记录；数据结构和 lossless JSON 校验在宿主执行，版本迁移由 adapter 负责。adapter 应在原生句柄出现或变化时写入，恢复、fork、import 时以句柄为准，不能从 DSH Session id 推导。缺少句柄导致恢复失败时必须报错，不能静默新建原生会话。

fork 子 Session 首次打开时 persistence.read() 返回父句柄，adapter 完成原生分支后写入子句柄。import 会话的初始句柄来自注入参数，之后同样归 adapter 管理。

### 交互

launch.interactions.request(request, signal) 支持：

- questions：结构化问题与选项，返回 selected 与 custom
- plan：计划审阅，返回 approved 与 feedback
- form：字段表单，返回 values
- permission：actions 列表，响应 decision、actionId、updatedInput、reason

请求由共享 schema 校验并在 DSH userQuestions UI 呈现。交互不要求存在打开的 turn，后台或 turn 之间到达的请求也可以向用户询问；请求信号与会话生命周期合并，存在打开 turn 时也合并该 turn 的中止信号。权限请求不读取 DSH Session approval policy，也不受 never 策略影响，始终作为 adapter 自己的权限交互呈给用户；选中动作的 input 作为 updatedInput 返回。权限交互写 approval/asked 与 approval/decided 审计事件；取消或 dispose 会中止等待并 fail closed：cancelled 或 unavailable。结构化问题、表单与计划不复用 approval 审计。

## 生命周期、Checkout、fork 与导入

- adapter 在创建、恢复、fork、revert、import 发布 Session 前打开 harness，读取会话目录与当前配置并确定 selection；之后模型切换与配置变更都作用在同一 live 会话上。冷 Session 读取不会隐式打开原生进程，只返回持久化的 selection 与 config，因此没有 catalog。
- Hub Session 在 announce 之前显式写入全通权限事件（permission/preset 为 danger-full-access、sandbox/mode 为 danger-full-access、approval/policy 为 never），让 dsh-auto-review-default 视为创建方已提供显式权限而跳过，DSH 权限预设的默认填充也保留它；恢复旧 Hub Session 时把非全通的权限事件纠正为全通。外部 harness 在 DSH 侧固定全通：经 MCP 桥调用的 DSH 工具不经过 DSH approval 与 auto-review；外部 harness 原生工具的权限由 adapter 自己的权限模式决定，adapter 发起权限交互时经上述 Hub userQuestions 通道询问用户。
- 取消只中断当前 turn，Hub 等待 adapter 的 turn-end 完成收尾；interrupt 与进程终止分开。dispose 幂等释放进程。adapter 注销返回的 Promise 等待其名下 Agent 与 harness 释放完成。
- Hub 插件卸载或 Agent 释放时 dispose harness，Session 日志保留；重新加载后 ctx.agents.resume() 回到 adapter，并回传持久化句柄。未消费的 fork/revert/import 来源记录在 Session plugin record 中，宿主重启后仍按原 origin 打开。
- startAgent、importSession 与 describeCatalog 的目标选择：HubTargetLocation 是 { kind: 'caller' }、{ kind: 'checkout', checkoutId } 或 { kind: 'directory', cwd } 的互斥判别联合；省略 target 等价于 caller，使用调用方 Session 在 SQLite 中的 Checkout。没有调用 Session 时不能使用 caller；工具层的扁平 checkoutId/cwd 入参在工具边界校验转换为 HubTargetLocation，同时提供两者会被拒绝。普通 Session 也可作为调用方，但插件加载后新建且未显式绑定的 Session 不会自动取得 Checkout，以调用方身份使用时需要显式选择 checkout 或 directory。HubStartAgentPayload 按 runtime 拆为判别联合：dsh 分支只有可选 mode，不含 fork 或 config.providerOptions；adapter 分支才包含 fork 与 HarnessLaunchConfig。普通 start 必须提供初始用户消息。
- Checkout 有独立主键，记录规范路径作为默认工作目录，同一路径可以登记多个 Checkout；每个新 Checkout 必须归属一个已存在的 Workspace：显式 workspaceId 必须存在且路径属于该 Workspace，未指定时按同路径或最长祖先 Workspace 匹配，匹配不到则通过 workspaceRegistry.create(path) 新建 Workspace，不再产生未分组 Checkout；cwd 创建入口要求目录已经存在，不自动 mkdir。Hub SQLite 的 sessions 表保存每个主 Session 的 checkout_id 唯一归属，恢复与状态查询都从该表读取，不从 Session 日志或 cwd 猜测；普通 DSH 原生 Session 的 adapter_type、adapter_id、origin 为 null，Hub adapter Session 同时保存 adapter 类型、实例 id、创建来源 origin 和 Session 创建时间 created_at。Checkout 标题可以为 null，持久化也使用 null：null 表示跟随该 Checkout 第一个创建 Session 的实时标题，Session 标题为空或缺失时展示回退路径目录名；空白字符串标题在写入前归一为 null，旧 SQLite 记录中的空白标题在读取时也自动归一为 null。Session 标题变化不再写回 Checkout。归档的 Checkout 不能用于新 Agent；创建失败会回滚自动创建的 Checkout 与本次关系。
- Checkout 归档级联其未归档成员 Session：写入 Checkout archived 标记前，先按原生 workspaceRegistry 归档尚未归档且仍存在的成员，并触发 DSH session 归档、adapter archive 与停止活动流程；成员存在 workspace/session-activity 且调用方未声明 stopActivity 时整体拒绝，UI 的预览接口先列出活动并在确认后带 stopActivity 执行。本次连带归档的成员 id 批次写入 SQLite checkout_archive_batches 表；任何成员归档失败会取消归档本次已归档成员并保持 Checkout 未归档。取消归档 Checkout 只恢复该批次中仍处于归档状态的成员，不恢复之前单独归档的成员；部分恢复失败会报错并在批次中保留失败成员以便重试。关系边的普通绑定与删除不级联 Session 归档。首个绑定到 Checkout 的 Session 是首会话：原生或 Hub 入口归档首会话时按 Checkout 归档语义处理，先归档其余未归档成员，最后归档首会话，并标记整个 Checkout 归档；Hub 通过包装 workspaceRegistry.archiveSession 覆盖 DSH 原生 Session 菜单与快捷键入口，活跃且未声明 stopActivity 时沿用 workspace/session-active 拒绝。归档顺序保证 worktree 所有者首会话最后归档，DSH worktree 服务后续清理检查能看到目录已无未归档引用。取消归档不负责重建已被 DSH worktree 清理的目录：跟随 DSH 默认行为，目录存在则继续在原目录工作，不存在时下一次 ensure 退回 Session header.cwd 记录的项目目录并追加 workspace-root/change。
- 插件加载时扫描一次持久化和 live 的主 Session（排除 subagent、side 来源），已绑定 Checkout 的 Session 完全跳过：不检查目录、不回填 workspaceId、不更新路径。未绑定的主 Session 若尚未开始任何 turn（包括已归档的空白会话）跳过，不创建空 Checkout；其中未归档且带待创建 Checkout 记录的 blank Session 恢复为待创建记录；已经写入日志并已开始首轮的待创建会话（例如 Host 在登记前重启）按记录的标题、工作区和工作树元数据补建 Checkout。其余未绑定主 Session 按当前目录建 Checkout：path 使用 Session 当前可取得的目录，标题保持 null 跟随该 Session，workspaceId 优先取待创建记录或 Session 的 DSH Workspace 归属，否则按路径匹配或新建 Workspace，按 sessionId 幂等；扫描时已经归档且有内容的 Session 仍创建 Checkout 并直接标记 archived=true，其工作树目录若已被 DSH 归档清理回收，仍按日志中的最后目录登记，不要求目录存在，kind 与 workspaceId 按工作树创建事实、项目 Workspace 归属或路径前缀判定；未归档会话目录不存在则跳过并记录警告。状态读取、启动、导入、revert 或目录查询都不会触发扫描；插件加载后新建的普通 Session 不再等下次加载，而是在首轮 turn/start 时自动创建 Checkout 并绑定（空白阶段不建，subagent/side 与已归档会话跳过）。Sidebar 的 Checkout 新建按钮通过 createCheckoutSession 优先复用该 Checkout 内当前目录与目标目录一致的未启动普通 Session，没有可复用时创建新 Session；有项目 Workspace 时先在项目 Workspace 创建 Session（header.cwd 为项目路径并归属项目 Workspace），再通过 workingDirectory 切换到 Checkout 路径，随后绑定 Checkout 归属；失败时撤销归属并归档新 Session。Hub Agent 创建失败时会释放 Agent、撤销本次 Checkout 创建并归档已经落盘的失败 Session，避免留下可见的空白 Session。
- 新建 Checkout 复用会话新建 Hero：Hub 通过 beginPendingCheckout 在项目 Workspace 创建或复用一个 blank 原生 Session，并在 Session 日志写 `plugin:agent-hub/pending-checkout` 记录和 HubState.pendingCheckouts；点击时只创建这个 blank Session 和待创建记录，不创建 Checkout。Hero 通过 `conversation.input.dock` 增加标题与“跟随会话标题”字段，发送首条消息时把这一个字段请求发给 Host 保存标题。真正创建 Checkout 发生在首轮 turn/start：Hub 根据 Session 当前工作目录登记 Checkout（路径等于项目 Workspace 时为 local；位于 worktree 或子目录时为 worktree），只保存 path、workspaceId、kind、title 和 archived，不保存分支或基准分支信息，登记后绑定并删除待创建记录。Hub 在 `conversation.hero.workspace` 用更低 priority shadow 原生工作区控件：普通会话委托 `workspace.picker` Factory 保持原生选择器行为；待创建 Checkout 会话与已绑定 Checkout 的会话显示锁定只读标签“项目 / Checkout（或新 Checkout）”，悬停显示路径和锁定说明，并通过 anchorRef 隐藏原生芯片，不能切换 Workspace。已有 Checkout 中的新会话隐藏 Forge 原生 Hero 工作树开关，避免在 Checkout 内再套一层；待创建 Checkout 的 Hero 保留该开关，直接复用 Forge 的 requestWorktree 和首会话工作树创建流程。
- DSH worktree 联动复用 DSH experimental worktree 与 Forge 流程：新建 Checkout 的 Hero 保留 Forge“新建工作树”、基准分支与分支名组件，第一条消息发送时由 Forge hold 调用 worktrees.create 创建分支和 worktree 并切换当前目录，失败或取消时保持消息挂起并按 Forge 进度卡处理；Hub 不在 Host 侧直接创建、复制或删除 Git worktree，也不在 Checkout 记录中保存分支信息，分支事实来源是 Git 与创建会话日志。首轮 turn/start 后 Hub 读取 worktree/created 的 path，用于判定并登记 kind=worktree 的 Checkout；未创建工作树时登记路径等于项目 Workspace 的 local Checkout。归档清理跟随 DSH worktree 默认行为：首会话在 Checkout 归档流程中最后归档，worktree 服务发现没有其他未归档引用且目录干净时自动回收目录并保留分支，有未提交改动、锁定或分支不一致时保留；Hub 不设置 retainOnArchive，也不自己实现 worktree 删除。取消归档不重建已回收目录，跟随 DSH 默认：目录仍存在则继续在原 worktree 工作，目录缺失时下一次 ensure 退回 header.cwd 的项目目录并写入 workspace-root/change。Checkout 目录只表示该需求注册时的工作目录，不要求成员 Session 的当前工作目录始终等于它：原生会话可以按 DSH 规则切换工作目录，外部 harness 会话则在切换自己进程目录后上报 cwd 事件；两者都不会让 Hub 修改 Checkout 的 path、kind、成员归属或拆分 Checkout。

- fork：hub_start_agent 必须显式设置 fork=true，必须提供初始用户消息，且调用方必须是 Hub Session；fork 只能使用源 Session 的 adapter。需要 adapter fork 能力。子 Session 复制源 Session 到最后一个 completed turn 的 DSH 事件，origin 为 fork，通过父 persistence 创建原生会话并写入自己的句柄；初始消息作为普通用户消息进入子 Session 并启动第一个 turn。fork 不成为 subagent、不建立所有权与依赖边，出生关系只记录 creator 来源。
- DSH 原生 fork：普通 Session 经 Session Controller fork 后由 Hub 绑定到源 Session 相同的 Checkout。Hub Session 的原生 fork 在 Host 侧先校验源 adapter 的 fork 能力，不支持时直接拒绝且不创建子 Session；支持时按 Hub fork 协议用 adapter 原生 fork 创建同一 Checkout 的子 Hub Session（复制源日志到最新 completed turn 或请求给出的 atSeq，无初始消息，origin 为 fork）。Hub 自绘的会话菜单（右侧 Agents 成员行、侧栏注意力队列行）按 adapter fork 能力显示或隐藏“分叉会话”，同时提供置顶、重命名、已读标记、复制 Session ID 和归档；DSH 原生聊天分支按钮、原生 Session 菜单与快捷键的按能力隐藏不由 Hub 接管。
- revert：adapter 在 assistant 消息上提供 revertToken；Hub 把该 assistant 消息以及此后仍沿用最近有效 token 的用户消息写入 SQLite session_revert_points（sessionId、messageId、restoreToken），不支持的模型消息不写记录。revert 时按 messageId 从 Session 日志定位消息：用户消息分叉到承载该消息的 turn 之前，assistant 消息分叉到该消息本身；只要求 revertConversation 能力。子 Session 继承源 Checkout 与前缀中可用的恢复点，清空继承的待处理 inbox，不自动启动新 turn。DSH core 没有原地 revert API，conversation revert 是 DSH 事件前缀分叉加 adapter 原生恢复的组合。
- import：需要 history 与 resume 能力。Hub 通过 listSessions 暴露原生摘要，importSession 按句柄读取历史，用 DSH 官方消息构造器生成合法 seed，再创建普通 Session；必须选择或创建 Checkout，不自动发送初始消息。origin 为 import，后续 resume 使用 record 来源。
- DSH 自带 agents.createFromData 的 create 模式不会把 Hub Session 变成历史分叉；Hub Session 的 fork 统一走 hub_start_agent(fork=true)。createFromData restore 模式继续负责恢复已有 Hub Session 数据。
- adapter 未安装时 resume 明确失败，历史仍可通过只读接口读取。
- 归档检查把 adapter activity 合并为 harness 活动族；活动查询失败拒绝归档。归档停止依次取消 turn、stopActivity、等待空闲并释放 harness；归档与取消归档分别调用 adapter.archive 与 unarchive。unarchive 失败会保留归档状态。

## UI 与时间线

左侧导航由 Hub 客户端组件接管 `sidebar.workspaces` slot：内置 WorkspaceBrowser 保持已注册但不渲染。树顶部固定注意力队列，列出所有等待交互的主 Session；运行中会话折叠为带计数的分组；两者都为空时整段隐藏。Hub 按 HubState 的 Workspace 顺序与 Checkout.workspaceId 分组，仅渲染 Workspace → Checkout：Workspace 可展开收起并保存本地状态，父行保留等待、运行、未读与失败计数；Checkout 行相对 Workspace 向右缩进，行首预留状态槽显示等待、运行中、未读（绿点）与失败（红点）计数，各状态独立统计（任意成员运行都会显示旋转指示器，不会因同组有已完成成员而丢失），之后是分支检查点图标（与 Workspace 文件夹图标区分）与标题，路径放在 title 提示，标题为 null 时跟随首个成员 Session 的实时标题（Session 标题缺失时回退路径目录名），当前会话所属 Checkout 高亮；点击 Checkout 打开其当前 Session，否则打开排序最前的等待/运行/最近更新主 Session；空 Checkout 通过 createCheckoutSession 复用或创建普通 DSH blank Session 后打开；悬停 Checkout 行的新建按钮显式创建或复用 blank Session；Workspace 行的新建 Checkout 按钮通过 beginPendingCheckout 创建或复用该 Workspace 下的 blank 原生 Session，并打开新会话 Hero；侧栏标题栏提供与原生一致的项目添加按钮，实现通过 directory.browser Factory 复用原生目录选择流程并调用 workspaces.create 登记 Workspace，随后用 uiWorkspace.startSession 打开该 Workspace 的空白新会话，不立即创建 Hub Checkout（首轮 turn/start 才自动登记）；不提供路径输入，标题与“跟随会话标题”字段显示在 `conversation.input.dock` 的待创建卡片中，发送第一条消息时保存字段，首轮开始后由 Hub 按当前工作目录登记 Checkout 并绑定；左侧不展开 Agent 列表；同一路径多个 Checkout 分别成行；Checkout.archived 为 true 时默认从左侧树隐藏，侧栏标题栏的归档图标可切换到已归档 Checkout 列表，点击已归档 Checkout 打开取消归档确认，确认后恢复该 Checkout 及其级联批次成员。带项目 Workspace 的 Checkout 在新建或恢复 Hub/native Session 时优先在项目 Workspace 创建或绑定（header.cwd 为项目路径并归属项目 Workspace），再通过 workingDirectory 切到 Checkout 路径，避免子目录或 worktree Checkout 被 DSH 按精确路径分到单独的 Workspace；没有项目 Workspace 时仍回退到 Checkout 路径对应的 DSH Workspace attach，子目录路径不存在同名 Workspace 时通过 workspaceRegistry.create 创建。Hub Hero 工作区控件由 Hub 用更低 priority shadow 原生控件：普通会话委托原生 `workspace.picker` Factory，待创建或已绑定 Checkout 的会话显示锁定只读标签且不能切换。已有 Checkout 中新建会话时隐藏 Forge 的 Hero 工作树开关；待创建 Checkout 的 Hero 保留并复用 Forge 工作树组件。Hub 侧栏的项目分组仍由 Checkout.workspaceId 的前缀规则维护。

右侧会话 Session Panel 的 Agents section 显示当前 Checkout 的显示名称、路径、成员 Agent 列表（等待/运行/未读状态、相对时间、当前高亮）、切换操作与新建普通 Session 入口；该 section 对 subagent 和 side 会话隐藏；数据来自 HubState 的 checkout.sessionIds，DSH Session 列表、原生 Session 状态与 Workspace 归档集合分别经 useSessions、useSessionStatus、useWorkspaces 标准 hook 读取；Hub 状态在 Session 列表变化或插件动作后重新读取，读取本身不创建归属。section 标题通过 `conversation.session.panel.section.actions` 显示等待、运行与空闲计数；成员超过 6 条时通过原生 `conversation.session.panel.fold` 折叠为前 5 条加“显示其余 N 个 / 收起”；成员行悬停显示详情卡（标题、路径、状态与相对时间），并绑定原生 `session` contextMenu 与行尾 `contextMenu.button`（重命名、标记已读或未读、fork、复制 Session id、归档或取消归档等原生操作）。Hub 注册 `contextMenu` 目标 `agent-hub-checkout`：右侧 Checkout 概览行、左侧 Checkout 行右键打开 Checkout 菜单（新建会话、重命名对话框、复制路径、归档或取消归档），注意力队列行右键打开原生 Session 菜单。归档 Checkout 时，本地空闲 Checkout 直接级联归档；存在活动成员或 worktree Checkout 时打开确认弹窗，列出活动会话与活动族，确认后带 stopActivity 停止并归档，worktree 检查显示 DSH worktree 清理提示；管理页的 Checkout 归档按钮走同一流程。

composer 的运行时控件位于模型选择器前。发送首条消息前，blank 普通 Session 与 blank Hub Session 都可以在原生与各 harness 之间切换；服务端按旧会话当前工作目录创建目标 blank Session（不要求等于 checkout.path），解除旧 Session 的 Checkout 归属并归档它、释放旧 Hub live Agent，再打开新 Session，旧 Session 不会继续作为可见成员，Checkout 归属与路径保持不变。已有草稿时控件拒绝切换并提示先发送或新建会话，避免静默丢草稿。首条消息发送后运行时固定，控件不再渲染，换运行时需要新建会话；窄容器下限制下拉 chip 宽度并折叠带图标的权限标签，避免把 composer 右侧控件挤出换行。模型、权限与运行时下拉菜单运行时复用 `@deepseek-ai/dsh-client-ui-primitives/client` 的 Menu，与原生菜单使用同一浮动卡片、行高、勾选标记与键盘交互。Hub Session 的模型选择通过 conversation.input.model 槽的 Hub 控件完成：同一个 chip 展示模型名与推理强度，菜单分组选择模型与模型声明的 reasoningEfforts，切换模型或推理强度都调用 selectModel({ model, reasoningEffort })，切模型优先使用目标模型的 defaultReasoningEffort，普通 Session 保留原生模型选择器。Hub Session 的权限模式通过 conversation.input.permission 槽的 Hub 控件使用原生权限 chip 外观展示 adapter catalog.modes，并通过 configure 修改 mode，普通 Session 保留 DSH 原生权限控件。Session panel 中 Hub 的 Harness 与 Checkout section 使用原生 Session Panel 的行结构；客户端运行时复用 `@deepseek-ai/dsh-client-ui-primitives/client` 的 Modal、Menu、Button、Input、Checkbox、Tag、SegmentedTabs、HoverCard、StateDot、writeClipboard、relativeTime 与图标，成员行悬停详情通过原生 `conversation.session.panel.details` Factory 渲染，Hub 只保留业务布局和样式，不运行时导入其他 client feature 包的值。

Session panel 的 Harness 区域读取 /api/agent-hub/session，只显示 adapter 标识与状态、刷新按钮和 adapter catalog.controls 声明的 providerOptions 控件；模型、推理强度与模式选择都只在 composer，Session panel 不再重复这些控件与只读提示。cold Session 没有 live catalog，不渲染 providerOptions 控件。conversation revert 通过 Hub Session 用户消息和模型输出消息底部的官方操作栏按钮执行，只有 adapter 声明 revertConversation 且消息已有恢复点时显示；Hub 只在主视图为 Hub Session 时注册 `rewind-retract` 与 `agent-hub-revert` 槽位条目，普通原生会话保留官方 rewind。对应的 HTTP revert action 与 hub_revert_agent 管理工具继续接受 messageId。Hub 的 LLM provider 不向 DSH 全局模型选择器公布模型，Hub Session 的 composer 模型选择由 conversation.input.model 槽的 Hub 选择器负责。管理页采用原生 DSH 一级页面布局（960px 内容列、28px 顶部标题行、行列表与标签），只保留 adapter 状态与 warnings、每个 adapter 的原生会话导入，以及 Checkout / 已归档 Checkout 过滤列表（路径、类型、归档状态）；管理页不再提供新建 Checkout、刷新按钮、标题自动标签或归档按钮，仅对已归档 Checkout 提供取消归档操作，归档与新建入口统一在侧栏。HubState 由插件级共享 store 维护：Host 通过 /api/agent-hub/events SSE 推送 adapters-changed、agents-changed、state-changed 以及 Session 归档/取消归档事件；浏览器同时监听同页 postAction 广播、窗口焦点/可见性恢复与网络恢复；刷新请求在 60ms 窗口合并，已有请求在途时最多登记一次后续重跑，所有组件共享同一快照，避免重复请求和旧响应覆盖。Hub 会话与原生 fork 的 Checkout 归属、菜单 fork 能力控制等细节见上文。原生会话导入必须显式选择或创建 Checkout。

所有时间线数据只用于前端展示，统一通过 DSH Session 的 plugin:agent-hub/timeline record 持久化，不进入模型上下文。plugin record data 统一为 `{ timelineVersion: 1, type, ... }`：工具调用与结果分别使用 type=external-tool-call 和 type=external-tool-result，公共字段为 id、kind、kindVersion（adapter_custom 使用 adapterCustomKindVersion）以及 name（仅调用），结果另带 outcome；kind 私有字段放在 data 中，标准 kind 固定字段且不保留扩展字段，adapter_custom 的 data 由 adapter 定义。adapter 非工具事件使用 type=adapter_custom，字段为 id、kind、kindVersion、data。append-only 日志按类型与 id 折叠，调用与结果按同一 id 合并为一条主线节点，adapter_custom 同一 id 更新为最新 data；锚点序号保持首次出现的事件。

客户端把统一时间线注册为 conversation.chat.node 的 agent-hub-timeline 节点，Session Panel 不再渲染时间线列表。标准工具卡片参考 DSH ui-tool 的 ToolRow 与 BashRow，使用 @deepseek-ai/dsh-client-ui-primitives/client 的 DisclosureRow、TextShimmer、TerminalBlock、DiffBlock、图标和 conversation 文案按 kind 渲染：shell 使用终端卡片并展示 exitCode，write 与 edit_replace 使用 diff 卡片，edit_patch 与其余工具使用 IN/OUT 卡片。adapter 可按以下出口注册自定义渲染器，优先级高于通用卡片：

```ts
registerHarnessExternalToolRenderer(adapterType, toolName, adapterCustomKindVersion, (props) => ReactNode)
registerHarnessTimelineRenderer(adapterType, kind, kindVersion, (props) => ReactNode)
```

自定义工具渲染器接收 `{ adapterType, sessionId, seq, view }`，view 包含原始调用与可选结果；adapter_custom 非工具事件渲染器接收 `{ adapterType, sessionId, seq, id, kind, kindVersion, data }`。同一匹配键重复注册报错，返回注销函数。`adapterType` 不写入时间线条目，客户端根据 sessionId 从 HubState.sessionAdapters 查询；该列表由 Host 从 SQLite sessions 表读取，包含冷会话，去掉按 sessionId 前缀猜测 adapter 的逻辑。元数据尚未加载、没有对应渲染器或 adapter 自定义工具没有专用渲染器时，显示通用展示卡片。

## 存储

关系与会话元数据写入插件自己的 SQLite 数据库，不注册也不读取 profile 的 storage backend 或 routes；sessions 表以 sessionId 为主键保存 Session→Checkout 归属和 adapter Session 元数据（adapter_type、adapter_id、origin、created_at），一个 Session 只属于一个 Checkout。agent_hub 域当前版本 6，兼容打开 v4/v5 以执行启动迁移链：保留 `v5-drop-checkout-branches`，新增 `v6-adapter-session-state`；缺失的新表由当前 schema 在打开时创建，checkouts.workspaceId 必填，旧 checkout_sessions 表不再声明或读取。历史 Session 日志元数据已在一次性离线迁移中处理；运行时不再解析或写入旧 plugin:agent-hub/session、config、persistence 记录。插件在私有 Cordis 作用域打开 agent_hub domain；默认路径是 $DSH_HOME/agent-hub.sqlite，可在 profile patch 覆盖：

```yaml
- id: dsh-agent-hub
  config:
    path: /path/to/agent-hub.sqlite
```

Session 日志仍是通用会话与时间线展示数据的来源。Hub 在 Session 日志写入 plugin:agent-hub/timeline：timeline 保存统一版本化的工具调用、工具结果与 adapter 自定义事件。外部工具调用与结果不再写独立插件记录，全部进入 plugin:agent-hub/timeline。会话元数据（adapter_type、adapter_id、origin、checkout_id、created_at）、adapter 配置（permission_mode、options_json）、adapter 原生恢复句柄（adapter_resume_protocol_version、data_json）和消息恢复点（sessionId、messageId、restoreToken）分别保存在 Hub SQLite 的 sessions、session_adapter_configs、session_adapter_resume_handles 和 session_revert_points 表，不写入 Session 日志。模型选择由 DSH 的 model/selection 事件保存。会话目录只存在于 live HarnessSession，不写入日志。Checkout 的 id、路径、必填 workspaceId、可空 title、kind、archived、createdAt、归档状态以及关系图数据都在插件自己的 SQLite；checkout_sessions 已并入 sessions.checkout_id；fork/revert/import 的新 Session 建立新行并继承来源与原生恢复句柄，fork/revert 子会话还复制前缀中可用的恢复点，卸载与重启后保持。native harness 的完整会话细节仍在 harness 自己的存储中，Session 只保存展示条目与仍在日志中的上述记录。

## 限制
- HarnessLaunch 中的 tools、interactions、attachments、persistence 都是进程内能力对象；adapter 对原生 harness 提供任何跨进程通道时，负责把协议错误、取消、断连与清理映射回这些对象。只有原生 harness 能直接接受对象或 MCP 配置时才能省掉额外 bridge；这点不影响 adapter 必须支持的事件、turn、配置和持久化契约。

- 普通 start、fork 必须携带初始消息；startBlankAgent 只创建无首条消息的 blank Hub Session，供首次发送前切换运行时使用；import 与 revert 不会自动发送消息。DSH 原生界面触发的 Hub Session 历史分叉没有初始消息与 Checkout 选择，因此明确拒绝，统一使用 hub_start_agent。

- 首次发送前切换 blank Session 的运行时无法复用同一个 Session id：DSH 的 blank Session 已持有 live Agent，公共 API 没有替换 Agent 或拦截首条发送的扩展点。Hub 按旧会话当前目录创建目标 blank Session，并把旧 blank 解除 Checkout 归属后归档（旧 Hub blank 同时释放 live Agent）；两者可互相切换，Checkout 归属与路径不变；旧 Session 仍可在 DSH 归档数据中恢复，但不再是 Checkout 成员。替换失败时恢复旧 Session 的 Checkout 归属并归档新目标 Session。
- fork 要求同 adapter 的原生上下文继承能力，Hub 不生成摘要 fallback；不支持原生 fork 的 adapter 只能普通 start。
- 原生子会话不映射为 DSH Session；adapter 内部 subagent 只存在于原生 runtime。
- Hub Session 的 assistant 内容来自 adapter 事件翻译，不经过 DSH LLM 调用；Hub 注册的 LLM 路由只保留 provider 身份与显示名，不提供全局模型目录，直接请求会明确失败。DSH 原生模型菜单因此不会列出 Hub 会话的模型，模型与推理强度选择入口是 composer 的 Hub 模型控件。
- system prompt 在打开 harness 时传入，组装前先确定模型变量：优先使用 Session 已记录或本次请求的模型；尚未确定且 adapter 支持 describeCatalog 时先查询目录取得默认配置，不写入 Session。launch.systemPrompt 是完整原生 DSH prompt，自带原生 preset 的外部 harness 不应整段追加，而应挂载 Hub 共享 skill 并使用 MCP server dsh 的工具说明。当前 runtime context 在每个 turn 开始前以带 turnId 的 inject 输入发送，变化时同样 inject；system prompt 变化不会在中途注入完整 prompt。模型目录在 live HarnessSession 上查询，adapter 应让 describe() 足够轻量；创建前查询结果不持久化。工具声明每次通过 tools.listTools 获取，变化时 adapter 主动重新读取。已保存的模型若从目录消失，历史与冷读取仍然可读，但 turn 会明确失败，直到用户选择新模型。
- 统一时间线条目只在 Session 主线的 conversation.chat.node agent-hub-timeline 节点渲染，Session Panel 不展示时间线列表；外部 harness 的原生工具调用通过 external-tool 事件写入 plugin:agent-hub/timeline，不进入 DSH 模型表面或工具管线；adapter 可按 adapterType、工具名和版本注册自定义工具渲染器，或按 adapterType、kind 和版本注册 adapter_custom 非工具事件渲染器。
- Checkout 管理 Hub 分组、Checkout 归属、归档标记与归档成员批次，不直接创建或清理 DSH worktree；所有创建与恢复路径（原生新建、Hub start/blank/fork/revert/import/resume）在 Checkout 有项目 Workspace 时先在项目 Workspace 创建或归属会话（header.cwd 为项目路径并挂到项目 Workspace），再通过工作目录投影切到 Checkout 路径；adapter 启动与 describeCatalog 读取当前工作目录，Hub Agent 初始切目录不向外部 harness 注入 working-directory 通知。DSH 原生会话切换目录不受 Hub 拦截，外部 harness 会话通过 cwd 事件上报自行切换后的目录，Hub 同步 DSH workingDirectory；Checkout 路径固定在登记时的工作目录，不随成员目录变化或拆分成员；左侧树不依赖原生 WorkspaceBrowser。
- Checkout 路径固定表示需求的工作目录：插件加载扫描未绑定 Session 时，用该 Session 当时当前目录（live 读 workingDirectory，冷读最后一条 workspace-root/change）建立 Checkout；新建待创建 Checkout 时在首轮开始时按 Session 当前目录登记。登记之后成员 Session 自己切换目录不会改写 Checkout 路径、工作树元数据或成员归属。Hub Agent 的工具列表不暴露 enter_worktree/exit_worktree，callTool 也拒绝这些调用；外部 harness 自己切换目录时通过 cwd 事件让 Hub 同步 DSH workingDirectory（不向 harness 注入目录变更通知），Hub 不通过 DSH workingDirectory 反向移动外部 harness 进程目录；需要在另一个 worktree 工作时使用普通 Session，或在外部 harness 中切换后上报 cwd。
- 不把 Hub Agent 映射为 subagent 或 side Session；自动 Checkout 扫描只处理主 Session，并跳过已绑定 Checkout 的主会话与未开始 turn 的空白主会话（无论是否归档）。Checkout 可见性只由自身的 archived 标记决定：没有 Session 的未归档 Checkout 持续显示，扫描时为归档有内容 Session 创建的 Checkout 已归档因此不显示。
- 关系图只记录事实，不做生命周期级联；storage 无跨进程变更推送，UI 每次请求读取当前快照。
- 原生会话导入依赖 adapter 提供历史；历史为空会失败。导入保留原生句柄，并按标题规范化规则写入摘要标题，不保证 adapter 原生 runtime 已启动。通过 cwd 新建 Checkout 时标题保持 null，跟随导入 Session 的标题；显式选择已有 Checkout 时不改名。

## 从 git 安装

```sh
dsh plugin --profile web add 'github:plusls/dsh-plugins#<commit>&path:/packages/plugins/dsh-agent-hub'
```

首次安装按报错给出的 allowBuilds 键授权构建。开发验证运行 pnpm check；pnpm run verify:install 检查 git 安装与构建产物。
