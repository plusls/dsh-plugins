# 接入 Claude Code 时发现的 Agent Hub 框架问题

以下问题只记录，不在本插件里修改 `packages/plugins/dsh-agent-hub`。已在新 Hub 中修复的条目已移除，剩余条目按影响排序。

## 1. 旧会话记录的 `model/selection: 'default'` 无法在隐藏 default 别名后恢复

- 影响：Hub 协议 v3 要求 adapter 从模型目录隐藏 Claude Code 的 `default` 别名，但历史 Hub Session 日志中可能已经保存了 `{ provider: 'agent-hub:claude-code', model: 'default' }` 的 `model/selection`（例如在本会话创建时实例仍使用旧配置）。
- 现状：Hub 的 `reconcileModelSelection` 只在 `recorded.model === config.model` 时采用 adapter 上报的配置；否则调用 `resolveModelSelection(catalog, recorded.model, ...)`。`default` 不在新目录里，解析失败后 Hub 只记录警告并保留旧选择，下一次 turn 的 `prepareStep` / `validateSelectedRoute` 会因未知模型失败。
- 最小修复：Hub 在恢复旧会话时识别 adapter 已隐藏的别名（或在 adapter 目录查询结果中提供旧 id 到具体模型 id 的映射），把记录的选择迁移为具体模型；或在 `reconcileModelSelection` 解析失败时优先采用 adapter 上报的具体 `config.model` 并写入新的 `model/selection`。迁移前用户需要在模型菜单里重新选择一次具体模型。
