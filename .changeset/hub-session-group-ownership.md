---
'@plusls/dsh-agent-hub': minor
---

重构 `@plusls/dsh-agent-hub` 的会话归属：移除 Checkout 概念、旧扫描与 `hub_list_checkouts`，改用 `session_group_members` 归属树、`session_archive_batches` 级联归档批次与 `adapter_sessions`；创建、导入与检查工具共享 `owner` 参数并新增 `hub_change_owner`；存储域升级到 v9 并迁移旧 Checkout 数据；原生侧栏恢复，右侧 Agents 面板展示下级 Agent 树，原生 Workspace 新建入口接入 Hub Workspace 草稿。
