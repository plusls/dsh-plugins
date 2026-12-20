# @plusls/dsh-agent-hub

`@plusls/dsh-agent-hub` 为 DeepSeek Harness（DSH）提供两项核心能力：

1. **工作目录级多会话分组（Checkout）**：在原有的 `Workspace -> Session` 两层结构中间增加 `Checkout` 层，将围绕同一主目录或 Git worktree 协同工作的多个聊天窗口归入同一任务组管理。
2. **通用外部 Harness 接入框架**：将 Claude Code、Codex 等外部 Agent 包装为标准的 DSH `Session`，直接复用 DSH 的会话界面、输入框、附件、斜杠命令、审批弹窗与跨会话协作工具。

```text
Workspace（项目仓库）
├── Checkout（主目录）
│   ├── Session A  排查线上问题（DSH 原生运行时）
│   └── Session B  代码交叉审查（外部 Adapter 运行时）
└── Checkout（支付改造 worktree）
    ├── Session C  编写重构代码（外部 Adapter 运行时）
    └── Session D  补充回归测试（DSH 原生运行时）
```

## 主要功能与日常用法

### 1. 侧边栏与新建流程

- **侧边栏导航**：顶部固定显示“注意力队列”（集中展示等待用户审批或提问的会话，以及运行中的会话计数），下方按 `Workspace -> Checkout` 层级展示分组。
- **新建 Checkout**：点击 `Workspace` 行右侧的新建按钮或新建项目时，只创建一个空白 DSH 会话作为草稿占位并进入原生 Composer/Forge，不提前创建 adapter 会话或进程。输入框右下角可通过运行时下拉框选择原生 DSH 或某个 adapter：选原生时使用 DSH 原生模型菜单，选 adapter 时由 Hub 调用该 adapter 的 `describeCatalog()` 展示模型、推理强度与模式目录。首条消息按下回车时，原生运行时直接提交当前空白会话；adapter 运行时才创建正式的 adapter 会话，并把草稿配置与首条消息交给它，原空白 DSH 会话保持空白并留给 DSH 复用。新建 Checkout 在首轮发送时按最终工作目录提交 `Checkout` 与首成员，也可以配合 DSH Forge 插件勾选“新建工作树”。
- **组内多窗口协作**：点击 `Checkout` 行右侧的新建按钮、右键菜单或右侧面板的新建入口，同样只创建空白 DSH 草稿占位并进入输入框；在输入框中选好运行时后按回车才创建正式会话并加入该 Checkout，可自由混用原生模型与各类外部运行时；正式会话创建后运行时固定。
- **整组归档与工作树回收**：归档 `Checkout`（或直接归档组内首会话）时，插件会检查全组活动状态并按顺序将同组成员一并归档；若该组由 Forge 创建了干净的 Git worktree，DSH 会在最后归档首会话时自动完成工作树目录回收。

### 2. 会话内交互控件

- **运行时、模型与权限选择**：草稿阶段输入框右下角的运行时控件是可切换的下拉框，切换运行时只更新 Hub 内存草稿和对应模型/权限菜单，不创建会话；正式会话创建后运行时固定，控件退化为只读标识。外部会话与 adapter 草稿使用与 DSH 原生一致的二级模型菜单：根菜单分别显示“模型”和“推理强度”的当前值，进入子菜单后只列出 adapter 目录提供的具体模型与档位，模型没有推理档位概念时不显示推理强度项。外部权限模式由外部权限模式菜单选择。adapter 自己的草稿 `providerOptions` 界面由 adapter 客户端插件通过 `agentHub.draft.providerOptions` 插槽提供，草稿数据与写入入口随插槽参数传入，Hub 不绘制通用表单。adapter 会话与草稿不暴露 DSH 自带斜杠命令，只暴露 adapter 自己声明的命令与 skill。
- **外部工具主线卡片**：外部 Agent 执行的终端命令、文件读写、补丁修改与搜索操作会以可展开卡片直接渲染在聊天主线中。
- **消息级对话回退**：当外部适配器支持对话回退且消息存在已记录的恢复点时，用户消息与模型回复底部的操作栏会显示回退按钮，点击后从该节点分叉打开恢复好外部上下文的新会话。
- **右侧会话面板**：展示当前 `Checkout` 内的所有成员状态、快捷切换与新建入口；对于外部会话，还提供适配器状态刷新与专有配置项开关。

### 3. 管理页与协作工具

- **Agent Hub 管理页**：在左侧一级入口查看各外部适配器的可用状态、告警与实例信息、手动刷新探测结果、将外部工具的历史原生会话导入指定 `Checkout`，以及筛选和恢复已归档的 `Checkout`。
- **AI 跨会话管理工具（`hub_*`）**：向模型注册 `hub_start_agent`、`hub_list_agents`、`hub_list_checkouts`、`hub_session_state`、`hub_session_activity`、`hub_configure_agent`、`hub_send_message`、`hub_cancel_agent`、`hub_revert_agent`、`hub_import_session` 等 15 个工具，统一支持操控外部会话与已绑定 `Checkout` 的原生 DSH 会话。 `hub_inspect_adapter` 通过 adapter 提供的 `providerOptionsSchema` 说明可选配置结构；`hub_start_agent` 使用可选的 `target` 判别联合选择已有或新建 Checkout，省略时使用调用方当前 Checkout，并只在 adapter 运行时接受 `providerOptions` 对象。

## 安装与配置

从 Git 仓库直接安装到目标 profile：

```sh
dsh plugin --profile web add 'github:plusls/dsh-plugins#<commit>&path:/packages/plugins/dsh-agent-hub'
```

首次安装若提示构建脚本待授权，请按终端提示的 `allowBuilds` 键授权构建。

插件使用独立的私有 SQLite 数据库保存分组与外部会话元数据，默认路径由 profile 配置传入（常见为 `$DSH_HOME/agent-hub.sqlite`），可在 `cordis.patch.yml` 中覆盖：

```yaml
- id: dsh-agent-hub
  config:
    path: /path/to/agent-hub.sqlite
```

在仓库内开发验证可执行：

```sh
pnpm run check           # 运行 oxlint、双端类型检查、构建与全套单测
pnpm run verify:install  # 验证 Git 安装流程与打包产物
```

## 开发者文档

- [系统架构与关键技术决策](./docs/architecture.md)：面向插件维护者，包含模块分层图、生命周期图以及各项核心工程取舍的原因说明。
- [Adapter SDK 接入参考手册](./docs/adapter-sdk.md)：面向外部 Harness 适配器插件开发者，说明公开契约、事件状态机、进程内工具桥接与自定义渲染器接口。
