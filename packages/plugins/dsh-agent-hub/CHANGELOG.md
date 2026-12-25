# @plusls/dsh-agent-hub

## 0.3.0

### Minor Changes

- 26b8c8b: 新增 `hub_list_workspaces` 工具，列出所有 Workspace（含空 Workspace）的 `workspaceId`、`title` 和 `defaultEnvironmentId`。
- 5c48354: 重构 `@plusls/dsh-agent-hub` 的会话归属：移除 Checkout 概念、旧扫描与 `hub_list_checkouts`，改用 `session_group_members` 归属树、`session_archive_batches` 级联归档批次与 `adapter_sessions`；创建、导入与检查工具共享 `owner` 参数并新增 `hub_change_owner`；存储域升级到 v9 并迁移旧 Checkout 数据；原生侧栏恢复，右侧 Agents 面板展示下级 Agent 树，原生 Workspace 新建入口接入 Hub Workspace 草稿。
- 6249309: `hub_start_agent` 新增 `worktree` 参数，按原生 worktree 请求流程在首条消息前创建新工作树，并等待创建成功或失败后返回；支持指定新分支名 `name` 与基点 `from`。

### Patch Changes

- fd115f1: 完善子 Agent 界面与运行状态：新增头部归属面包屑与树形 Agent 切换菜单，运行中下级沿归属链把上级会话同步标为运行中；新建页保留 Git 分支信息并只隐藏 worktree 创建选项，归属链路按段省略；修复隐藏会话摘要伪造 origin 导致草稿页运行时选择器不显示的问题；修复状态订阅跨卸载重装与归属提示问题。
- 2685ecb: 草稿壳会话统一为目标 Workspace 主目录下的空白 DSH 会话：原生草稿提交时壳会话直接成为正式会话，模型、权限、preset、plan 与标题等状态由 DSH 原生流程保留，Hub 在首轮提交归属；adapter 草稿提交时新建正式 adapter 会话并转交草稿配置与 Forge 请求，壳保持空白或清理后复用。壳按 Workspace 复用活动与冷空白会话并排除交互写入的脏壳，owner 位于 worktree 时只切换壳的当前工作目录；补齐草稿壳不能作为 owner、显式认领复用的原生草稿、客户端会话目录等待与本地草稿记忆。

## 0.2.0

### Minor Changes

- 3ef8393: 适配 DSH 0.4.0-alpha.1：`engines.dsh` 与 `@deepseek-ai/dsh-*` 依赖范围改为 `^0.4.0-0`（不再支持 0.3），cordis 改为 `~4.2.2-alpha.3`，schemastery 改为 `~3.20.2-alpha.3`。
- 3ef8393: 适配 DSH 0.4 的 Workspace 与 Agent API：改用工作区环境目录与 `resolveBySession` 查询归属，补全 `Agent.wake`，恢复统一走 `agents.resume` 并简化 `createFromData`，迁移 worktree 请求记录与 Cordis 服务键，修正主目录变更后的 Checkout 归属与空 `wake()` 语义；adapter 会话上的 host side chat fork 暂时禁用，待后续设计。
