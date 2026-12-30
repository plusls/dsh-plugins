# 校正上下文用量

这个插件修正 DSH Web 输入框下方的原生上下文圆环，使它按自动压缩阈值显示当前用量。模型窗口为 1M、自动压缩阈值为 256K 时，已用约 84K 会显示为 33%，点击圆环仍可查看系统提示词、工具定义和对话消息明细。

## 解决的问题

原生圆环使用模型窗口作为显示分母，因此模型窗口很大、自动压缩阈值较小时，圆环会低估接近压缩阈值的程度。这个插件只校正圆环的显示分母，实际用量仍沿用 DSH 的估算，实际压缩时机仍由 DSH 决定。

## 处理方式

插件先在 Host 读取当前会话的模型、Agent preset 和 `compaction-basic` 配置，再计算当前模型的自动压缩阈值。某个 `provider + model` 可以覆盖全局配置中的部分字段，例如单独设置 `thresholdRatio`。计算还会检查摘要空间和尾部保留设置是否允许采用该阈值。

Client 只在原生输入框读取 `contextPressure` 时替换其中的 `contextWindow`。已用 token、明细数据和 DSH 其他组件继续读取原始投影，因此这个修正只影响输入框下方的圆环及其显示文案。

## 显示结果

| 模型窗口 | 自动压缩阈值 | 已用 token | 圆环分母 | 约显示 |
| -------: | -----------: | ---------: | -------: | -----: |
|       1M |         256K |        84K |     256K |    33% |

点击圆环后，明细仍按原生数据展示。百分比最高显示 100%。

## 运行边界

- 自动压缩关闭、策略不受支持、阈值查询失败或阈值无法执行时，保留原生模型窗口显示。
- 历史会话在 Agent 尚未加载时保留原生显示。Agent 恢复运行后，插件会重新查询阈值。
- 切换模型、切换 preset 或刷新模型目录后，插件会重新计算显示分母。
- 插件没有配置项。在 Plugins 中停用插件即可恢复原生显示。

## 安装

在仓库根目录构建并安装到本地 Web profile。

```sh
pnpm --filter @plusls/dsh-compaction-meter build
dsh plugin --profile web add ./packages/plugins/dsh-compaction-meter
```

从 git 安装时，把 `<commit>` 替换为包含本插件的提交。

```sh
dsh plugin --profile web add 'github:plusls/dsh-plugins#<commit>&path:/packages/plugins/dsh-compaction-meter'
```

如果 pnpm 阻止了 `prepare`，按安装提示在目标 profile 的 `pnpm-workspace.yaml` 中为 `@plusls/dsh-compaction-meter` 配置 `allowBuilds`。该授权允许安装时运行构建脚本。

## 兼容性

插件依赖 DSH Web 的 `conversation.composer.bar` 条目、`inject` 缓存和 `keyedHooks.projection` 绑定方式。DSH 升级后，如果这些内部实现或压缩公式发生变化，需要重新验证插件。
