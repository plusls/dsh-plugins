# @plusls/dsh-auto-review-default

让每个没有显式权限的新建普通会话默认使用 **Auto review（自动审查）** 权限预设。Host 插件监听串行 `agent/created` 事件，并用 `prepend` 先于 `@deepseek-ai/dsh-permission-presets` 的默认权限填充执行：如果会话里已经通过创建前写入、seed 或 setup 提供了 `permission/preset`、`sandbox/mode`、`approval/policy` 中任意一个事件，插件保留现有权限；否则在 Agent 创建完成前调用 `ctx.permissionPresets.set(session, 'auto')`。之后权限服务看到 Auto 已写入，不会用配置默认预设覆盖。整个过程不依赖浏览器，因此 Web 界面、SDK、ACP 或 webhook 创建的会话都会得到同样的默认值。

## 依赖与开销

同一 profile 里启用 `@deepseek-ai/dsh-experimental-auto-review` bundle。Auto 只在该 integration 存活期间存在；缺少它时本插件只记录一次警告，保留配置的默认预设。已经保存为 Auto 的会话也需要先重新加载该 bundle 才能打开，否则权限服务在恢复阶段报错。

Auto review 会为每次被审查的工具调用额外请求一次当前模型并消耗 token。它按风险分类决定放行或拒绝，可能误放行或误拒绝操作；获准的调用以完全访问权限执行。

## 行为

- 只处理创建来源为 `startup`、没有 fork 种子、origin 既不是 `subagent`、`side` 也不是 `rewind` 的会话。
- 只处理日志里还没有任何权限事件（`permission/preset`、`sandbox/mode`、`approval/policy`）的会话；已有权限事件说明创建方已经显式提供权限，插件不做改动，也不记录 Auto 不可用的警告。
- 恢复、clear、compact、分叉、侧边对话和子智能体会话保持原来的权限预设；子智能体保留父级委派时固定的策略。clear 和 compact 是 DSH 预留的创建来源，当前没有发出方，测试仍覆盖它们。
- 插件注入 `permissionPresets`，因此注册监听时权限服务已经完成初始化并在 `agent/created` 上用 `prepend` 注册了默认权限填充；本插件同样使用 `prepend` 且注册更晚，所以排在默认填充之前。这个顺序不能去掉或颠倒，否则默认填充写入的权限事件会让所有新会话都被跳过。
- 之后通过 `session/resume` 的 `permissionMode` 或 `/permission` 显式选择的权限会覆盖插件写入的初始值，因为插件只在 Agent 创建时处理一次。
- 移除本插件不会改动已经默认成 Auto 的会话；移除 Auto review bundle 时，该 bundle 会按文档把存活的 Auto 会话迁移到 Full access。
- 本插件读取会话事件失败或调用 `permissionPresets.set` 选择 Auto 失败时只记录警告，Agent 创建仍会继续；权限服务自身的初始化失败不由本插件处理。

## 从 git 安装

```sh
dsh plugin --profile web add 'github:plusls/dsh-plugins#<commit>&path:/packages/plugins/dsh-auto-review-default'
```

首次安装会被 pnpm 的构建脚本保护拒绝，按 DSH 插件安装文档和报错给出的 `allowBuilds` 键完成 profile 授权后重试。开发中可以在 `pnpm check` 构建出 `lib/` 后直接链接目录：`dsh plugin --profile web add ./packages/plugins/dsh-auto-review-default`。
