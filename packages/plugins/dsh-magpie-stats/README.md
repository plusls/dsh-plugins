# @plusls/dsh-magpie-stats

在会话输入框下方的统计栏读取本机 Magpie 网关，显示今日总 token 消耗；点击打开明细，查看付费订阅额度的已用比例、重置时间，以及近 7 天（可切换到 30 天）的总用量与各 provider 每日 token 柱状图和花费。

## 显示

- 统计栏 pill 只显示今日总 token 消耗，形如 `今日 36M`，取 magpie 请求账本今日日桶的未缓存输入、输出与缓存读写 token 之和，包含经过网关的请求和 magpie 能读取的 agent 本地会话记录；订阅额度不在统计栏显示。用量读取失败时 pill 变红并显示用量不可用状态。
- 点击 pill 打开弹层：
  - 订阅额度：每张卡片显示 provider 名称、套餐与打码后的账号；每个窗口显示已用百分比（由 Host 归一后的剩余比例推算）、按已用比例的进度条、剩余比例、重置的本地时间与倒计时，`display` 里的金额或数量原样显示；余额型 key 显示余额文本。卡片读取失败时显示 magpie 给出的错误。
  - 每日用量（默认展示近 7 天，可切换到 30 天）：今日合计（未缓存输入加输出加缓存读写）、输入、输出与花费，以及缓存读、缓存写、推理与调用次数；图表区先显示总用量的每日堆叠柱状图（分段为输入、输出、缓存读与缓存写），再按用量展示若干 provider 各自的每日柱状图；每一列上方标当日合计、下方标日期，天数较多时横向滚动并默认滚到最新一天；悬停、点击或键盘聚焦某列会高亮并在图表下方显示当日合计与分项；底部显示所选周期的合计 token、输入、输出与花费，合计口径与 pill 相同。统计口径是 magpie 请求账本，包含网关请求和 magpie 能读取的 agent 会话记录。
  - 弹层底部显示更新时间和刷新按钮。刷新会重新向 magpie 读取各 provider 的额度，自动轮询对额度只读 magpie 已有的缓存读数；用量每次轮询都会读取请求账本。

## 数据与配置

数据来自 magpie 网关的只读接口：

- `GET /v1/magpie/quotas`：手动刷新时读取最新读数，自动轮询读取 `?kept=1` 的缓存读数。
- `GET /v1/magpie/usage/requests?period=30d&limit=1`：取请求账本的 30 天按日分桶和按 provider 的汇总，作为总量与今日数据；今日、7 天与 30 天视图都从这份数据裁剪。
- `GET /v1/magpie/usage/requests?period=30d&provider=<id>&limit=1`：按 provider 读取各自的按日分桶，详情里展示 token 用量最高的前几个 provider 图表，上限见 `src/host/magpie.ts` 的 `MAX_PROVIDER_CHARTS`。某个 provider 读取失败时保留总图表，并在详情显示错误。

日桶按 magpie 进程自身的时区划分；网关接口不接受 `tz` 参数，插件也不发送它。界面用日桶时间戳自带的偏移判断某一天是否是今天，并原样显示桶的日期，因此浏览器时区与 magpie 时区不同也不会错位。今日无桶时 pill 显示占位符。

插件配置在 profile 的插件行 `config` 里，也可以在插件页的配置区修改；两项默认为空字符串，空字符串表示未配置：

| 字段        | 含义                                                                                                                          |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`   | Magpie 网关根地址；只接受不含用户信息、查询参数或片段的 http 或 https 地址，保存前归一成根地址，`/v1`、`/v1beta` 后缀会被去掉 |
| `apiKeyRef` | gateway key 的 DSH 凭证引用名，不是 token 本身；必须是字母或下划线开头、只含字母数字下划线的 POSIX 标识符                     |

配置区的「从模型 provider 导入」会列出现有配置：

1. 用 `ctx.llm.listConfigurableProviders()` 拿到每个模型 provider 的配置位置（`settingsNs` 与 `settingsPath`），再从 `ctx.settings.describe()` 的只读视图读取生效的 `baseURL` 和 `apiKeyEnv`。
2. 对生效配置里同时有 `baseURL` 与 `apiKeyEnv` 的 provider（`apiKeyEnv` 可能是 schema 默认值），把 `baseURL` 归一成网关根地址，作为导入候选展示；同一个根地址与凭证引用会去重。
3. 选择候选后点「导入并保存」，把地址和引用名写进插件配置；也可以手动填写两项。保存后插件立即刷新一次，之后按自动轮询周期更新（周期见代码常量）。

凭证值始终由 Host 按 `apiKeyRef` 从 DSH 凭证服务解析，只在内存里用于请求，不写进配置、仓库或日志，也不会返回给浏览器。账号在 Host 裁剪成邮箱首字符加域名，magpie 里的自定义别名原样显示。插件不写 magpie 配置，不保存本地历史，不读取会话内容。没有配置或两个接口读不到时，pill 和弹层显示明确错误。

## 限制

- 请求账本覆盖经过网关的请求，以及 magpie 能读取的 agent 本地会话记录；读不到的调用（其他机器、未支持的 agent 或绕过网关且没有本地记录的调用）不在其中。
- 额度读数与重置时间完全以 magpie 返回的字段为准，`kept=1` 的自动读数可能比厂商页面旧，需要时点刷新。
- gateway key 被 magpie 限制模型、账号或额度时，额度与用量接口可能返回 403；需要换成能读取这两类数据的 key 或调整 key 权限。
- 导入列表读取 provider 生效配置里的 `baseURL` 和 `apiKeyEnv`，包括 schema 默认值；配置表单里看不到地址的 provider 不在列表里，需要手动填写。
- 只展示 magpie 提供的窗口；纯文本和不限额度的窗口只显示说明文本，不显示已用进度条。
- 日期边界跟随 magpie 进程的时区，不能用浏览器时区重新分桶。
- 自动刷新与 Host 快照缓存的周期见 `src/client/store.ts` 的 `REFRESH_INTERVAL_MS` 与 `src/index.ts` 的 `SNAPSHOT_TTL_MS`；页面隐藏时暂停轮询。

## 开发

```sh
pnpm install
pnpm check
```

构建后在仓库根执行 `pnpm run verify:install` 验证 git 安装；本地调试可以构建出 `lib/` 后用 `dsh plugin --profile web add ./packages/plugins/dsh-magpie-stats` 链接目录。

## 从 git 安装

```sh
dsh plugin --profile web add 'github:plusls/dsh-plugins#<commit>&path:/packages/plugins/dsh-magpie-stats'
```

首次安装会被 pnpm 的构建脚本保护拒绝，按 DSH 插件安装文档和报错给出的 `allowBuilds` 键完成 profile 授权后重试。
