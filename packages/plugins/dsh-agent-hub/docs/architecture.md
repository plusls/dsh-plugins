# dsh-agent-hub 系统架构与技术决策

本文档面向插件维护者，说明 `dsh-agent-hub` 的内部模块划分、四类数据的权威边界，以及核心生命周期设计背后的工程原因与取舍。

## 一、整体模块分层与数据边界

![系统模块分层与数据权威边界](./assets/system-architecture.svg)

宿主端（`src/host/`）摒弃多层透传包装，采用从底向上的单向无环依赖结构，由薄门面 `AgentHubService`（`src/host/service.ts`）统一完成生命周期装配：

1. **基础状态层**：`HubRelations`（独占读写插件私有 SQLite 域 `agent_hub`，成员记录只插入不覆盖）、`AdapterRegistry`（维护已注册适配器与状态缓存）、`DraftCoordinator`（统一持有内存草稿、Workspace 占位池、待建组目标与提交幂等记录，并串行化草稿变更）与 `LiveAgentPublisher`（管理在线 `HubAgent` 实例的构造、挂载与销毁）。
2. **领域编排层**：平级模块各司其职，互不反向回调。
   - `CheckoutManager`（`src/host/checkout-manager.ts`）：集中管理 `Checkout` 建组与首成员提交、路径与工作区归属、内存草稿会话的首条消息提交、原生会话启动收编、启动清理、以及整组归档与成员提交共享的串行锁与首会话尾置归档。
   - `session-identity`（`src/host/session-identity.ts`）：按在线实例与 Hub 记录判定会话运行时；保留命名空间判断单独封装为早期阶段函数，不参与常规类型识别。
   - `SessionLifecycle`（`src/host/session-lifecycle.ts`）：负责原生与外部会话的创建、外部历史导入、同适配器分叉、消息级回退，以及冷会话恢复校验与按 `sessionId` 的单飞去重。
   - `SessionOperations`（`src/host/session-operations.ts`）：负责在线与冷态会话快照枚举、活动流裁剪、单次前置 `describe()` 配置变更、跨会话消息投递与受管会话取消。
3. **单会话翻译引擎层**：`HubAgent`（`src/host/agent.ts`）实现标准 DSH `Agent` 接口，内部由 `HarnessConnection`、`HubTurnDriver`、`HubTurnStream`、`HubToolHost`、`HubToolClaims`、`HubInteractions` 与 `HubInbox` 协作，将外部进程协议实时映射为 DSH 会话事件。
4. **受控宿主桥接层**：由于 DSH 上游暂未内置多运行时工厂路由、草稿首条消息分流与归档前级联钩子，插件将必要的方法包装集中隔离在 `src/host/dsh-compat/` 目录中；客户端对应的提交与命令可见性包装隔离在 `src/client/dsh-compat/`。所有动态宿主服务（`workspaceRegistry`、`sessionController`、`commands`、`workingDirectory`）均在调用时动态获取，禁止在构造函数缓存死引用，保证插件热重载安全。

## 二、关键技术决策与取舍原因

### 1. 固定归属模型与单表非空契约

- **决策**：正式开始工作的主会话（含原生 `dsh` 与外部 `adapter`）自归属某个 `Checkout` 起终生不变；运行中切换子目录只更新该会话自身的工作目录投影，不改变所属 `Checkout`；归档也不解除成员关系。SQLite `sessions` 表是唯一成员提交点，`checkout_id` 严格非空必填；`CheckoutRecord.firstSessionId` 在创建时绑定首成员后永久不变，标题回退、首会话归档与归档排序都只使用该字段。
- **原因**：产品语义上不存在“正式会话退出当前 Checkout 单飞”的操作；空白会话与 `subagent` 本就不归 `Checkout` 管辖。成员关系写入后不可变，`bindSessionCheckout` 与 adapter 会话写入只允许插入，已有记录一律报错；插件不提供解绑、恢复成员快照或级联删除成员的接口。仅未提交暂存数据的清理接口保留，且会拒绝删除已提交成员的附属数据。
- **提交顺序与失败语义**：所有 `mode: create` 的会话先在内存完成握手、写出 `model/selection` 并 flush，再按 `Checkout(firstSessionId)`、adapter 配置、恢复句柄或回退点、最后 `sessions` 主记录的顺序提交。提交前失败只清理本次未提交的暂存数据和本次新建的空 `Checkout`；提交后失败保留成员、附属数据和可重试会话，并返回实际目标 ID。
- **空组与旧库清理**：正式 `Checkout` 至少一个成员。数据库只兼容从上一版 v7 升级，v8 迁移为所有非空旧组按旧 `created_at` 再 `sessionId` 顺序补齐 `firstSessionId`；更早版本需要先离线整理成 v7 再启动。启动清理会删除零成员 `Checkout`、孤立归档批次以及没有主记录的配置、恢复句柄和回退点。

### 2. 纯内存草稿会话、复用 Forge 工作树与首轮重连时序

![草稿会话与 Forge Worktree 生命周期](./assets/checkout-lifecycle.svg)

- **运行时在草稿输入框选定**：所有新建入口（Workspace 行新建、Checkout 行新建、右键菜单、右侧面板新建）都不再弹出运行时的提前选择菜单，只创建一个 Workspace 根目录下的空白 DSH 会话作为草稿占位，并在 `DraftCoordinator` 登记提交目标（新建 Checkout 记录 `workspaceId` 与可选 Checkout 标题，已有 Checkout 记录 `checkoutId`）。占位始终属于 Workspace，不写入 Checkout 成员，也不随提交目标改变目录。草稿输入框右下角的运行时控件是可切换下拉框：原生运行时使用 DSH 原生模型菜单，adapter 运行时由 Hub 调用其必备的 `describeCatalog()` 渲染模型、推理强度与权限菜单；切换运行时只更新内存草稿和目标配置，不创建 adapter 会话或进程。同一 Workspace 内优先复用仍空白的占位会话，可跨 Checkout 共用；原生草稿提交时才把该会话绑定到目标 Checkout 并切换目录，adapter 正式会话创建后原占位仍在 Workspace 根目录保持空白，供同 Workspace 的后续新建继续复用。浏览器端同一会话的运行时、配置、标题和提交经 `src/client/draft-session.ts` 的串行队列依次执行。adapter 的 `providerOptions` 通过客户端插槽 `agentHub.draft.providerOptions` 由 adapter 插件自己渲染编辑界面，Hub 提供草稿配置与写入接口。
- **发送前不创建 adapter 会话**：点新建后不写 Hub SQLite 的 `sessions` 成员记录，也不启动任何 adapter 进程或生成 `hub-*` 壳；内存草稿记录目标、运行时、可选标题与 adapter 草稿配置。之所以先有一个空白 DSH 会话，是因为 DSH 的输入框、模型/权限插槽和 Forge 选项必须挂在 Session 上；它只是界面占位，未启动轮次时 DSH 自己会隐藏并复用。进程若在此时重启，Hub 草稿作废，没有成员记录的空白会话仍由 DSH 管理。
- **命令可见性**：adapter 会话与 adapter 草稿只保留 adapter 自己声明的命令与 skill；DSH 宿主命令和客户端斜杠命令在宿主 `commands` 过滤层与客户端命令守卫两处隐藏，草稿阶段不执行斜杠命令，正式 adapter 会话中 adapter 命令仍按 DSH 命令路径交给 adapter。
- **回车时按运行时分流**：浏览器端草稿发送在进入 DSH 前检查草稿运行时。原生运行时直接交给 DSH 原有 `turn/start` 路径提交成员；adapter 运行时经 Hub HTTP `submitDraftPrompt` 创建正式 adapter 会话，把草稿配置、首条消息（含附件引用）以及 `rpcId` 与规范化后的 `clientTimeZone` 转交新会话，HTTP 响应返回新 Session 身份，发送页面在 Composer 结算后切到新会话，原空白 DSH 占位不经过 DSH 的 prompt 接受流程，因此保持空白、不产生回显并继续留给 DSH 复用。宿主仍在 `sessionController.prompt` 上安装桥接作为兜底：原生调用保留请求级 `this.ctx.invocation` 上下文，adapter 调用同样按原生方式构造消息来源，并从 invocation 读取 `principal` 写入来源。新建 Checkout 的 adapter 首轮仍由 `HubTurnDriver` 在首轮提交成员。
- **首轮提交与 Forge 时序**：原生草稿没有未决 Forge 请求时，由 `turn/start` 按目标提交成员；存在未决 Forge 请求时等 `agent/pre-step` 创建 worktree 并切换目录后再提交。adapter 草稿在回车创建正式会话时把占位会话里当前生效的 Forge 请求记录复制到新会话，再由新会话 `HubTurnDriver` 在首轮或 `pre-step` 后完成 Checkout 建组与成员提交。pre-step 后请求仍未决时归还认领、结束本轮并保留消息与草稿状态。无主目录状态的建树前拒绝不得丢失输入。
- **为什么首轮必须“先建组入库、再重开新目录连接”**：按下发送后，Forge 在 `agent/inbox/inserted` 阶段通过 `runMaintenance` 创建新 worktree、切换会话当前目录并写入 `plugin:worktree/created` 记录。进入首轮且 `user/message` 已写入日志后，外部子进程的操作系统启动目录无法从外部原地修改，必须关闭主目录旧空壳并在新 worktree 目录重开连接（`HarnessConnection` 识别主动重连替换，抑制旧事件流结束回调以免误杀当前首轮）。在此之前必须先按新目录建好 `Checkout` 并完成 SQLite 入库，这样即便外部 CLI 在新目录启动失败，该会话也已正式归属新建的 `Checkout`，用户既可重试发消息，也可直接归档该 `Checkout` 触发 DSH 回收刚建出的 worktree。
- **启动清理**：完成数据库迁移后、安装宿主桥接、工具与 HTTP 以及对外开放状态查询之前执行启动恢复；期间只挂载内部的 `turn/start` 缓冲监听并在恢复完成后补扫。没有成员记录的 `hub-*` 会话是未提交残留，直接归档；可信的已启动原生主会话补建 Checkout，若仍存在未决 Forge 请求则跳过并记录，不按旧目录建组；下一轮 `agent/pre-step` 建树并切换目录后再完成绑定。随后清理零成员 Checkout 与没有主成员记录的孤立附属数据。冷恢复只有可信 `origin: new`、无恢复句柄且日志没有任何 `step/start` 时才用 `create`，否则必须走 `resume`。

### 3. 保留“首会话最后归档”以衔接 DSH 工作树自动回收

- **决策**：创建 `Checkout` 时绑定的首成员记录为 `firstSessionId`，创建后永久不变（未自定义 `Checkout` 标题时默认跟随其标题）。归档未归档的 `Checkout`、或从 DSH 原生入口归档首会话时，统一先归档其余未归档成员，最后归档首会话。`sessionIdsOfCheckout` 只用于展示与枚举，不再以排序第一位推断首会话。
- **原因**：DSH 原生归档接口只接收单个 `SessionId`，且 DSH 的 `WorktreeReclamation` 将创建者身份记在首会话日志上，仅在创建者归档那一刻检查是否还有其他未归档会话引用同一目录。如果先归档首会话，检查时同组其他成员仍未归档，目录会被保留，后续再归档其他成员也不会重新触发回收检查。将首会话固定在批次末尾归档，无需侵入修改 DSH `worktree` 服务即可获得准确的自动回收行为。
- **部分取消归档的可见性取舍**：取消归档 `Checkout` 时，若部分成员恢复成功、个别成员恢复失败，保留失败名单在 `checkout_archive_batches` 供重试，同时保持 `Checkout.archived = false`，确保已恢复的活跃会话能够在侧边栏正常显示。

### 4. 数据权威性、双运行时唤醒与消息级回退

- **会话类型识别**：常规类型判定看在线或创建中的 `HubAgent` 与 `sessions` 记录中的 `adapter_type`，不从会话 ID 解析运行时或 `adapterId`。`hub-` 只是保留的 ID 命名空间，单独封装为早期阶段判断函数，仅用于未提交残留、记录冲突检查和原生创建边界；原生 `agents.create` 与 `createFromData` 拒绝占用该命名空间，`createFromData` 在移交前失败会先关闭 `data`。客户端从 `HubState` 的显式运行时字段取 adapter 与状态，不检查 ID 前缀。
- **外部权威源与唯一 `adapterId`**：外部会话的推理上下文保存在外部 harness 自身存储中，DSH 日志仅作界面展示与检索投影。每个外部会话自创建起绑定唯一固定的 `adapterId`，严禁跨适配器接续；原适配器未启用时明确报错并完整保留数据库记录与恢复句柄。
- **原生冷会话唤醒契约**：管理工具（`hub_send_message`、`hub_configure_agent`）操作冷态原生 DSH 会话时，优先通过宿主 `typert` 注册的 `agent` lookup（由 `SessionController` 提供）唤醒会话，确保单飞去重、`installModelSelection` 以及会话原有的 `agentPreset`（专属工具、技能与提示词）完整挂载。
- **消息级回退（Revert）存储**：恢复点按 `(sessionId, messageId) -> restoreToken` 保存在 SQLite `session_revert_points` 表中，不污染 DSH 会话事件流。仅对每轮首步用户消息（绑定上一轮末的恢复点）与模型回复消息记录恢复点，忽略中途插话的 `steer` 消息以免上下文边界错位；命中轮末最后一条回复时保留该轮闭合的 `step/end` 与 `turn/end`。

### 5. 信任边界唯一校验、类型不变量与状态同步优化

- **校验边界准则**：遵循“不自己手写校验轮子；该校验的外部边界统一用标准 Zod，内部已校验数据直接信任 TypeScript 静态类型”。运行时 Zod 校验严格限制在四个入口：SQLite 域表读写、同源 HTTP 请求体、AI 工具扁平参数、以及外部第三方 adapter 返回值。Web 客户端（`src/client/`）仅做 `import type` 纯类型引用，不打包 Zod 运行时。
- **消除非法状态与哨兵值**：互斥业务分支（如在线与冷态 `HubSessionState`、`dsh` 与 `adapter` 快照及启动参数、`turn-end` 与交互审批响应、`HubTargetLocation` 定位）一律使用判别联合类型表达；数据快照中确需表达缺失时统一使用带业务注释的显式 `T | null`，清退用空字符串 `""` 或特殊名称冒充默认项的哨兵值，仅在创建与局部修改入参中保留 `?`（`undefined`）表示“调用方未指定”。
- **高频路径止血**：`AdapterRegistry` 缓存最近测活状态，日常高频 `describe()` 直接读取内存缓存，仅在注册、管理页刷新、工具查询与启动会话前执行实时 `adapter.status()` 探测；`getSessionState` 在线分支直接读取内存实例（零磁盘历史文件读取），前端按 `sessionId` 共享单份状态订阅并由 SSE `session-changed` 增量驱动刷新。
- **统一会话读取入口**：通用读取通过 `ctx.sessionQuery.observeSession()` 完成，live 会话直接读内存快照，冷会话复用 DSH 按 persistence 实例与 revision 缓存的冷读数据；冷读补出的崩溃恢复 `turn/end interrupted` 只用于说明未闭合轮次，不会出现在 live 会话读取中。只有 `fork`/`revert` 需要可 fork 的持久化只读数据时，才先 flush live 会话并显式打开持久化数据；通用查询路径禁止直接调用 `sessionData.open({ mode: 'read' })`。

## 三、暂缓演进的独立事项

- **外部会话 `fork` 的历史中间截断**：`fork` 现在只把父恢复句柄作为只读握手来源，不再写入子会话自身恢复句柄；从历史中间节点截断分叉仍只保留给消息级 `revert` 与后续专项重做。
