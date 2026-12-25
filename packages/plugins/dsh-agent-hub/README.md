# @plusls/dsh-agent-hub

`@plusls/dsh-agent-hub` 为 DeepSeek Harness（DSH）提供两项核心能力：

1. **Agent 归属树（session_group）**：以普通 DSH Session 为归属单位，记录会话由哪个 Agent 管辖；没有管辖父级的会话直属 Workspace，不额外保存路径或环境。
2. **通用外部 Harness 接入框架**：将 Claude Code、Codex 等外部 Agent 包装为标准的 DSH `Session`，直接复用 DSH 的会话界面、输入框、附件、斜杠命令、审批弹窗与跨会话协作工具。

```text
Workspace（项目仓库）
├── Session A  排查线上问题（DSH 原生运行时）
└── Session B  代码交叉审查（外部 Adapter 运行时）
    └── Session C  补充回归测试（由 Session B 管辖的下级 Agent）
```

## 主要功能与日常用法

### 1. 会话归属与新建流程

- **原生侧栏**：插件不再接管 DSH 侧栏，Workspace 与 Session 的导航、新建、右键菜单、归档与恢复均使用 DSH 原生界面；由 Agent 管辖的下级会话和 Agent 直属草稿不出现在原生侧栏的未分组或 Workspace 列表中，提交后的下级会话在右侧 Agents 面板按归属树展示。草稿壳会话是目标 Workspace 主目录下的空白 DSH 会话，只承载 DSH 前端与 Workspace 的 worktree 分支信息；原生草稿提交时壳会话直接成为正式会话，adapter 草稿提交时壳保持空白或清理后复用。任一下级会话运行中时，侧栏和 Agents 面板沿归属链把上级会话一并显示为运行中。
- **新建会话**：从 Workspace 原生新建入口新建时，Hub 会优先复用该 Workspace 下仍为空白的 DSH 壳会话（包括冷会话，要求没有交互写入），没有时才新建一张，并登记草稿、打开、预填所属 Workspace；Workspace 的直属、子级和孙级 Agent 都可以复用同一 Workspace 的空白壳。带初始内容、预设或 Hero 切换工作区复用已有 Hub 草稿时，客户端按 DSH 实际打开的会话 ID 认领并恢复目标 Workspace 的原生运行时。通过 Hub 工具或右侧 Agents 面板新建下级时，会话默认由调用方 Agent 管辖，提交后按 owner 决定归属。原生草稿在首条消息启动轮次时把壳会话提交为正式会话并完成归属；adapter 草稿在首条消息新建正式 adapter 会话，壳会话保持空白并清理已转交的 Forge 请求，交互写入过的脏壳会归档而不再复用。
- **子 Agent 新建页**：下级 Agent 的空白草稿页屏蔽原生工作区选择器和 worktree 创建选项，但保留当前分支等 Git 信息；在 Hero 工作区位置显示只读归属链路（Workspace 标题与沿 owner 链的上级会话标题，用 `/` 分隔，过长时优先省略前段并保留当前上级标题，悬停看完整链路）。
- **运行时选择**：新建入口先借用或创建一张目标 Workspace 主目录下的空白 DSH 会话作为草稿壳，壳的 `header.cwd` 始终是 Workspace 主目录，不绑定目标 cwd 或 worktree；如果草稿的 owner 位于 worktree 或在 Workspace 新建页选择了 worktree，只切换壳的当前工作目录，不拿壳去调用带 worktree cwd 的创建接口。输入框右下角的运行时下拉框可在原生 DSH 与已注册 adapter 之间切换：选原生时使用 DSH 原生模型菜单，选 adapter 时通过 `describeCatalog()` 展示模型、推理强度与模式目录。原生草稿的模型、权限、preset、plan、标题等状态留在壳上，首条消息直接由 DSH 原生 prompt 在壳上启动，启动轮次时 Hub 提交归属，不搬运这些状态；adapter 首条消息由 Hub 新建正式 adapter 会话并转交草稿配置、内容与 Forge 请求，壳保持空白或清理后复用。正式会话创建后运行时固定。
- **环境与 worktree 继承**：下级 Agent 不单独保存工作目录，沿 owner 链继承 Workspace 环境并使用环境主目录；如果 worktree 插件存在且父会话位于插件管理的 worktree 中，子会话在对应 worktree 中创建，草稿壳只把当前工作目录切到该 worktree，`header.cwd` 仍保留 Workspace 主目录。会话在创建提交时已完成归属绑定；首轮 Forge 创建 worktree 后只更新当前目录并重开外部连接。
- **更换归属（`changeOwner`）**：可以把会话提升到 Workspace，也可以移动到另一个 Agent 下；跨 Workspace 换 owner、挂到自身或自己的下级、目标或自身存在归档祖先时明确报错。已有归档状态的会话不接受换 owner。

### 2. 级联归档与恢复

- **归档**：归档一个会话时，按归属树递归归档尚未归档的直接与间接下级；每个会话在 `session_archive_batches` 中只记录本次随它一起归档的直接下级。已归档的下级会被跳过，归档时没有新归档下级的会话不写批次行。
- **恢复**：只允许从归档根开始恢复。恢复时按批次递归恢复本次伴随归档的子级并删除批次行；如果存在归档祖先，单独恢复子会话会被拒绝。
- **归档与失败回滚**：归档前统一检查活动状态，未显式要求停止活动且存在运行中或等待交互的会话时报错；写入阶段的普通失败按逆序恢复已归档会话并清理已写入的批次。恢复失败时按逆序重新归档已恢复节点并保留批次，便于重试。

### 3. 会话内交互控件

- **运行时、模型与权限选择**：草稿阶段输入框右下角的运行时控件是可切换的下拉框，切换运行时只更新 Hub 内存草稿和对应模型与权限菜单，不创建会话；正式会话创建后运行时固定。原生草稿使用 DSH 原生模型、权限和 preset 菜单，状态直接保存在壳会话上；外部会话与 adapter 草稿使用与 DSH 原生一致的二级模型菜单。adapter 自己的草稿 `providerOptions` 界面由 adapter 客户端插件通过 `agentHub.draft.providerOptions` 插槽提供。adapter 会话与草稿不暴露 DSH 自带斜杠命令，只暴露 adapter 自己声明的命令与 skill。
- **外部工具主线卡片**：外部 Agent 执行的终端命令、文件读写、补丁修改与搜索操作会以可展开卡片直接渲染在聊天主线中。
- **消息级对话回退**：当外部适配器支持对话回退且消息存在已记录的恢复点时，用户消息与模型回复底部的操作栏会显示回退按钮，点击后从该节点分叉打开恢复好外部上下文的新会话。
- **右侧会话面板**：Agents 区块以当前会话为根，递归展示它管辖的下级 Agent；点击行切换会话，行右键菜单复用 DSH 原生 Session 菜单，头部按钮用于新建下级 Agent。子 Agent 会话头部显示归属面包屑与同级/下级 Agent 切换菜单；外部会话的 Harness 区块仍提供适配器标识、状态与刷新按钮。

### 4. 管理页与协作工具

- **Agent Hub 管理页**：在左侧一级入口查看各外部适配器的可用状态、告警与实例信息、手动刷新探测结果，以及导入外部工具的历史原生会话。
- **AI 跨会话管理工具（`hub_*`）**：向模型注册 `hub_start_agent`、`hub_list_agents`、`hub_list_workspaces`、`hub_change_owner`、`hub_session_state`、`hub_session_activity`、`hub_configure_agent`、`hub_send_message`、`hub_cancel_agent`、`hub_revert_agent`、`hub_import_session` 等 16 个工具。创建、导入与检查工具共享 `owner` 参数：传入 Agent 时由该 Agent 管辖并继承其环境，传入 Workspace 时加入该 Workspace。`hub_list_agents` 的 `parentSessionId` 省略时不过滤，传 `null` 列出 Workspace 级会话，传字符串列出该会话的直接下级。`hub_list_workspaces` 列出所有 Workspace（含空 Workspace）的 `workspaceId`、`title` 和 `defaultEnvironmentId`；会话与 Agent 归属继续通过 `hub_list_agents` 查询。`hub_start_agent` 支持 `worktree: { name?, from? }`：传入后按 DSH worktree 请求流程在首条消息前创建新工作树，并等待创建成功或失败后再返回；`name` 省略时自动生成分支名，`from` 省略时基于当前 HEAD，宿主未提供 worktree 服务时报错。`hub_inspect_adapter` 通过 adapter 提供的 `providerOptionsSchema` 说明可选配置结构；`hub_start_agent` 只在 adapter 运行时接受 `providerOptions` 对象。

## 安装与配置

从 Git 仓库直接安装到目标 profile：

```sh
dsh plugin --profile web add 'github:plusls/dsh-plugins#<commit>&path:/packages/plugins/dsh-agent-hub'
```

首次安装若提示构建脚本待授权，请按终端提示的 `allowBuilds` 键授权构建。

插件使用独立的私有 SQLite 数据库保存归属树、外部会话元数据与归档批次，默认路径由 profile 配置传入（常见为 `$DSH_HOME/agent-hub.sqlite`），可在 `cordis.patch.yml` 中覆盖：

```yaml
- id: dsh-agent-hub
  config:
    path: /path/to/agent-hub.sqlite
```

旧版本的 Checkout 数据会在存储域升级（v7、v8 升级到 v9）时自动迁移：成员关系转为以首会话为根的 `session_group_members`，adapter 元数据转入 `adapter_sessions`，旧的归档批次转为 `session_archive_batches`，并修正 Workspace 成员关系。

在仓库内开发验证可执行：

```sh
pnpm run check           # 运行 oxlint、双端类型检查、构建与全套单测
pnpm run verify:install  # 验证 Git 安装流程与打包产物
```

## 开发者文档

- [系统架构与关键技术决策](./docs/architecture.md)：面向插件维护者，包含模块分层图、生命周期图以及各项核心工程取舍的原因说明。
- [Adapter SDK 接入参考手册](./docs/adapter-sdk.md)：面向外部 Harness 适配器插件开发者，说明公开契约、事件状态机、进程内工具桥接与自定义渲染器接口。
