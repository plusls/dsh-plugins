---
'@plusls/dsh-agent-hub': minor
---

适配 DSH 0.4 的 Workspace 与 Agent API：改用工作区环境目录与 `resolveBySession` 查询归属，补全 `Agent.wake`，恢复统一走 `agents.resume` 并简化 `createFromData`，迁移 worktree 请求记录与 Cordis 服务键，修正主目录变更后的 Checkout 归属与空 `wake()` 语义；adapter 会话上的 host side chat fork 暂时禁用，待后续设计。
