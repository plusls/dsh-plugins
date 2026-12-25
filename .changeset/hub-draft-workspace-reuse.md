---
'@plusls/dsh-agent-hub': patch
---

草稿壳会话统一为目标 Workspace 主目录下的空白 DSH 会话：原生草稿提交时壳会话直接成为正式会话，模型、权限、preset、plan 与标题等状态由 DSH 原生流程保留，Hub 在首轮提交归属；adapter 草稿提交时新建正式 adapter 会话并转交草稿配置与 Forge 请求，壳保持空白或清理后复用。壳按 Workspace 复用活动与冷空白会话并排除交互写入的脏壳，owner 位于 worktree 时只切换壳的当前工作目录；补齐草稿壳不能作为 owner、显式认领复用的原生草稿、客户端会话目录等待与本地草稿记忆。
