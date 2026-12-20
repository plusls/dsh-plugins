# Adapter SDK 接入参考手册

本文档面向外部 Harness 适配器插件（如 Claude Code、Codex 接入插件）的开发者，说明 `@plusls/dsh-agent-hub` 暴露的公共契约与运行时协作规则。权威类型定义位于 `src/shared/contract.ts`，当前协议版本常量为 `HARNESS_PROTOCOL_VERSION = 4`。

## 一、包入口与适配器注册

适配器插件将 `@plusls/dsh-agent-hub` 声明为 `peerDependencies`，仅从包根导入公开类型、MCP 命名常量与共享技能读取函数，不引用 Hub 内部源码路径：

```ts
import type { Context } from '@deepseek-ai/cordis'
import {
  HARNESS_MCP_SERVER_NAME,
  HARNESS_PROTOCOL_VERSION,
  harnessMcpToolName,
  readSharedSkill,
  type AgentHubService,
  type HarnessAdapter,
} from '@plusls/dsh-agent-hub'

export const inject = ['agentHub']

export async function apply(ctx: Context): Promise<void> {
  const hub: AgentHubService = ctx.agentHub
  const adapter: HarnessAdapter = {/* 实现契约方法 */}
  const dispose = await hub.registerAdapter(adapter)
  ctx.effect(() => () => {
    void dispose()
  })
}
```

- **身份规则**：`adapter.type`（实现种类）与 `adapter.id`（注册实例标识）均须匹配 `/^[a-z][a-z0-9-]*$/`。同一实现可按不同配置注册多个实例 `id`。
- **能力协商**：`adapter.describe()` 申报支持的布尔能力与输入模态（`text`、`image`、`file`），宿主与 `HOST_CAPABILITIES` 取交集并在注册时校验对应方法是否存在（例如 `archive` 必须同时实现 `archive()` 与 `unarchive()`）。`modes` 标记 adapter 是否有可选模式概念：为 true 时 `catalog.modes` 非空且 `config.mode` 必须是具体模式 id；为 false 时 `catalog.modes` 为空且 `config.mode` 省略。
- **创建前目录查询（必备能力）**：每个 adapter 都必须声明 `describeCatalog: true` 并实现 `describeCatalog(request, signal)`，在注册时缺少声明或方法会被拒绝。查询请求包含 `cwd`、可选的 `model`、`reasoningEffort` 与启动配置 `config: { mode, providerOptions? }`，返回 `{ config, catalog, commands, skills }`。草稿阶段使用其中的模型、推理强度与模式渲染 Hub 菜单，并用 `config` 校验默认配置；`providerOptionsSchema`、`commands` 与 `skills` 也随响应返回，供 adapter 自己的客户端和其他消费者使用。`describeCatalog()` 不得留下持久化会话、Hub 会话、恢复句柄或之后会被启动复用的残留；内部可以短暂启动不持久化的进程或探针，但必须在返回前关闭或删除探针会话。目录查询结果应按 adapter 实例、`cwd` 与配置缓存，避免每次打开菜单都重复探测。
- **状态缓存**：`adapter.status()` 返回 `{ available: true, warnings, info }` 或 `{ available: false, diagnostic, warnings, info }`。`diagnostic` 只在不可用时出现，是阻塞启动与导入的失败原因；`warnings` 是两种状态都可出现的非致命提醒，`info` 是中性的只读结构化展示信息，二者没有内容时返回空数组 `[]`。`info` 的每一项为 `{ label, value, description }`：`label` 为非空字符串；`value` 允许任意字符串（包括空字符串与多行文本），空字符串只是展示内容，不表示缺失；`description` 为非空字符串或 `null`，`null` 明确表示没有补充说明。`info` 按返回顺序展示，不检查 `label` 唯一性，不包含凭据或会话动态状态（当前模型、权限等仍通过 Session 配置与目录获取）。宿主会缓存最近一次状态供常规界面拉取，仅在注册、用户手动刷新、AI 工具查询及启动会话前调用 `status()`。

## 二、会话生命周期与配置契约

宿主调用 `adapter.openSession(launch)` 打开外部会话，获取 `HarnessSession` 实例：

- **启动来源（`launch.origin`）**：判别联合类型，包含 `{ kind: "create" }`、`{ kind: "resume" }`、`{ kind: "fork", parentSessionId }`、`{ kind: "revert", parentSessionId, token }` 与 `{ kind: "import" }`。
- **恢复句柄（`launch.persistence`）**：
  - `read()` 返回 `Promise<HarnessPersistence | null>`，返回 `null` 表示当前会话尚未保存过外部恢复句柄；
  - `write(state)` 保存 `{ version, data }` 句柄（版本须为正整数，`data` 为非 `null` 的 JSON 值）。
- **配置与实时目录（`session.describe()`）**：返回 `{ config, catalog }`。`config.model` 必须是当前生效的具体模型 id，且在 `catalog.models` 非空时属于 `catalog.models`。`config.reasoningEffort` 必须与当前模型的推理档位一致：模型有推理档位时必须是该模型支持的具体档位字符串，只有模型没有推理档位概念时才返回 `null`；`catalog.models` 为空时 `config.reasoningEffort` 也必须为 `null`。有模式概念（`capabilities.modes === true`）时 `config.mode` 必须是当前生效的具体模式 id，没有模式概念时省略该字段；启动请求 `launch.config.mode` 必填为 `string | null`，`null` 表示由 adapter 解析默认模式（优先 adapter 实例默认 override，否则取 `catalog.modes` 首个模式），adapter 必须在 `describeCatalog().config.mode` 与 `session.describe().config.mode` 中上报解析后的具体模式。配置修改 `configChanges.mode` 中 `undefined` 表示不修改、`null` 表示重置为默认模式、字符串表示指定模式；没有模式概念的 adapter 拒绝任何模式修改。adapter 主动通过 `config` 事件上报配置变化时，宿主会同时校验并同步模型选择记录、模式、`providerOptions` 与目录。
- **模型与推理强度目录**：`catalog.models` 中每个模型的 `reasoningEfforts` 与 `defaultReasoningEffort` 均为必填字段；`reasoningEfforts` 为空数组表示该模型没有推理档位概念，此时 `defaultReasoningEffort` 必须为 `null`；`reasoningEfforts` 非空时 `defaultReasoningEffort` 必须是非空字符串，且必须是 `reasoningEfforts` 中的档位 id。调用方创建会话或切换模型时可以省略模型与推理强度：只指定模型、未指定推理强度时，最终生效的 `config.reasoningEffort` 必须等于该模型的 `defaultReasoningEffort`；新建会话（`launch.origin.kind === "create"`）由 adapter 解析默认值并在初始化时由 Hub 校验，已有会话切换模型时 Hub 会把目标模型的 `defaultReasoningEffort` 一并传给 adapter。调用方显式指定推理强度时，adapter 返回的 `config.reasoningEffort` 必须等于指定值。当前模型支持推理档位时 `config.reasoningEffort` 始终是具体档位，模型没有推理档位时才为 `null`；`catalog.models` 为空时同样只允许 `null`。默认模型、默认推理强度与其它实例级配置由 adapter 自己定义和保存，Hub 不解释这些配置，只校验 adapter 最终上报的目录与会话配置。
- **`providerOptions` 与 `providerOptionsSchema`**：`catalog.providerOptionsSchema` 必填，是 DSH 支持的 JSON Schema 子集且根必须为 `object`，同时出现在 `describeCatalog()` 与 `session.describe().catalog` 中。`config.providerOptions` 和传入的 `configChanges.providerOptions` 都是普通 JSON 对象（值可包含 `null`、嵌套对象和数组），Hub 只按该 schema 做通用校验并原样透传，不解释 key 的业务含义、默认值、缺省或合并语义；这些语义、默认值以及 `providerOptions` 的 UI 由 adapter 自己定义和实现。`hub_inspect_adapter` 会把 `providerOptionsSchema` 与默认配置返回给 agent。草稿阶段 Hub 提供 `agentHub.draft.providerOptions` 这个按 `adapterType` 匹配的 keyed 客户端插槽，客户端入口只导出插槽常量 `HUB_DRAFT_PROVIDER_OPTIONS_SLOT` 与参数类型 `DraftProviderOptionsOwnerProps`。adapter 客户端插件注册自己的组件，从 owner props 读取当前草稿、`catalog.providerOptionsSchema` 与 `providerOptions`，并通过 `updateProviderOptions` 写入；Hub 负责校验、保存并让后续 `describeCatalog()` 与正式会话启动使用最新草稿配置。没有插件贡献时草稿输入区不显示额外控件，只使用目录返回的默认配置。
- **命令与 skill 暴露范围**：adapter 会话只暴露 adapter 自己通过目录声明的命令与 skill；DSH 宿主命令和 DSH 客户端斜杠命令在 adapter 会话与 adapter 草稿中不暴露、也不执行。adapter 草稿阶段的斜杠命令暂不执行；正式 adapter 会话中，adapter 声明的命令和 skill 仍按普通 DSH 命令方式出现并作为 command 输入交给 adapter。
- **工作目录约定**：`launch.cwd` 为本次会话启动目录。若外部进程在运行中自行切换了工作目录，应发出 `{ type: "cwd", cwd }` 事件以便宿主同步更新工作目录投影。

## 三、输入投递、事件流与轮次规则

### 1. 输入模式（`session.send(input, mode, context)`）

- `context.turnId` 唯一标识当前轮次，该轮产生的所有流式增量、完整回复、外部工具与结束事件都必须原样携带同一 `turnId`。
- `mode` 取值：`"followup"` 开启新轮次（接收用户消息数组或斜杠命令）；`"steer"` 在运行中插入下一步引导；`"inject"` 在轮次开始前或上下文变化时注入宿主运行时环境快照。
  - `inject` 只添加上下文，不代表新的用户请求，也不应自己触发一次额外的模型查询。支持在不触发查询的情况下追加消息的外部 harness 应直接送达；没有这种接口的 harness 可以在下一次 `followup` 或 `steer` 时把暂存的上下文前置合并到模型输入中，但不得静默丢弃，也不得把上下文单独当成用户轮次发起请求。

### 2. 事件判别联合（`session.events()`）

| 事件 `type`                                   | 作用域 | 关键语义约束                                                                                                                                           |
| --------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `assistant-delta`                             | 轮次内 | 按块下标增量流式推送 `text` 或 `reasoning` 文本片段                                                                                                    |
| `assistant`                                   | 轮次内 | 提交完整回复块数组；仅当本轮正在执行取消时允许标记 `interrupted: true`；可选携带非 `null` 的 `revertToken` 供消息级回退使用                            |
| `external-tool-call` / `external-tool-result` | 轮次内 | 上报外部原生工具调用与结果（内置 9 种标准工具 `kind` 及 `adapter_custom`），宿主校验配对后写入统一时间线记录                                           |
| `timeline`                                    | 轮次内 | 上报非工具类的自定义时间线卡片（同 `id` 增量覆盖最新 `data`，保持首次出现位置）                                                                        |
| `turn-end`                                    | 轮次内 | 判别联合：`reason: "error"` 分支必须携带 `{ message, code: string \| null }`；`"completed"`、`"aborted"`、`"max-tokens"`、`"refusal"` 分支不带 `error` |
| `config` / `commands` / `cwd`                 | 会话级 | 主动同步配置目录变更、斜杠命令与技能列表更新、或外部工作目录变更                                                                                       |
| `fatal`                                       | 会话级 | 报告不可恢复的运行时故障，宿主会终止活跃轮次、中止在途本地工具并释放当前连接                                                                           |

- **恢复点（`revertToken`）**：`assistant` 事件可选携带 `revertToken`，其内容和粒度由 adapter 根据原生 harness 的能力决定，Hub 只原样保存。assistant 消息仅在其事件携带 `revertToken` 时记录恢复点；每轮首步的用户消息继承最近一条带 `revertToken` 的 assistant 消息的恢复点，之前没有这类消息时不记录。回退入口仅在消息有恢复点、adapter 在 `describe()` 中声明 `revertConversation: true`、且会话不是 `subagent` 或 `side` 类型时显示；`launch.origin.kind === 'revert'` 会携带对应 token。adapter 可以只为原生历史支持的边界提供恢复点，不要求所有 harness 都支持任意消息粒度的历史切分。
- **取消协议（`session.interrupt()`）**：宿主请求取消活跃轮次时调用，返回的 Promise 必须在外部轮次彻底结算后才 resolve；若需保留半截回复，必须在发出 `turn-end` 之前先发出带 `interrupted: true` 的 `assistant` 事件。

## 四、DSH 工具桥接、共享 Skill 与交互审批

1. **进程内工具服务（`launch.tools`）与 MCP 命名**：
   - `launch.tools` 提供同进程内的 `listTools()` 与 `callTool({ callId, name, arguments, signal })`（非网络地址；Hub 不提供跨进程 transport，独立 CLI 型适配器需自行搭建本地 stdio 或 socket MCP 桥，把 harness 的 `tools/list` 与 `tools/call` 转接回 `launch.tools`）。
   - 挂载到外部模型时，统一使用 MCP 服务名 `HARNESS_MCP_SERVER_NAME`（`"dsh"`）与工具名前缀 `HARNESS_MCP_TOOL_PREFIX`（`"mcp__dsh__"`）。
   - **工具声明配对**：调用 `callTool` 时传入的 `callId` 与 `name` 必须分别匹配同一轮 `assistant` 事件中声明的 `tool-call` 块的 `id` 与 `name`；`callId` 在整条会话历史中不能复用，重复或跨 turn 复用会被拒绝（宿主设有认领等待屏障，确保会话事件顺序严密闭合；外部自身执行的本地工具走 `external-tool-*` 事件，不经过 `callTool`）。
   - **进程外调用 id 映射**：独立进程 harness 的 MCP 调用不经过同进程通道，adapter 需要把 harness 随工具调用携带的原生调用 id 映射为 `callId`，并把工具调用映射回原始 DSH 工具名。例如 Codex app-server 在 MCP `tools/call` 的 `params._meta.callId` 中携带原生调用 id，Claude Code 使用 `claudecode/toolUseId`；这些字段由各家 harness 约定，Hub 只校验映射后的 `callId`、`name` 满足上面的声明配对规则并在会话内唯一。
2. **共享 DSH Skill**：调用 `readSharedSkill()` 读取本包内置的 `skills/dsh/SKILL.md`，以各外部工具支持的本地插件或技能目录形式挂载，向外部模型说明 `mcp__dsh__*` 工具分工，避免将整段原生 DSH 系统提示词硬拼进自带预设的外部工具中。
3. **用户交互与权限审批（`launch.interactions.request`）**：
   - 支持 `permission`、`plan`、`questions`、`form` 四类交互请求，响应均为严格的判别联合类型：
     - `permission`：`decision: "allowed-once"` 携带非空 `actionId` 与 `updatedInput: JsonValue | null`（`null` 表示未修改原参数）；`decision: "rejected"` 携带 `actionId: string | null` 与 `reason: string | null`；`"cancelled"` 与 `"unavailable"` 无附加字段。
     - `plan`：`approved: true` 无附加字段；`approved: false` 携带 `feedback: string | null`。
   - Hub 会把 adapter Session 的 DSH 权限固定写为全通：`permission/preset` 与 `sandbox/mode` 为 `danger-full-access`，`approval/policy` 为 `never`。因此经 `launch.tools.callTool` 执行的 DSH 工具不会触发 DSH approval 或 auto-review，是否询问用户由外部 harness 的权限机制决定。
   - 外部 harness 发起且需要用户决定的权限请求（包括其原生工具与 MCP 工具）必须由 adapter 通过 `launch.interactions.request` 交给 Hub，并遵守返回的允许、拒绝或取消结果；Hub 通过 DSH `userQuestions` 展示并记录 `approval/asked`、`approval/decided` 审计事件，该通道不读取也不受该 Session 的 DSH approval policy 影响。adapter 不应在未询问用户的情况下把这类请求改为允许。

## 五、客户端自定义时间线渲染器（可选）

9 种标准外部工具（`shell`、`read`、`write`、`edit_replace`、`edit_patch`、`file_search`、`content_search`、`web_search`、`fetch`）已内置与 DSH 原生风格一致的终端、Diff 与输入输出卡片。若适配器需要为自定义工具或自定义时间线事件提供专属 React 视图，可从 `@plusls/dsh-agent-hub/client` 注册：

```ts
import {
  registerHarnessExternalToolRenderer,
  registerHarnessTimelineRenderer,
} from '@plusls/dsh-agent-hub/client'

const disposeTool = registerHarnessExternalToolRenderer(
  'claude-code',
  'NotebookEdit',
  1,
  ({ view }) => /* ReactNode */ null,
)
const disposeCard = registerHarnessTimelineRenderer(
  'claude-code',
  'subagent-progress',
  1,
  ({ data }) => /* ReactNode */ null,
)
```
