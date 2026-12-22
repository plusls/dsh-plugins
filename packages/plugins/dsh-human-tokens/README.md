# @plusls/dsh-human-tokens

huken（human tokens）的 DSH 版本：统计人实际看过的 AI 正文、自己输入的 huk、阅读活跃时间、重读与阅读比例，显示在侧边栏底部。

1 huk = 1 个中文汉字或 1 个英文单词。标点、空白、代码符号不计，连续拉丁字母或数字算一个词，标识符里的下划线和缩写里的撇号不拆词。读入量按可见覆盖和停留估算，过滤明显跳过；正文从不离开浏览器。

## 统计口径

- **阅读单位**：段落按 Markdown 块（`p`、`li`、`pre`、`blockquote`、标题、`dt`、`dd`）统计，表格、公式、推理、流式消息、隐藏元素和只给读屏用的内容不计。
- **停留门槛**：段落露出至少 24px 且在页面活跃时累计可见停留达到 500ms 后，才开始更新覆盖位置并计入阅读时间。
- **覆盖与读完**：`span = maxBottom - minTop`，中间空洞按线性阅读当作看过；全局覆盖达到 95% 视为读完，覆盖直接写成 `0,1`，首读量补齐为整段 huk。
- **读入、回读**：段落按 `(session_id, message_key, block_index)` 独立计量，同一会话内的相同内容只计一次首读，不同会话（包括 fork 继承出来的内容）各自按未读开始累计。浏览器在段落离开视口超过 20 秒后清理本地状态，重新出现时使用新的 `runId`；Host 在内存中记录每个段落最近一小时见过的 `runId`，收到未见过的 `runId` 且此前已经读完时，增加一次重读次数并按整段 huk 计入回读量。
- **时间**：全局阅读时间按独立墙钟统计，页面可见、有焦点、60 秒内有操作且屏幕上存在达到门槛的正文时累计；输入、粘贴、IME 编辑期间不累计阅读时间，但输入事件仍刷新活跃判定，编辑结束后冷却约 1 秒。活跃墙钟按视口里首读内容与重读内容的可见 huk 权重拆成首读时间和重读时间。
- **段级时间**：每个段落另记自己的首读暴露时长、重读暴露时长和重读次数；同屏多段各自记录完整暴露时长，不要求和全局时间相等。第一次阅读的 `runId` 即使覆盖跨过 95%，后续时间仍然记首读；出现重读片段之后，同一段落的时间记重读。
- **输入**：按草稿 huk 数的净增长计；粘贴或拖入会标记接下来的那次草稿修订为粘贴事务，整笔修订都不计入输入；活动输入时间按 500ms 时间片累计。
- **阅读比例**：最近 180 天读入 huk 总和 ÷ 同一窗口内人实际看过的会话的 AI 产出 huk 总和。
- **AI 产出**：Host 通过公开的 `ctx.sessionQuery` 读取 session log，按 `assistant/message` 事件时间与正文统计，仅按 `viewed_sessions` 过滤参与比例的会话；结果按 UTC 天缓存到插件 SQLite，并用 `ctx.sessionPersistence` 的 `revision` 判断缓存是否失效。

## 数据存储

`$DSH_HOME/data/human-tokens.db`，默认 `~/.dsh/data/human-tokens.db`。独立 SQLite 文件，共六张表：

- `block_read_states`：按会话的内容状态 `(session_id, message_key, block_index)`，保存覆盖范围、最近一次 `runId`、段级首读和重读暴露时长、重读次数；保留 14 天。
- `reading_metric_buckets`：UTC 5 分钟桶，保存首读/回读/输入 huk、首读时间、重读时间、输入时间、重读次数和会话切换；保留 180 天。
- `viewed_sessions`：浏览器实际展示给用户的会话及最后查看时间；保留 180 天。
- `metric_batches`：上报批次幂等去重；保留 14 天。
- `cache_output_manifest`：每个会话一行，保存对应 session log 的不透明 `revision` 和会话标题，用来判断产出缓存是否仍然有效。
- `cache_output_huk_days`：按会话和 UTC 天保存 AI 正文产出的 huk 与消息数，只有当天有产出时才有一行；保留 180 天。

保留期硬编码在 `src/host/retention.ts`，Host 启动时和之后每小时清理数据库过期数据和内存缓存；清理产出缓存时还会检查 DSH 中对应会话是否仍然存在，已删除的会话直接清掉。日期与时区不在写入时固化：Host 按浏览器上报的 IANA 时区和本地日期，从 UTC 桶聚合出当天、最近 30 天与今日 5 分钟曲线。

结构版本是 `src/host/db.ts` 中的 `SCHEMA_VERSION`。打开数据库时版本不等于当前值（包括旧版本和未标记的历史库）会直接丢弃旧统计表并按当前结构重建；版本高于当前插件支持的数据库会拒绝启动。

## 参数

| 名字              | 位置                    | 含义                                                                                                        |
| ----------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------- |
| `DWELL_MS`        | `src/client/measure.ts` | 段落开始计入覆盖与时间的最低停留，500ms                                                                     |
| `MIN_VISIBLE_PX`  | `src/client/measure.ts` | 段落至少露出 24px 才参与阅读                                                                                |
| `IDLE_MS`         | `src/client/measure.ts` | 没有操作多久后暂停阅读计时，60 秒                                                                           |
| `EDIT_GRACE_MS`   | `src/client/measure.ts` | 输入结束后的阅读计时冷却，1 秒                                                                              |
| `FORGET_AFTER_MS` | `src/limits.ts`         | 浏览器离开视口多久清理本地状态，20 秒                                                                       |
| `COMPLETE_RATIO`  | `src/limits.ts`         | 读完阈值，95%                                                                                               |
| `BUCKET_MS`       | `src/buckets.ts`        | UTC 5 分钟桶长度                                                                                            |
| 保留期常量        | `src/host/retention.ts` | block_read_states/metric_batches 14 天，reading_metric_buckets/viewed_sessions/cache_output_huk_days 180 天 |

具体数值以代码为准。

## 已知限制

- 只按可见面积、停留和操作估算，不判断视线；长代码块或扫读较多的内容会有偏差。
- fork 会话的继承历史在 AI 产出统计里按各会话日志各计一次，阅读量也按新会话独立重新累计；只查看 fork 而没有在子会话里实际阅读继承内容时，阅读比例会偏低。
- 读取某个看过的会话的 session log 失败时记录错误日志并暂时跳过重试，`producedComplete` 为 false，界面不展示阅读比例。
- 浏览器不上报首读/重读分类，Host 依据内存中最近一小时内是否见过该 `runId` 和数据库里的段落覆盖判断；刷新页面或换设备后首次观测会生成新的 `runId`，若此前已读完就立即记一次重读。
- `runId` 去重记录只保存在 Host 内存中，每个 `runId` 在最后一次出现一小时后过期；Host 重启或旧 `runId` 超过一小时未出现后再次上报时，可能再记一次重读。
- 多端时间按端相加，两台设备同时在前台阅读会重复计时；多端各自产生不同 `runId` 时，同一段落会按端各计一次重读；阅读比例分母只统计看过的会话，未打开过的会话不计入。
- 段落超过 14 天被清理后，同一内容再读会重新计首读；会话日志读取失败或尚未落盘时产出可能暂缺。
- AI 产出按 UTC 天缓存，阅读比例的 180 天窗口起点按 UTC 天取整，与按 5 分钟桶统计的读入量窗口边界最多相差不到一天。
- 服务端 Markdown 过滤是轻量近似，表格、公式、链接地址等规则与浏览器 DOM 渲染可能有小幅差异。
- 内容身份依赖 DSH 聊天界面的 DOM 标记，升级后如果标记改名需要校准。

## 从 git 安装

```sh
dsh plugin --profile web add 'github:plusls/dsh-plugins#<commit>&path:/packages/plugins/dsh-human-tokens'
```

首次安装会被 pnpm 的构建脚本保护拒绝，按 DSH 插件安装文档和报错给出的 `allowBuilds` 键完成 profile 授权后重试。开发中可以在 `pnpm check` 构建出 `lib/` 后直接链接目录：`dsh plugin --profile web add ./packages/plugins/dsh-human-tokens`。
