# @plusls/dsh-hidden-plugins

在插件页新增“默认隐藏”标签页，列出声明 `dsh.bundle.listedByDefault: false` 的插件（例如开启前的 Ralph 循环、会话搜索和 LiveShare 会话分享），并可以直接在浏览器里开启或关闭。

## 工作方式

- 标签页通过 Host 的 `pluginManager.listBundles()` 读取完整清单，只显示 `listedByDefault === false` 的组合包；Host 在平台不支持时也会把该字段强制设为 `false`，返回记录无法区分来源，因此同时排除带 `unsupported-platform` 错误的条目。核心内置包（如 `dsh-base`、`dsh-web-app`）和仅 Desktop 的包不带这个标记，不会列出。
- 开关调用 `pluginManager.setBundleEnabled()`：开启会写入 profile 的 bundle 选择，关闭会移除选择，安装的依赖本身保持不变。开启后组合包也会出现在“已安装”列表里，可以在那里查看详情和配置。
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
