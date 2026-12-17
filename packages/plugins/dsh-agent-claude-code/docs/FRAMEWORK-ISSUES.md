# 接入 Claude Code 时发现的 Agent Hub 框架问题

以下问题只记录，不在本插件里修改 `packages/plugins/dsh-agent-hub`。已在新 Hub 中修复的条目已移除，剩余条目按影响排序。

## 1. Hub 存储协议升级缺少迁移，插件直接无法激活

最新 a2fc837 为 Checkout 增加必填 `titleSource`，同时把 storage domain 版本从 2 升到 3，并移除了原来允许的 `compatibleVersions: [1]`。storage-sqlite 对这种版本不匹配直接拒绝打开整个 unit，因此宿主重启或热重载后 Agent Hub 报 `kv unit 'agent_hub' is stamped version 2 on the medium, incompatible with descriptor version 3`，插件激活失败，依赖 agentHub 服务的 adapter 也全部 pending。用户唯一恢复办法是停止宿主、删除整个 SQLite 后重启，运行中删除文件也不会替换已打开的旧连接；Checkout、归档与关系数据全部丢失；本插件两次被迫删库都与此有关。建议为 domain 提供版本迁移，或至少把 `titleSource` 改为可选并保留兼容读取与实际迁移路径。

修复点：`relations.ts` 的 hubDomainSpec 版本与 `schema/storage.ts` 的 checkoutRecordSchema。

## 2. 权限交互缺少会话级放行和持久规则

Hub 的 permission response 只有 allowed-once、rejected、cancelled、unavailable，没有 Claude Code `PermissionResult` 的 `updatedPermissions`，也没有会话级 allow；原生权限 suggestions 无法表达成 Hub 交互结果。另外 HubInteractions 仍要求当前 turn 的 signal，后台权限请求会失败。本插件为把审批统一交给 DSH tools pipeline，让 canUseTool 只放行 MCP 工具、拒绝原生工具，但这说明 Hub 的 harness permission 交互与 tools pipeline 审批职责重叠。建议明确唯一审批链，并扩展权限响应支持持久规则。

修复点：`schema/interactions.ts`、`interactions.ts`。

## 3. Session record 协议版本未随不兼容变更升级

最新 Hub 在 `protocolVersion: 1` 下从 strict `session record` 移除了 `checkoutId`，并把 Session→Checkout 归属迁到插件 SQLite 的关系表；此前 839727e、93958df 创建的 Session record 带有 `checkoutId`，读取时会被 strict schema 拒绝，冷恢复、getSessionState、fork/revert 都失败，没有迁移路径或可识别版本号。该协议还新增过 describeCatalog、turnId、附件读取、in-process 工具桥、revert origin 等需要 adapter 配合的不兼容字段。建议不兼容记录变更时提升 `HARNESS_PROTOCOL_VERSION` 或提供迁移，至少在解析旧 record 时返回可处理的迁移错误。

修复点：`schema/records.ts`、`records.ts` 的解析路径与协议版本管理。

## 4. Checkout 的 Workspace 归属与 DSH Workspace 成员规则不一致

新 Hub 在登记 Checkout 时先调用 `WorkspaceRegistry.resolveByPath()`，失败后按路径前缀找最近的 Workspace 作为 `workspaceId`，但发布 Session 时只用 `resolveByPath(checkout.path)` 再调用 `attachSession()`；`resolveByPath` 只做精确路径匹配，DSH 的 `attachSession()` 也要求 Session cwd 与 Workspace path 完全相等。结果是 cwd 位于 Workspace 子目录的 Checkout 在 Hub 状态和前端的 Checkout.workspaceId 里归属该 Workspace，却不会成为 DSH Workspace 成员，只留下一条 warning。两条归属规则需要统一：要么嵌套路径也提供 DSH 成员方案，要么明确 workspaceId 只用于 Hub 分组并把文档语义与 warning 写清楚。用户在 Hub 侧栏的 worktree Checkout 行新建普通会话时，Hub 的 createCheckoutSession 调用 Host controller 直接创建 blank Session，只在这三个地方做精确匹配 attach；worktree 子目录匹配失败后，会话不属于任何 DSH Workspace，DSH Hero 页面的 WorkspaceChip 找不到所属 Workspace，就把工作区按钮显示为“选择工作区”并要求用户手动选择，尽管该会话 cwd 和 Hub 侧栏都已指向同一个 Checkout。startBlankAgent 与 publish 路径同样只做精确匹配。

修复点：`service.ts` 的 checkout 登记路径匹配与 `session-lifecycle.ts` publish 的 workspace attach。