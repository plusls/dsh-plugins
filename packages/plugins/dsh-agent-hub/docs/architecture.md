# dsh-agent-hub 系统架构与技术决策

本文档面向插件维护者，说明 `dsh-agent-hub` 的内部模块划分、数据权威边界，以及核心生命周期设计背后的工程原因与取舍。

## 一、整体模块分层与数据边界

![系统模块分层与数据权威边界](./assets/system-architecture.svg)

宿主端（`src/host/`）采用从底向上的单向无环依赖结构，由薄门面 `AgentHubService`（`src/host/service.ts`）统一完成生命周期装配：

1. **基础状态层**：`HubRelations`（独占读写插件私有 SQLite 域 `agent_hub`，保存归属树、归档批次、出生与依赖关系、adapter 元数据、配置、恢复句柄与回退点）、`AdapterRegistry`（维护已注册适配器与状态缓存）、`DraftCoordinator`（持有内存草稿、运行时与配置，并串行化草稿变更）与 `LiveAgentPublisher`（管理在线 `HubAgent` 实例的构造、挂载与销毁）。
2. **领域编排层**：平级模块各司其职，互不反向回调。
   - `SessionGroupManager`（`src/host/session-group.ts`）：集中管理 owner 解析、归属树写入与 `changeOwner`、Workspace 成员 attach/detach、继承环境与 worktree 工作目录解析、草稿提交、创建失败清理，以及级联归档与批次恢复。
   - `session-identity`（`src/host/session-identity.ts`）：按在线实例与 `adapter_sessions` 记录判定会话运行时；保留 ID 命名空间判断单独封装为早期阶段函数，不参与常规类型识别。
   - `SessionLifecycle`（`src/host/session-lifecycle.ts`）：负责原生与外部会话的创建、外部历史导入、同适配器分叉、消息级回退，以及冷会话恢复校验与按 `sessionId` 的单飞去重。
   - `SessionOperations`（`src/host/session-operations.ts`）：负责在线与冷态会话快照枚举、归属过滤、活动流裁剪、单次前置 `describe()` 配置变更、跨会话消息投递与受管会话取消。
3. **单会话翻译引擎层**：`HubAgent`（`src/host/agent.ts`）实现标准 DSH `Agent` 接口，内部由 `HarnessConnection`、`HubTurnDriver`、`HubTurnStream`、`HubToolHost`、`HubToolClaims`、`HubInteractions` 与 `HubInbox` 协作，将外部进程协议实时映射为 DSH 会话事件。
4. **受控宿主桥接层**：由于 DSH 上游暂未内置多运行时工厂路由、草稿首条消息分流与归档级联钩子，插件将必要的方法包装集中隔离在 `src/host/dsh-compat/` 目录中；客户端对应的提交、命令可见性、侧栏过滤与空白页归属查询包装隔离在 `src/client/dsh-compat/`。所有动态宿主服务（`workspaceRegistry`、`sessionController`、`commands`、`workingDirectory`、`worktrees`）均在调用时动态获取，禁止在构造函数缓存死引用，保证插件热重载安全。

## 二、关键技术决策与取舍原因

### 1. Agent 归属树与 Workspace 成员分离

![会话归属与生命周期](./assets/session-group-lifecycle.svg)

- **决策**：`session_group_members` 只有 `session_id` 与 `parent_session_id` 两列，不保存时间戳、环境、路径或 Workspace ID。没有记录表示会话直属 Workspace；只有 Hub 创建的会话才可能写入该表。会话的 Workspace 沿 owner 父链解析，下级 Agent 不加入 Workspace 成员列表。
- **原因**：Workspace 成员关系是 DSH 原生概念，由 `workspaceRegistry` 拥有；Hub 只额外表达“由哪个 Agent 管辖”。把路径和环境重复存进 Hub 会与 DSH 的 Workspace 环境及 worktree 状态形成第二份真相。
- **owner 解析与更换**：共享 `SessionOwner` 类型为 `{ kind: 'agent', sessionId }` 或 `{ kind: 'workspace', workspaceId }`。Hub 创建下级默认 owner 为调用者 Agent；只有 owner 为 Workspace 时才 attach 到 Workspace，owner 为 Agent 时会写入或更新归属行并在必要时 detach Workspace。换 owner 与提升统一为 `changeOwner`：目标为 Agent 时更新归属行并 detach Workspace，目标为 Workspace 时删除归属行并 attach 到沿 owner 链继承的 Workspace。同一 Workspace 内保持单父无环；跨 Workspace 换 owner、挂到自身或下级、自身或目标存在归档祖先、会话自身已归档时明确报错。插件不新增 ownership 权限模型。
- **环境继承**：下级 Agent 的 cwd 按正常 DSH Session 语义沿 owner 链解析继承 Workspace 环境的主目录；如果 worktree 插件存在且父会话在插件管理的 worktree 中，则 cwd 使用该 worktree 路径。Hub 不保存路径、不伪造环境，也不对原生环境变更做额外防御检查。
- **客户端归属视图**：`src/client/ownership.ts` 从 `describe()` 的 `sessionGroups`、`workspaces` 与草稿 owner 解析归属链路；`src/client/dsh-compat/hub-view-bridge.ts` 包装客户端 `sessions.list` 与 `workspaces.list` 快照，保留完整 `ids` 与 `blank`，仅把被隐藏会话的客户端摘要 `origin` 视为 `subagent`、补上 Hub 父会话供原生面包屑展示，让原生侧栏列表与搜索结果不显示它们，并仅为 DSH 空白页与归属查询的 `sessionIds.includes` 补充继承 Workspace 的匹配。Workspace 成员数组的迭代、长度和 Host 数据均不变，子 Agent 仍不会 attach 到 Workspace；桥接用 `sessions.list.set` 拦截把视图写回底层 store 的引用计数更新，并通过底层 store 的变更通知热重载前后所有订阅者；`HubHeaderLineage` 接管 Hub 子 Agent 的头部归属槽位提供面包屑与同级/下级切换菜单，`HubWorkspacePicker` 按 Hero 所属实例的 `data-conversation-session` 识别会话，用分段省略的只读归属标签替换原生工作区选择器并只隐藏 worktree 创建标签、保留分支信息，Workspace 标题优先读取原生 `workspaces` 列表；`hub-status-bridge.ts` 沿归属链把运行中下级的状态传给所有上级会话，供侧栏与 Agents 面板显示。新建草稿成功后先在客户端记住待确认归属，避免打开到权威快照到达之间闪回普通会话。
- **数据迁移**：存储域版本 v9 兼容 v7 与 v8。旧 `checkouts` 中的成员关系以 `firstSessionId` 为根（缺失时取最早成员）写入 `session_group_members`，其余成员作为根的直接下级；旧 `sessions` 的 adapter 元数据转入 `adapter_sessions`；旧 `checkout_archive_batches` 按根写入 `session_archive_batches`。迁移同时修正 Workspace 成员关系：根保留或加入原 Checkout 对应的现存 Workspace，非根成员从 Workspace detach。旧表数据在迁移末尾清空。旧 schema 仅保留在 `src/host/legacy-storage.ts` 供迁移读取。

### 2. 草稿会话、创建提交与 Forge 工作树时序

- **运行时在草稿输入框选定**：新建入口不弹出提前选择运行时的菜单，只创建一个空白 DSH 会话作为草稿占位，并在 `DraftCoordinator` 登记 owner、运行时与配置。占位始终属于目标 owner 解析出的环境，不写入归属树。输入框右下角的运行时控件是可切换下拉框：原生运行时使用 DSH 原生模型菜单，adapter 运行时由 Hub 调用 `describeCatalog()` 渲染模型、推理强度与权限菜单；切换运行时只更新内存草稿和目标配置，不创建 adapter 会话或进程。adapter 的 `providerOptions` 通过客户端插槽 `agentHub.draft.providerOptions` 由 adapter 插件自己渲染编辑界面。浏览器端同一会话的运行时、配置、标题和提交经 `src/client/draft-session.ts` 的串行队列依次执行。同一 owner 已有未提交草稿时直接复用该会话，adapter 提交后仍空白的占位也按 owner 复用，避免连续新建累积空白会话。
- **原生 Workspace 新建入口**：客户端 `src/client/dsh-compat/workspace-new-session-bridge.ts` 包装 `uiWorkspace.startSession`，把普通新建转成 Workspace owner 的 `beginDraftSession` 草稿并立即登记待确认归属后打开，客户端归属视图在宿主成员更新到达前也能识别该草稿所属 Workspace 并预填原生工作区控件；带初始内容、预设或显式草稿替换语义的调用保留原生实现。管理页的原生会话导入使用 Workspace owner。
- **发送前不创建 adapter 会话**：点新建后不写 Hub SQLite 的 `adapter_sessions` 记录，也不启动任何 adapter 进程或生成 `hub-*` 壳；内存草稿记录 owner、运行时与 adapter 草稿配置。之所以先有一个空白 DSH 会话，是因为 DSH 的输入框、模型与权限插槽和 Forge 选项必须挂在 Session 上；它只是界面占位，未启动轮次时 DSH 自己会隐藏并复用。进程若在此时重启，Hub 草稿作废，没有归属记录的空白会话仍由 DSH 管理。
- **命令可见性**：adapter 会话与 adapter 草稿只保留 adapter 自己声明的命令与 skill；DSH 宿主命令和客户端斜杠命令在宿主 `commands` 过滤层与客户端命令守卫两处隐藏，草稿阶段不执行斜杠命令，正式 adapter 会话中 adapter 命令仍按 DSH 命令路径交给 adapter。
- **回车时按运行时分流**：浏览器端草稿发送在进入 DSH 前检查草稿运行时。原生运行时直接交给 DSH 原有 `turn/start` 路径提交归属；adapter 运行时经 Hub HTTP `submitDraftPrompt` 创建正式 adapter 会话，把草稿配置、首条消息（含附件引用）以及 `rpcId` 与规范化后的 `clientTimeZone` 转交新会话，HTTP 响应返回新 Session 身份，发送页面在 Composer 结算后切到新会话，原空白 DSH 占位不经过 DSH 的 prompt 接受流程，因此保持空白、不产生回显并继续留给 DSH 复用。宿主仍在 `sessionController.prompt` 上安装桥接作为兜底：原生调用保留请求级 `this.ctx.invocation` 上下文，adapter 调用同样按原生方式构造消息来源，并从 invocation 读取 `principal` 写入来源。adapter 正式会话在创建提交时即完成归属绑定，不再由 `HubTurnDriver` 在首轮补提交。
- **创建提交与 Forge 时序**：原生草稿在 `turn/start` 按目标提交归属；存在未决 Forge 请求时等 `agent/pre-step` 创建 worktree 并切换目录后再提交。adapter 会话在创建握手完成后把占位会话当前生效的 Forge 请求记录复制到新会话，并在写主记录前完成归属绑定；pre-step 后请求仍未决时归还认领、结束本轮并保留消息。无主目录状态的建树前拒绝不得丢失输入。
- **重开新目录连接**：按下发送后，Forge 在 `agent/inbox/inserted` 阶段通过 `runMaintenance` 创建新 worktree、切换会话当前目录并写入 `plugin:worktree/created` 记录。进入首轮且 `user/message` 已写入日志后，外部子进程的操作系统启动目录无法从外部原地修改，必须关闭旧目录连接并在新 worktree 目录重开（`HarnessConnection` 识别主动重连替换，抑制旧事件流结束回调以免误杀当前首轮）。连接重开前会话已完成创建提交和归属绑定，即便外部 CLI 在新目录启动失败，会话也已正式入库，用户既可重试发消息，也可直接归档该会话触发 DSH 回收刚建出的 worktree。
- **提交顺序与失败语义**：所有 `mode: create` 的会话在握手前写入初始 adapter 配置（`initializeSessionRecord`）与 `model/selection`，握手期间按需写恢复句柄；提交阶段补写导入会话的初始句柄，再执行 `beforeCommit`（先绑定归属，再复制回退点），最后写 `adapter_sessions` 主记录；发布成功后才注册 live handle 并发出事件。主记录提交并发布后，首条消息或出生关系记录失败保留会话与成员关系并返回实际 Session ID；发布前失败回滚归属变更、清理暂存数据并归档失败会话。导入会话在握手期间没有重写恢复句柄时，提交阶段补写初始句柄以便冷恢复。
- **冷恢复**：只有可信 `origin: new`、无恢复句柄且日志没有任何 `step/start` 时才用 `create`，否则必须走 `resume`。

### 3. 级联归档与批次恢复

- **决策**：`session_archive_batches` 主键为 `session_id`，值为本次随该会话一起归档的直接下级 ID 列表。归档只有归档不删除：归档时按归属树递归收集尚未归档的下级，通过包装后的 `workspaceRegistry.archiveSession` 入口按顺序归档，并对有新增子级的会话写入批次行；已归档的子级跳过，下级递归写入自己的批次行，没有子级时不建行。原生整组归档入口 `archiveAllSessions` 同样进入级联流程，对 Workspace 的全部直属根统一种树归档。
- **恢复**：恢复只允许从归档根开始，按批次递归恢复本次伴随归档的子级并删除批次行；如果归档根之外仍有归档祖先，单独恢复子节点会被拒绝。批次中记录的会话若已不在归档状态，恢复视为数据不一致并报错。全部恢复成功后才删除批次；中途失败时按逆序重新归档已恢复节点，保留批次以便重试，并报告回滚失败。归档已归档的会话、恢复未归档的会话、存在归档祖先恢复子节点、归档状态换 owner 均明确报错。
- **原因与并发**：DSH 原生归档接口只接收单个 `SessionId`，且没有批处理语义。用归属树加上“本次直接子级”批次记录，可以准确恢复一次级联归档的范围，同时保留用户之前已单独归档的子会话。归属绑定、换 owner、单会话归档、整组归档与恢复共用 `SessionGroupManager` 的同一串行队列，并在持有队列后重新校验 owner 链归档状态；预检活动状态，未显式传入 `stopActivity: true` 且子树存在运行活动时抛出 `WorkspaceActiveSessionError`。归档写入阶段的普通失败按逆序恢复已归档会话并清理已写入的批次，不做两阶段 pending 状态。
- **桥接方式**：`installWorkspaceArchiveBridge` 包装 `WorkspaceRegistry` 的原生 `archiveSession`、`unarchiveSession` 与 `archiveAllSessions` 方法，向 `SessionGroupManager` 提供绕过包装直接调用原生方法的入口，避免递归调用自身；卸载时恢复原方法，热重载安全。

### 4. 数据权威性、双运行时唤醒与消息级回退

- **会话类型识别**：常规类型判定看在线或创建中的 `HubAgent` 与 `adapter_sessions` 记录中的 `adapterType`，不从会话 ID 解析运行时或 `adapterId`。`hub-` 只是保留的 ID 命名空间，单独封装为早期阶段判断函数，仅用于未提交残留、记录冲突检查和原生创建边界；原生 `agents.create` 与 `createFromData` 拒绝占用该命名空间，`createFromData` 在移交前失败会先关闭 `data`。客户端从 `HubState` 的显式运行时字段取 adapter 与状态，不检查 ID 前缀。
- **外部权威源与唯一 `adapterId`**：外部会话的推理上下文保存在外部 harness 自身存储中，DSH 日志仅作界面展示与检索投影。每个外部会话自创建起绑定唯一固定的 `adapterId`，严禁跨适配器接续；原适配器未启用时明确报错并完整保留数据库记录与恢复句柄。
- **原生冷会话唤醒契约**：管理工具（`hub_send_message`、`hub_configure_agent`）操作冷态原生 DSH 会话时，优先通过宿主 `typert` 注册的 `agent` lookup（由 `SessionController` 提供）唤醒会话，确保单飞去重、`installModelSelection` 以及会话原有的 `agentPreset`（专属工具、技能与提示词）完整挂载。
- **消息级回退（Revert）存储**：恢复点按 `(sessionId, messageId) -> restoreToken` 保存在 SQLite `session_revert_points` 表中，不污染 DSH 会话事件流。仅对每轮首步用户消息（绑定上一轮末的恢复点）与模型回复消息记录恢复点，忽略中途插话的 `steer` 消息以免上下文边界错位；命中轮末最后一条回复时保留该轮闭合的 `step/end` 与 `turn/end`。

### 5. 信任边界唯一校验、类型不变量与状态同步优化

- **校验边界准则**：遵循“不自己手写校验轮子；该校验的外部边界统一用标准 Zod，内部已校验数据直接信任 TypeScript 静态类型”。运行时 Zod 校验严格限制在四个入口：SQLite 域表读写、同源 HTTP 请求体、AI 工具扁平参数、以及外部第三方 adapter 返回值。Web 客户端（`src/client/`）仅做 `import type` 纯类型引用，不打包 Zod 运行时。
- **消除非法状态与哨兵值**：互斥业务分支（如在线与冷态 `HubSessionState`、`dsh` 与 `adapter` 快照及启动参数、`turn-end` 与交互审批响应、`SessionOwner` 与工具参数）一律使用判别联合类型表达；数据快照中确需表达缺失时统一使用带业务注释的显式 `T | null`，清退用空字符串 `""` 或特殊名称冒充默认项的哨兵值，仅在创建与局部修改入参中保留 `?`（`undefined`）表示“调用方未指定”。
- **高频路径止血**：`AdapterRegistry` 缓存最近测活状态，日常高频 `describe()` 直接读取内存缓存，仅在注册、管理页刷新、工具查询与启动会话前执行实时 `adapter.status()` 探测；`getSessionState` 在线分支直接读取内存实例（零磁盘历史文件读取），前端按 `sessionId` 共享单份状态订阅并由 SSE `session-changed` 增量驱动刷新。
- **统一会话读取入口**：通用读取通过 `ctx.sessionQuery.observeSession()` 完成，live 会话直接读内存快照，冷会话复用 DSH 按 persistence 实例与 revision 缓存的冷读数据；冷读补出的崩溃恢复 `turn/end interrupted` 只用于说明未闭合轮次，不会出现在 live 会话读取中。只有 `fork`/`revert` 需要可 fork 的持久化只读数据时，才先 flush live 会话并显式打开持久化数据；通用查询路径禁止直接调用 `sessionData.open({ mode: 'read' })`。

## 三、暂缓演进的独立事项

- **外部会话 `fork` 的历史中间截断**：`fork` 现在只把父恢复句柄作为只读握手来源，不再写入子会话自身恢复句柄；从历史中间节点截断分叉仍只保留给消息级 `revert` 与后续专项重做。
