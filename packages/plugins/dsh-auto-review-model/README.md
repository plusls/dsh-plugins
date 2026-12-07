# @plusls/dsh-auto-review-model

让 **Auto review（自动审查）** 的审查请求改用单独指定的 provider、model 和可选 reasoningEffort，并把最大输出 token 设为 32k。

Auto review 在每次原生工具调用和每个 PTC `tools.*` 内层调用前，会用当前会话的 provider 和 model 额外发一次完整请求来判断风险。本插件在 DSH 公开的 `llm/stream` waterfall 上识别带 `purpose: 'auto-review'` 的请求，复制它并替换 provider、model 与可选 reasoningEffort，同时把 `maxTokens` 设为 32768（32k），再重新交给 `ctx.llm.stream()`；其余字段原样保留。对话本身的请求不受影响，子 agent 的审查请求同样适用。

## 配置

安装后在侧边栏 **Plugins** 里打开本插件，页面中间的 **审查模型** 区域可以选择：

- **Provider**：从当前可路由的 provider 里选。
- **Model**：该 provider 当前目录里的模型。
- **推理强度**：仅在该模型声明了推理能力时出现，留空沿用模型默认值。

三项都留空表示不接管，审查请求保持原样。Provider 与 Model 必须同时选择。配置保存在 profile 的 `cordis.patch.yml`，也可以直接写在该文件的插件行 `config` 里：

```yaml
- id: dsh-auto-review-model
  config:
    provider: ds
    model: deepseek-flash-dev3
    reasoningEffort: high
```

字段是原地更新的，保存后下一次审查请求就生效，不需要重载插件。

## 行为与限制

- 只改写带 `purpose: 'auto-review'` 的请求；普通对话、会话标题、压缩摘要等其他请求一律原样放行。
- 改写后的请求保留 `messages`、`system`、`temperature`、`sessionId`、`purpose`、`signal` 等其余字段，替换路由并把 `maxTokens` 固定为 32768。
- 克隆请求会重新经过 `llm/stream` waterfall 一次，本插件用弱引用集合标记自己的克隆请求以避免递归。
- Provider 与 Model 只配置一项时，审查请求直接失败，工具调用被拒绝，不会静默回退到主模型。
- 配置的 provider 不存在、模型不可用或推理强度不被支持时，审查以 `AutoReviewFailedError`（`AUTO_REVIEW_FAILED`）失败，工具调用被拒绝。
- 审查请求包含会话的动作历史、用户指令和待执行工具参数，换模型后这些内容会发送到所选 provider。
- Auto review 用审查结论决定工具能否以完全访问权限执行，判断错误可能误放行或误拒绝。
- 需要同时启用 Auto review bundle；本插件本身不提供 Auto 预设。

## 从 git 安装

```sh
dsh plugin --profile web add 'github:plusls/dsh-plugins#<commit>&path:/packages/plugins/dsh-auto-review-model'
```

首次安装会被 pnpm 的构建脚本保护拒绝，按 DSH 插件安装文档和报错给出的 `allowBuilds` 键完成 profile 授权后重试。开发中可以在 `pnpm check` 构建出 `lib/` 后直接链接目录：`dsh plugin --profile web add ./packages/plugins/dsh-auto-review-model`。
