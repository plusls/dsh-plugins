# @plusls/dsh-hidden-plugins

在插件页新增“隐藏插件”标签页，列出声明 `dsh.bundle.listedByDefault: false` 的插件（例如开启前的 Ralph 循环、会话搜索和 LiveShare 会话分享），以及 DSH `HIDDEN_BUNDLES` 中可选的插件（环境、Computer Use MCP、tool-worktree）。Host 允许操作的插件可以在浏览器里开启或关闭；只读组合包只展示状态与原因。

## 工作方式

- 标签页通过 Host 的 `pluginManager.listBundles()` 读取完整清单，显示 `listedByDefault === false` 的组合包和 `HIDDEN_BUNDLES` 中 `optional` 的组合包。前一类在平台不支持时也会被 Host 强制写成 `false`，返回记录无法区分来源，因此排除带 `unsupported-platform` 错误的条目；后一类只取可选项，`HIDDEN_BUNDLES` 里的核心 app 组合包不会列出。
- `HIDDEN_BUNDLES` 在构建时从同版本的 `@deepseek-ai/dsh-official-bundles` 内联；升级 DSH 时同步更新这个依赖。
- 开关调用 `pluginManager.setBundleEnabled()`：开启会写入 profile 的 bundle 选择，关闭会移除选择，安装的依赖本身保持不变。默认隐藏的组合包开启后会出现在“已安装”列表里，可以在那里查看详情和配置；`HIDDEN_BUNDLES` 中的组合包始终不会出现在普通列表，只能在本标签页里查看；Host 返回只读的组合包（例如 Computer Use MCP）显示原因且开关禁用。
- Computer Use MCP 是独立的 `cua-mcp` profile 组合包，不是 Web 插件：它的 patch 包含与 `dsh-base` 重叠的行 id 和受保护的 `@deepseek-ai/dsh-tools`，不能叠加进 web profile。需要时按上游 README 单独创建 `cua-mcp` profile，在 MCP 客户端里用 `dsh --profile cua-mcp` 启动。
- 监听 `plugin-manager/changed` 与连接重建事件刷新列表。Host 拒绝更改、平台不支持、版本不兼容、需要重启或被更高优先级覆盖时，标签页会给出提示。
- 插件只使用现有的 Host 插件管理接口，不修改 DSH 安装文件，也不改变插件页自身的过滤规则。

## 从 git 安装

```sh
dsh plugin --profile web add 'github:plusls/dsh-plugins#<commit>&path:/packages/plugins/dsh-hidden-plugins'
```

首次安装会被 pnpm 的构建脚本保护拒绝，按 DSH 插件安装文档和报错给出的 `allowBuilds` 键完成 profile 授权后重试。开发中可以在 `pnpm check` 构建出 `lib/` 后直接链接目录：

```sh
dsh plugin --profile web add ./packages/plugins/dsh-hidden-plugins
```
