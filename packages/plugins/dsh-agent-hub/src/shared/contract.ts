/** Agent Hub 对外契约：协议版本、能力协商、函数式接口与边界类型。 */

import type { ContentBlock, ContextFormed } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {
  HarnessActivity,
  HarnessAdapterInfo,
  HarnessCapabilities,
  HarnessCapabilityRequest,
  HarnessCatalog,
  HarnessCatalogInfo,
  HarnessCatalogRequest,
  HarnessCommand,
  HarnessConfigChanges,
  HarnessConfigControl,
  HarnessConfigState,
  HarnessHistoryMessage,
  HarnessInput,
  HarnessInputKind,
  HarnessInputMode,
  HarnessLaunchConfig,
  HarnessListSessionsRequest,
  HarnessMessage,
  HarnessMessageSource,
  HarnessMode,
  HarnessModel,
  HarnessPersistence,
  HarnessProviderOptions,
  HarnessReasoningEffort,
  HarnessSessionSummary,
  HarnessSessionInfo,
  HarnessSkill,
  HarnessStatus,
} from './schema/adapter.ts'
import type { HarnessEvent, HarnessTurnEndReason } from './schema/events.ts'
import type {
  HubTimelineEntry,
  PluginTimelineEntry,
  TimelineEntry,
  TimelineViewEntry,
} from './schema/timeline.ts'
import type {
  ExternalToolCall,
  ExternalToolCallRecord,
  ExternalToolInput,
  ExternalToolOutcome,
  ExternalToolResult,
  ExternalToolResultRecord,
  ExternalToolTodoItem,
  ExternalToolView,
} from './schema/external-tools.ts'
import type {
  HarnessFormField,
  HarnessInteractionRequest,
  HarnessInteractionResponse,
  HarnessPermissionAction,
  HarnessPermissionRequest,
  HarnessPermissionResponse,
  HarnessQuestion,
  HarnessQuestionAnswer,
  HarnessQuestionOption,
} from './schema/interactions.ts'

export const HARNESS_PROTOCOL_VERSION = 1
export const HARNESS_PROVIDER_PREFIX = 'agent-hub:'
export const HUB_SESSION_PREFIX = 'hub-'
export const ADAPTER_ID_PATTERN = /^[a-z][a-z0-9-]*$/
export const TIMELINE_KIND_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/** 外部工具调用与结果写入非 surface 的 Session 插件记录。 */
export const EXTERNAL_TOOL_CALL_RECORD = 'plugin:agent-hub/external-tool-call'
export const EXTERNAL_TOOL_RESULT_RECORD = 'plugin:agent-hub/external-tool-result'

/** 外部 harness 挂载 DSH 工具面时使用的固定 MCP server 名与工具名前缀。 */
export const HARNESS_MCP_SERVER_NAME = 'dsh'
export const HARNESS_MCP_TOOL_PREFIX = 'mcp__' + HARNESS_MCP_SERVER_NAME + '__'
export const DSH_SHARED_SKILL_NAME = 'dsh'

export function harnessMcpToolName(name: string): string {
  return HARNESS_MCP_TOOL_PREFIX + name
}

export function harnessProviderId(adapterId: string): string {
  return HARNESS_PROVIDER_PREFIX + adapterId
}

/** 读取投影使用的稳定条目身份；owner 前缀避免 Hub 与 plugin id 冲突。 */
export function timelineEntryId(entry: TimelineEntry): string {
  return entry.owner === 'hub' ? 'hub:\u0000' + entry.data.callId : 'plugin:\u0000' + entry.id
}
export const HARNESS_CAPABILITY_KEYS = [
  'steer',
  'modelSwitch',
  'resume',
  'fork',
  'revertConversation',
  'streaming',
  'timeline',
  'externalTools',
  'commands',
  'skills',
  'listSessions',
  'history',
  'configure',
  'archive',
  'outputSchema',
  'describeCatalog',
] as const

export type HarnessCapabilityKey = (typeof HARNESS_CAPABILITY_KEYS)[number]

export const HOST_CAPABILITIES: HarnessCapabilityRequest = {
  steer: true,
  modelSwitch: true,
  resume: true,
  fork: true,
  revertConversation: true,
  streaming: true,
  timeline: true,
  externalTools: true,
  commands: true,
  skills: true,
  listSessions: true,
  history: true,
  configure: true,
  archive: true,
  outputSchema: false,
  describeCatalog: true,
  inputs: ['text', 'image', 'file'],
}

export function negotiateCapabilities(
  requested: HarnessCapabilityRequest,
  host: HarnessCapabilityRequest = HOST_CAPABILITIES,
): HarnessCapabilities {
  const flags: Record<HarnessCapabilityKey, boolean> = {
    steer: requested.steer === true && host.steer === true,
    modelSwitch: requested.modelSwitch === true && host.modelSwitch === true,
    resume: requested.resume === true && host.resume === true,
    fork: requested.fork === true && host.fork === true,
    revertConversation: requested.revertConversation === true && host.revertConversation === true,
    streaming: requested.streaming === true && host.streaming === true,
    timeline: requested.timeline === true && host.timeline === true,
    externalTools: requested.externalTools === true && host.externalTools === true,
    commands: requested.commands === true && host.commands === true,
    skills: requested.skills === true && host.skills === true,
    listSessions: requested.listSessions === true && host.listSessions === true,
    history: requested.history === true && host.history === true,
    configure: requested.configure === true && host.configure === true,
    archive: requested.archive === true && host.archive === true,
    outputSchema: requested.outputSchema === true && host.outputSchema === true,
    describeCatalog: requested.describeCatalog === true && host.describeCatalog === true,
  }
  const hostInputs = host.inputs ?? ['text']
  const requestedInputs = requested.inputs ?? ['text']
  const inputs = [...new Set(requestedInputs)].filter(kind => hostInputs.includes(kind))
  return { ...flags, inputs }
}

export interface HarnessPersistenceStore {
  read: () => Promise<HarnessPersistence | undefined>
  write: (state: HarnessPersistence) => Promise<void>
}

export interface HarnessInteractions {
  request: (request: HarnessInteractionRequest, signal: AbortSignal) => Promise<HarnessInteractionResponse>
}

export interface HarnessToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

export interface HarnessToolCall {
  /** 调用方原生 assistant tool-call 的 id；DSH tool/call、tool/result 使用同一个 id。 */
  readonly callId: string
  readonly name: string
  readonly arguments: string
  readonly signal: AbortSignal
}

export interface HarnessToolResult {
  readonly content: readonly ContentBlock[]
  readonly isError: boolean
}

/**
 * Hub 进程内 DSH 工具服务器。adapter 同进程时可直接调用；
 * 原生 harness 若是独立进程，adapter 负责用 stdio 或本地 socket 的 MCP
 * 或其他等价桥接暴露这些工具，Hub 核心不提供跨进程 transport。
 * 通过 MCP 暴露时必须使用 HARNESS_MCP_SERVER_NAME 作为 server 名，
 * harness 侧工具名遵循 HARNESS_MCP_TOOL_PREFIX + <name>。
 */
export interface HarnessToolServer {
  listTools: () => Promise<readonly HarnessToolDefinition[]>
  /** adapter 原生工具执行器直接调用 DSH tools pipeline。 */
  callTool: (request: HarnessToolCall) => Promise<HarnessToolResult>
}

export type HarnessLaunchOrigin =
  | { readonly kind: 'create' }
  | { readonly kind: 'resume' }
  | { readonly kind: 'fork'; readonly parentSessionId: string }
  | {
    readonly kind: 'revert'
    readonly parentSessionId: string
    readonly token: import('./schema/common.ts').JsonValue
  }
  | { readonly kind: 'import' }

export interface HarnessSendContext {
  /** Hub turn identity；后续 assistant、delta、timeline、turn-end 必须携带同一 id。 */
  readonly turnId: string
}

/** Hub 为 adapter 提供的只读附件读取能力；adapter 不接触附件存储。 */
export interface HarnessAttachments {
  readImage: (
    attachment: Extract<ContentBlock, { type: 'image' }>['attachment'],
    signal?: AbortSignal,
  ) => Promise<{
    attachment: Extract<ContentBlock, { type: 'image' }>['attachment']
    data: Uint8Array
  }>
  readFile: (
    attachment: Extract<ContentBlock, { type: 'file' }>['attachment'],
    signal?: AbortSignal,
  ) => Promise<Uint8Array>
}

export interface HarnessLaunch {
  readonly sessionId: string
  readonly cwd: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly config: HarnessLaunchConfig
  readonly origin: HarnessLaunchOrigin
  /**
   * Hub 用 DSH systemPrompt.assemble 组装的完整原生 DSH system prompt。
   * 自带 system prompt preset 的外部 harness 保留自身 preset，不整段追加此字段；
   * DSH 能力说明使用 Hub 共享 skill，工具说明使用 MCP server dsh 的 schema。
   */
  readonly systemPrompt: string
  readonly tools: HarnessToolServer
  readonly persistence: HarnessPersistenceStore
  readonly interactions: HarnessInteractions
  readonly attachments: HarnessAttachments
  readonly signal: AbortSignal
}

/** Hub 拥有的跨 harness 共享 skill；adapter 按各自机制挂载，不自行复制说明。 */
export interface HarnessSharedSkill {
  readonly name: string
  readonly path: string
  readonly content: string
}

export interface HarnessSession {
  describe: () => Promise<HarnessSessionInfo>
  /**
   * 发送当前 turn 的输入；context.turnId 是该 turn 的唯一身份，
   * adapter 的 turn 级事件必须复制同一个 turnId。
   */
  send: (input: HarnessInput, mode: HarnessInputMode, context: HarnessSendContext) => Promise<void>
  /**
   * 请求停止当前原生 turn。返回值只在原生 turn 已经 settle 后完成；
   * adapter 必须在 turn-end 之前上报原生保留的 interrupted 内容。
   */
  interrupt: () => Promise<void>
  setModel?: (model: string, reasoningEffort?: string) => Promise<HarnessSessionInfo>
  configure?: (changes: HarnessConfigChanges) => Promise<HarnessSessionInfo>
  activity: () => Promise<readonly HarnessActivity[]>
  stopActivity: () => Promise<void>
  events: () => AsyncIterable<HarnessEvent>
  dispose: () => Promise<void>
  listCommands?: () => Promise<readonly HarnessCommand[]>
  listSkills?: () => Promise<readonly HarnessSkill[]>
}

export interface HarnessAdapter {
  readonly id: string
  status: () => Promise<HarnessStatus>
  describe: () => Promise<HarnessAdapterInfo>
  describeCatalog?: (request: HarnessCatalogRequest, signal: AbortSignal) => Promise<HarnessCatalogInfo>
  openSession: (launch: HarnessLaunch) => Promise<HarnessSession>
  listSessions?: (request: HarnessListSessionsRequest) => Promise<readonly HarnessSessionSummary[]>
  readHistory?: (persistence: HarnessPersistence) => Promise<readonly HarnessHistoryMessage[]>
  archive?: (persistence: HarnessPersistence) => Promise<void>
  unarchive?: (persistence: HarnessPersistence) => Promise<void>
}

export interface AgentHubLike {
  registerAdapter: (adapter: HarnessAdapter) => Promise<() => Promise<void>>
  listAdapters: () => readonly HarnessAdapter[]
}

export interface TimelineNotification {
  readonly sessionId: string
  readonly adapterId: string
  readonly seq: number
  readonly entry: TimelineEntry
}

export type {
  ContentBlock,
  HubTimelineEntry,
  PluginTimelineEntry,
  TimelineEntry,
  TimelineViewEntry,
  HarnessActivity,
  HarnessAdapterInfo,
  HarnessCapabilities,
  HarnessCapabilityRequest,
  HarnessCatalogInfo,
  HarnessCatalogRequest,
  HarnessCatalog,
  HarnessCommand,
  HarnessConfigChanges,
  HarnessConfigControl,
  HarnessConfigState,
  HarnessEvent,
  HarnessFormField,
  HarnessHistoryMessage,
  HarnessInput,
  HarnessInputKind,
  HarnessInputMode,
  HarnessMessage,
  HarnessMessageSource,
  HarnessInteractionRequest,
  HarnessInteractionResponse,
  HarnessLaunchConfig,
  HarnessListSessionsRequest,
  HarnessMode,
  HarnessModel,
  HarnessPermissionAction,
  HarnessPermissionRequest,
  HarnessPermissionResponse,
  HarnessPersistence,
  HarnessProviderOptions,
  HarnessQuestion,
  HarnessQuestionAnswer,
  HarnessQuestionOption,
  HarnessReasoningEffort,
  HarnessSessionSummary,
  HarnessSessionInfo,
  HarnessSkill,
  HarnessStatus,
  HarnessTurnEndReason,
  ExternalToolCall,
  ExternalToolCallRecord,
  ExternalToolInput,
  ExternalToolOutcome,
  ExternalToolResult,
  ExternalToolResultRecord,
  ExternalToolTodoItem,
  ExternalToolView,
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'agent-hub-context': { kind: 'agent-hub-context' } & ContextFormed
    'agent-hub-command': { kind: 'agent-hub-command'; name: string; arguments: string }
    'agent-message': { kind: 'agent-message'; form: 'relay'; senderSessionId: SessionId }
  }
}
