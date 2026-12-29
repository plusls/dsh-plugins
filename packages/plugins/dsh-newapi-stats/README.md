# @plusls/dsh-newapi-stats

在 DSH 会话输入框下方的统计栏读取 New API 站点，显示今日总 token 用量。点击统计栏可以打开明细，查看账户余额、渠道订阅余量、最近 7 天或 30 天的每日用量，以及按模型拆分的每日柱状图。

插件只读 New API 的公开状态接口、当前访问令牌对应用户的接口，以及管理员视角的渠道订阅用量接口，不写入 New API 配置，也不保存本地历史。

## 截图

弹层概览：账户余额、渠道订阅余量与每日用量。

![New API 额度与用量弹层](docs/screenshot-overview.png)

按模型的每日用量图表：

![按模型的每日用量图表](docs/screenshot-charts.png)

## 配置

插件不内置站点地址，也不从模型 provider 配置读取站点地址。使用前在插件页的配置区填写站点地址和访问令牌。

| 项       | 要求                                                                                                        |
| -------- | ----------------------------------------------------------------------------------------------------------- |
| 站点地址 | http 或 https 地址，不能包含用户信息、查询参数或片段。保存前会归一成根地址，去掉末尾的 `/v1` 或 `/v1beta`。 |
| 访问令牌 | New API 个人访问令牌（PAT），在密码框填写。可以复用同一站点已经保存的令牌。                                 |

访问令牌在 New API 控制台的个人设置里创建。权限需要“个人资料 → 查看”和“用量 → 查看”，分别对应 `profile:read` 和 `usage:read`。需要在弹层查看所有渠道的订阅余量时，给管理员账号的访问令牌额外勾选“渠道 → 查看”（`channel:read`）；这项权限是可选的。

点击保存后，浏览器把站点地址和可选的令牌提交到 Host 的 `POST /api/newapi-stats/pat`。Host 先检查令牌与权限，再按归一后的站点地址派生凭证引用 `NEWAPI_ACCESS_TOKEN_<16 位十六进制>`，把令牌交给 DSH 凭证服务保存，并把站点地址写入插件配置。写入配置失败时，Host 会回滚本次写入的令牌。

令牌不写进插件配置、仓库或日志，也不会返回浏览器。本机的 `credentials-local` 把它保存在 `~/.dsh/.credentials.yaml` 的 `refs` 段，文件权限为 0600。`GET /api/newapi-stats/pat?baseUrl=<站点地址>` 只返回该引用是否已配置、脱敏预览以及是否可写。凭证服务只读时，配置页禁用令牌输入并显示原因。

保存时 Host 会同时检查 `profile:read` 与 `usage:read`，两项都必须通过；任一项检查失败（令牌未通过认证、缺少权限或站点暂时不可用）都会拒绝保存并返回原因。`channel:read` 是可选权限，缺失时只在验证结果里提示，不阻止保存。

配置页的“验证权限”按钮可以用输入框里的新令牌或该站点已保存的令牌重新检查权限，并逐项显示每项权限的通过或未通过状态。通过只说明检查的权限已授予，不能说明用量一定有数据：站点关闭 `enable_data_export` 时仍需开启数据导出才能看到用量。从已填写的站点切换到其他站点时会清空尚未保存的令牌草稿，避免把令牌发往其他站点；首次先填令牌再填站点地址时不会清空草稿。

权限检查按 `src/host/newapi.ts` 的 `PAT_PERMISSION_PROBES` 表执行。以后新增权限时在该表登记 `scope`、提示名称、`required` 与探测方式即可；`required` 为 false 的可选权限只提示，不阻止保存。

更换站点时，如果新站点没有保存过令牌，保存会被拒绝，需要填写新站点的令牌。旧站点的令牌只属于旧站点的引用，不会被发往新站点。保存成功后 Host 清除旧快照缓存并使旧凭据的在途请求失效，页面也清空旧快照并刷新。

上游错误信息在返回浏览器前会去掉令牌值和 `Bearer ...` 片段，避免令牌通过错误文本泄露。

## 显示

### 统计栏

统计栏只显示今日总 token 用量，今日没有记录时显示占位符；用量读取失败时统计栏和弹层会显示不可用原因。余额不在统计栏显示。今日总量按未缓存的输入与输出加缓存读写计算。

### 明细弹层

点击统计栏打开弹层，内容分为余额、渠道订阅余量、每日用量和页脚。打开弹层和手动刷新时才会请求渠道订阅余量，自动轮询只刷新余额和用量。

- 余额显示用户名、显示名、分组、余额、已用额度和请求次数。金额按站点状态里的货币配置换算，余额可以是负数。
- 渠道订阅余量显示所有具有订阅窗口的渠道：Codex 渠道实时读取用量窗口，其他渠道展示 New API 缓存的 `balance_detail.windows`；每个窗口显示名称、已用百分比、已用与限额（如果有）以及重置时间和倒计时。访问令牌缺少 `channel:read` 或不是管理员时，这一块不渲染，余额和用量照常显示。
- 每日用量默认展示近 7 天，可以切换到 30 天。顶部显示今日的合计、缓存读、缓存写和花费，以及输入与输出。图表先显示总用量的每日堆叠柱状图，分段为输入与输出、缓存写和缓存读；再显示各模型的每日柱状图，模型按所选周期内的合计从多到少排序。模型图表默认展示前几个，其余可以展开。柱子顶部显示当日合计，底部显示日期；天数较多时可以横向滚动，并默认滚到最新一天。悬停、点击或键盘聚焦某列会高亮，并在图表下方显示当日合计、输入与输出、缓存读写、调用次数和花费。所选周期的合计也显示在图表下方。
- 页脚显示快照更新时间和刷新按钮。刷新按钮绕过 Host 快照缓存重新读取余额、用量和渠道订阅余量；页面隐藏时暂停自动刷新，重新可见且距离上次刷新超过周期时立即刷新；打开弹层时会先请求一次当前快照和渠道订阅余量。

自动刷新周期见 `src/client/store.ts` 的 `REFRESH_INTERVAL_MS`，Host 快照缓存时间见 `src/index.ts` 的 `SNAPSHOT_TTL_MS`。

## 数据来源

插件读取以下 New API 接口：

| 接口                                       | 权限                     | 用途                                                                                 |
| ------------------------------------------ | ------------------------ | ------------------------------------------------------------------------------------ |
| `GET /api/status`                          | 公开                     | 读取货币显示配置、`log_max_range_days` 和 `enable_data_export`。                     |
| `GET /api/user/self`                       | `profile:read`           | 读取账户名、显示名、分组、余额、累计已用额度和请求次数。                             |
| `GET /api/data/self`                       | `usage:read`             | 读取 `quota_data` 按小时、按模型聚合的 token、缓存、quota 和调用次数。               |
| `GET /api/log/self`                        | `usage:read`             | 取最近一段消费日志，只用于判断模型的 `token_used` 是否包含缓存读写，不参与用量聚合。 |
| `GET /api/channel/?p=<页码>&page_size=100` | `channel:read`（管理员） | 读取渠道列表和缓存的 `balance_detail.windows`。                                      |
| `GET /api/channel/:id/codex/usage`         | `channel:read`（管理员） | 对 `ChatGPT Subscription (Codex)` 渠道实时查询 Codex 订阅用量窗口。                  |

详情读取 `src/host/newapi.ts` 的 `USAGE_DAYS` 指定的天数，7 天视图由 Client 从同一份数据裁剪。请求的时间范围不会超过站点状态里的 `log_max_range_days`，所以站点调小日志时间范围时，较早的日期桶会为空。

站点关闭 `enable_data_export` 后，Host 停止记录新的 `quota_data`。此时插件只显示余额和渠道订阅余量（如有 `channel:read` 权限），并把用量区域标记为不可用，不把停止统计误报成零用量。

Client 把浏览器 IANA 时区通过 `tz` 查询参数发给 Host，Host 用该时区把 New API 的小时桶合并成连续日期桶，因此日期边界与浏览器本地日期一致。

## 统计规则

### token 合计

合计等于未缓存的输入与输出加缓存读和缓存写，与 `dsh-magpie-stats` 的规则相同。New API 的 `token_used` 是否包含缓存读写取决于上游语义：anthropic 语义下它只包含未缓存的输入与输出，OpenAI 类语义下已经包含缓存读写。

Host 用 `/api/log/self` 的日志样本判断每个模型使用的语义：anthropic 语义按 `token_used + cacheRead + cacheWrite` 计算合计，其他语义按 `max(token_used, cacheRead + cacheWrite)` 计算。日志样本只覆盖最近 `src/host/newapi.ts` 的 `SEMANTIC_LOG_SAMPLE` 条消费日志。没有出现在样本里的模型，如果存在 `token_used < cache_read_tokens` 的行就按 anthropic 语义处理，否则按已包含缓存处理。

日志样本读取失败时退回按行数据推断，不影响用量展示。

`/api/data/self` 只提供 `token_used` 合计，没有单独的输入和输出字段。图表和今日明细里的“输入与输出”段等于合计减去缓存读与缓存写，对应 magpie 图表的输入与输出两段之和。

模型图表先按所选周期内的合计过滤并排序，再取前几个展示；默认展示数量见 `src/client/Pill.tsx` 的 `VISIBLE_MODEL_CHARTS`。Host 返回全部有用量的模型，不丢弃小额模型。

### 花费与货币

花费由 `quota / quota_per_unit` 换算成美元，再按 `/api/status` 的货币配置格式化。支持 USD、CNY、TOKENS 和 CUSTOM 四种显示类型，未知类型直接报错；缺少 `quota_per_unit` 或显示类型时按协议默认值回退到 USD 与 500000。

TOKENS 类型显示换算后的 quota 数量，负余额和负花费保留负号。CUSTOM 遇到空符号或非正汇率时，按 New API 自身的规则回退为 `¤` 和 `1`。

## 限制

- `/api/data/self` 读取的是 `quota_data` 聚合表，站点需要开启 `enable_data_export`。关闭后旧数据或空数组仍然可能被查询到，插件按不可用处理。
- 只能看到当前访问令牌对应用户的数据，不能跨账户。PAT 过期或权限不足时，余额和用量会分别报错；需要在 New API 控制台重新生成，再到配置页保存。
- `/api/data/self` 不提供输入与输出拆分，界面只把两者合并为一段。模型图表默认展示前几个模型，其余需要展开。
- 渠道订阅余量需要管理员账号的访问令牌并勾选 `channel:read`；缺少权限时不显示这一块，余额和用量不受影响。
- 非 Codex 渠道的窗口来自 New API 已保存的 `balance_detail.windows`，未查询过余额或没有窗口的渠道不会显示，多 key 渠道的按 key 明细不展示；Codex 渠道在打开弹层或手动刷新时实时调用 New API 的渠道用量接口，同时最多查询 4 个渠道，单个渠道读取失败时只在该渠道卡片上显示错误。渠道列表按 `total` 完整分页读取，读取不完整时明确报错。
- 站点调小 `log_max_range_days` 时，更早的日期桶会为空。日桶按浏览器时区划分，在不同时区打开页面时，同一条小时数据可能落到不同日期。
- 金额显示跟随站点 `/api/status`。站点返回未知显示类型或字段类型错误时，该次快照失败。

## 安装

```sh
dsh plugin --profile web add 'github:plusls/dsh-plugins#<commit>&path:/packages/plugins/dsh-newapi-stats'
```

从 git 安装时，pnpm 会先拒绝运行本插件的 `prepare` 构建脚本。按报错给出的 `allowBuilds` 键在目标 profile 的 `pnpm-workspace.yaml` 中授权 `@plusls/dsh-newapi-stats` 后重试；该授权允许插件在安装时执行构建脚本。

## 开发

```sh
pnpm install
pnpm check
```

本地调试可以构建出 `lib/` 后用 `dsh plugin --profile web add ./packages/plugins/dsh-newapi-stats` 链接目录，或通过插件页的本地目录安装。
