# @plusls/dsh-human-tokens

## 0.3.0

### Minor Changes

- 3ef8393: 适配 DSH 0.4.0-alpha.1：`engines.dsh` 与 `@deepseek-ai/dsh-*` 依赖范围改为 `^0.4.0-0`（不再支持 0.3），cordis 改为 `~4.2.2-alpha.3`，schemastery 改为 `~3.20.2-alpha.3`。

## 0.2.0

### Minor Changes

- 6c0d9bc: 重写 `@plusls/dsh-human-tokens` 的阅读统计与 AI 产出缓存：浏览器只上报观测片段，Host 统一判定首读、重读和统计口径；新增按 UTC 天的 AI 产出 SQLite 缓存并接入 `sessionPersistence` revision 校验与跨进程失效；调整统计表命名、结构版本和侧边栏展示。

## 0.1.1

### Patch Changes

- 89772dd: 补齐 npm 包的 `repository` 元数据，使插件市场可以把包关联到 `plusls/dsh-plugins` 的 `packages/plugins/dsh-human-tokens`。
