---
'@plusls/dsh-agent-hub': minor
---

`hub_start_agent` 新增 `worktree` 参数，按原生 worktree 请求流程在首条消息前创建新工作树，并等待创建成功或失败后返回；支持指定新分支名 `name` 与基点 `from`。
