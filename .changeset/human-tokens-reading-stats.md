---
'@plusls/dsh-human-tokens': minor
---

重写 `@plusls/dsh-human-tokens` 的阅读统计与 AI 产出缓存：浏览器只上报观测片段，Host 统一判定首读、重读和统计口径；新增按 UTC 天的 AI 产出 SQLite 缓存并接入 `sessionPersistence` revision 校验与跨进程失效；调整统计表命名、结构版本和侧边栏展示。
