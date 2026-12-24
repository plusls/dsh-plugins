/** SessionLifecycle 的共享类型与纯辅助函数：会话 ID、配置记录与 origin 能力校验。 */

import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AgentHandle, AgentOptions, AgentSetup, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { SessionData } from '@deepseek-ai/dsh-session-data'
import type { SessionEvent, SessionHeaderMeta, SessionId } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import { normalizeSessionTitle } from '@deepseek-ai/dsh-session-title'
import type { HubAgent } from './agent.ts'
import type { AdapterEntry, AdapterRegistry } from './adapter-registry.ts'
import {
  HUB_SESSION_PREFIX,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessCatalogInfo,
  type HarnessConfigState,
  type HarnessCreateOrigin,
  type HarnessLaunchConfig,
  type HarnessLaunchOrigin,
  type HarnessPersistence,
  type HarnessProviderOptions,
} from '../shared/contract.ts'
import type { RegisteredAdapterInfo } from './models.ts'
import type { AdapterSessionRecord, SessionAdapterConfig } from '../shared/schema/storage.ts'
import type { HubRelations } from './relations.ts'
import type { LiveAgentPublisher } from './live-agent-publisher.ts'
import type { SessionGroupManager } from './session-group.ts'
import type { HubAgentSummary, HubLiveAgentSummary, SessionOwner } from '../shared/schema/hub.ts'
import { titleOfEvents, type HubActiveTurnBehavior } from './tool-views.ts'
import type { ServiceCallOptions } from './public-service.ts'

type StartHubAgentPayload = import('../shared/schema/hub.ts').HubStartAgentPayload

export type DshStartHubAgentOptions = Extract<StartHubAgentPayload, { runtime: { kind: 'dsh' } }> &
  ServiceCallOptions
export type AdapterStartHubAgentOptions = Extract<
  StartHubAgentPayload,
  { runtime: { kind: 'adapter' } }
> &
  ServiceCallOptions
export type StartHubAgentOptions = DshStartHubAgentOptions | AdapterStartHubAgentOptions

export function isDshStartAgentOptions(
  options: StartHubAgentOptions,
): options is DshStartHubAgentOptions {
  return options.runtime.kind === 'dsh'
}

/** 在指定 owner 下创建一个尚无首条消息的 Hub Session。 */
export interface StartBlankHubAgentOptions {
  readonly owner?: SessionOwner
  readonly callerSessionId?: string
  readonly adapterId: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly agentPreset?: string
  readonly config?: HarnessLaunchConfig
  readonly signal?: AbortSignal
}

export type DescribeHubCatalogOptions =
  import('../shared/schema/hub.ts').HubDescribeCatalogPayload & ServiceCallOptions

export type ImportHubSessionOptions = import('../shared/schema/hub.ts').HubImportSessionPayload &
  ServiceCallOptions

export interface RevertHubAgentOptions {
  readonly messageId: string
  readonly createdBy?: string
  readonly signal?: AbortSignal
}

export interface ConfigureHubAgentOptions {
  readonly sessionId: string
  readonly title?: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly mode?: string
  readonly providerOptions?: HarnessProviderOptions
}

export interface SendHubMessageOptions {
  readonly sessionId: string
  readonly text: string
  readonly senderSessionId: string
  readonly activeTurnBehavior?: HubActiveTurnBehavior
  readonly signal?: AbortSignal
}

export interface QueryHubActivityOptions {
  readonly limit?: number
  readonly beforeSeq?: number
}

export interface SessionLifecycleDeps {
  readonly ctx: Context
  readonly adapters: AdapterRegistry
  readonly relations: HubRelations
  readonly publisher: LiveAgentPublisher
  readonly groups: SessionGroupManager
}

export interface RequestedSelection {
  readonly model?: string
  readonly reasoningEffort?: string
}

interface PublishBaseParams {
  readonly data?: SessionData
  readonly sessionId: SessionId
  readonly adapter: HarnessAdapter
  readonly adapterInfo: RegisteredAdapterInfo
  readonly providerId: string
  readonly baseOptions?: AgentOptions
  readonly setup?: AgentSetup
  readonly signal?: AbortSignal
}

export interface PublishCreateParams extends PublishBaseParams {
  readonly mode: 'create'
  readonly requestedSelection?: RequestedSelection
  readonly meta?: SessionHeaderMeta
  readonly origin: HarnessCreateOrigin
  readonly workingDirectory?: string
  readonly initialConfig?: SessionAdapterConfig
  readonly initialLaunchConfig?: HarnessLaunchConfig
  readonly initialCatalog?: HarnessCatalogInfo
  readonly initialPersistence?: HarnessPersistence
  readonly handshakePersistence?: HarnessPersistence
  readonly beforeCommit?: () => Promise<void>
  /** 会话创建后、初始化外部连接前运行的准备步骤，例如登记 worktree 请求。 */
  readonly beforeLaunch?: (hub: HubAgent) => Promise<void> | void
  readonly title?: string
}

export interface PublishResumeParams extends PublishBaseParams {
  readonly mode: 'resume'
  /** 冷恢复按 origin、句柄与 step/start 选择的启动语义；省略时按 resume。 */
  readonly launchOrigin?: HarnessLaunchOrigin
}

export type PublishParams = PublishCreateParams | PublishResumeParams

export type HubHandle = AgentHandle & { readonly agent: HubAgent }

export interface PublishCreatedInput {
  readonly entry: AdapterEntry
  readonly sessionId: SessionId
  readonly cwd: string
  readonly workingDirectory?: string | undefined
  readonly origin: HarnessCreateOrigin
  readonly presetId: string | undefined
  readonly config: HarnessLaunchConfig | undefined
  readonly initialCatalog?: HarnessCatalogInfo | undefined
  readonly requestedSelection?: RequestedSelection | undefined
  readonly data?: SessionData | undefined
  readonly initialPersistence?: HarnessPersistence | undefined
  readonly handshakePersistence?: HarnessPersistence | undefined
  readonly beforeCommit?: (() => Promise<void>) | undefined
  readonly beforeLaunch?: ((hub: HubAgent) => Promise<void> | void) | undefined
  readonly title?: string | undefined
  readonly setup?: AgentSetup | undefined
  readonly signal?: AbortSignal | undefined
}
export function requestedSelectionOf(input: {
  readonly model?: string | undefined
  readonly reasoningEffort?: string | undefined
}): RequestedSelection | undefined {
  if (input.model === undefined && input.reasoningEffort === undefined) return undefined
  return {
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
  }
}

const SESSION_TITLE_MAX_BYTES = 200

export function normalizeTitleOption(title: string | undefined): string | undefined {
  if (title === undefined) return undefined
  const normalized = normalizeSessionTitle(title, SESSION_TITLE_MAX_BYTES)
  if (normalized.length === 0) throw new TypeError('title must contain visible text')
  return normalized
}

/** 管理工具只处理有 adapter 会话记录的会话。 */
export interface ManagedSession {
  readonly sessionId: string
  readonly record: AdapterSessionRecord
}

export function requireManagedSession(relations: HubRelations, sessionId: string): ManagedSession {
  const record = relations.adapterSession(sessionId)
  if (record === undefined) throw new Error('session has no adapter session record: ' + sessionId)
  return { sessionId, record }
}

export function hubLiveAgentSummaryOf(
  hub: HubAgent,
  relations: HubRelations,
  createdBy: string | undefined,
  workspaceId: string | null,
): HubLiveAgentSummary {
  const model = hub.model.current()
  return {
    sessionId: String(hub.id),
    adapterId: hub.adapterId,
    parentSessionId: relations.sessionGroupParentOf(String(hub.id)) ?? null,
    workspaceId,
    status: hub.status,
    title: titleOfEvents(hub.session.snapshotEvents()),
    model: model?.model ?? null,
    cwd: hub.currentWorkingDirectory(),
    createdBy: createdBy ?? null,
  }
}

export function hubAgentSummaryOf(
  hub: HubAgent,
  relations: HubRelations,
  createdBy: string | undefined,
  workspaceId: string | null,
): HubAgentSummary {
  return { runtime: 'adapter', ...hubLiveAgentSummaryOf(hub, relations, createdBy, workspaceId) }
}

export function recordedSelection(events: readonly SessionEvent[]): ModelSelection | undefined {
  let selection: ModelSelection | undefined
  for (const event of events) {
    if (event.type === 'model/selection') selection = event.data
  }
  return selection
}

export function optionsFor(providerId: string, base: AgentOptions | undefined): AgentOptions {
  return {
    ...(base?.maxTokens === undefined ? {} : { maxTokens: base.maxTokens }),
    provider: providerId,
  }
}

export function requireCapability(
  info: RegisteredAdapterInfo,
  key: Exclude<keyof HarnessCapabilities, 'inputs'>,
  operation: string,
): void {
  if (!info.capabilities[key]) throw new Error('harness adapter does not support ' + operation)
}

export function validateOriginCapabilities(
  info: RegisteredAdapterInfo,
  origin: HarnessLaunchOrigin,
): void {
  if (origin.kind === 'resume') requireCapability(info, 'resume', 'resuming a native session')
  if (origin.kind === 'import') requireCapability(info, 'resume', 'importing a native session')
  if (origin.kind === 'fork') requireCapability(info, 'fork', 'forking from a native session')
  if (origin.kind === 'revert') requireCapability(info, 'revertConversation', 'conversation revert')
}

export function latestTurnBoundary(events: readonly SessionEvent[]): number | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    if (events[index]!.type === 'turn/end') return index
  }
  return undefined
}

export function requireMessage(text: string): string {
  if (typeof text !== 'string' || text.trim().length === 0)
    throw new TypeError('message must not be empty')
  return text
}

/** 动态读取 agentPresets 服务解析 preset id；服务未提供时返回请求值本身。 */
export async function resolvePresetId(
  ctx: Context,
  requested: string | undefined,
): Promise<string | undefined> {
  const presets = ctx.get('agentPresets')
  return presets === undefined ? requested : (await presets.resolve(requested)).id
}

export function newSessionId(adapterId: string): SessionId {
  return brandString<SessionId>(HUB_SESSION_PREFIX + adapterId + '-' + randomUUID())
}

export function configRecord(
  config: HarnessLaunchConfig | undefined,
): SessionAdapterConfig | undefined {
  if (config === undefined) return undefined
  return {
    mode: config.mode,
    providerOptions: config.providerOptions ?? {},
  }
}

export function configView(
  record: SessionAdapterConfig,
  selection: ModelSelection,
): HarnessConfigState {
  return {
    model: selection.model,
    reasoningEffort: selection.reasoningEffort ?? null,
    ...(record.mode === null ? {} : { mode: record.mode }),
    providerOptions: record.providerOptions,
  }
}
