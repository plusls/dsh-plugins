/** SessionLifecycle 的共享类型与纯辅助函数：会话 ID、配置记录、origin 能力校验和目录规范化。 */

import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import { realpathNormalize } from '@deepseek-ai/dsh-workspace'
import type {
  AgentHandle,
  AgentOptions,
  AgentSetup,
  ModelSelection,
} from '@deepseek-ai/dsh-agent'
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
  type HarnessConfigState,
  type HarnessLaunchConfig,
  type HarnessLaunchOrigin,
  type HarnessPersistence,
  type HarnessProviderOptions,
} from '../shared/contract.ts'
import type { RegisteredAdapterInfo } from './models.ts'
import type { ConfigRecord, SessionRecord } from './records.ts'
import type { CheckoutRecord } from '../shared/schema/storage.ts'
import type { HubRelations } from './relations.ts'
import type { PendingCheckouts } from './pending-checkouts.ts'
import type { HubReplaceBlankRuntimePayload } from '../shared/schema/hub.ts'
import type { HubAgentSummary } from '../shared/schema/hub.ts'
import type {
  HubActiveTurnBehavior,
  HubAgentToolView,
} from './tool-views.ts'

export type StartHubAgentOptions = import('../shared/schema/hub.ts').HubStartAgentPayload & {
  readonly callerSessionId?: string
  readonly signal?: AbortSignal
}

/** 在已有 Checkout 中创建一个尚无首条消息的 Hub Session。 */
export interface StartBlankHubAgentOptions {
  readonly checkoutId: string
  readonly adapterId: string
  /** 为 true 时优先复用同 Checkout 内同 adapter 的未启动 Hub Session。 */
  readonly reuseBlank?: boolean
  /** 内部调用指定的初始当前目录；省略时使用 Checkout 默认路径。 */
  readonly workingDirectory?: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly agentPreset?: string
  readonly config?: HarnessLaunchConfig
  readonly signal?: AbortSignal
}

/** 在首条消息发送前，把 Checkout 中的 blank Session 切换到另一种运行时。 */
export type ReplaceBlankRuntimeOptions = Omit<HubReplaceBlankRuntimePayload, 'sessionId'> & {
  readonly sessionId: string
  readonly signal?: AbortSignal
}

export type DescribeHubCatalogOptions = import('../shared/schema/hub.ts').HubDescribeCatalogPayload & {
  readonly callerSessionId?: string
  readonly signal?: AbortSignal
}

export type ImportHubSessionOptions = import('../shared/schema/hub.ts').HubImportSessionPayload & {
  readonly callerSessionId?: string
  readonly signal?: AbortSignal
}

export interface RevertHubAgentOptions {
  readonly atSeq?: number
  readonly createdBy?: string
  readonly signal?: AbortSignal
}

export interface ListHubAgentsOptions {
  readonly statuses?: readonly ('running' | 'idle' | 'cold')[]
  readonly adapterId?: string
  readonly checkoutId?: string
  readonly includeArchived?: boolean
  readonly limit?: number
  readonly cursor?: string
}

export interface ListHubAgentsResult {
  readonly agents: readonly HubAgentToolView[]
  readonly nextCursor?: string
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
  readonly pendingCheckouts: PendingCheckouts
  readonly createCheckout: (options: {
    readonly path: string
    readonly title?: string | null
    readonly workspaceId?: string
    readonly archived?: boolean
    readonly kind?: 'local' | 'worktree'
    /** 已归档会话的工作树可能已被 DSH 回收，允许 Checkout 路径末尾目录不存在。 */
    readonly allowMissingDirectory?: boolean
  }) => Promise<CheckoutRecord>
  readonly emitAgentsChanged: (sessionId: string) => void
}

export interface RequestedSelection {
  readonly model?: string
  readonly reasoningEffort?: string
}

export interface PublishParams {
  readonly mode: 'create' | 'resume'
  readonly data?: SessionData
  readonly sessionId: SessionId
  readonly adapter: HarnessAdapter
  readonly adapterInfo: RegisteredAdapterInfo
  readonly providerId: string
  readonly requestedSelection?: RequestedSelection
  readonly baseOptions?: AgentOptions
  readonly meta?: SessionHeaderMeta
  readonly origin: HarnessLaunchOrigin
  readonly checkoutId: string
  readonly workingDirectory?: string
  readonly initialConfig?: ConfigRecord
  readonly initialPersistence?: HarnessPersistence
  readonly title?: string
  readonly setup?: AgentSetup
  readonly signal?: AbortSignal
}

export type HubHandle = AgentHandle & { readonly agent: HubAgent }

export interface PublishCreatedInput {
  readonly entry: AdapterEntry
  readonly checkoutId: string
  readonly sessionId: SessionId
  readonly cwd: string
  readonly workingDirectory?: string | undefined
  readonly origin: HarnessLaunchOrigin
  readonly presetId: string | undefined
  readonly config: HarnessLaunchConfig | undefined
  readonly requestedSelection?: RequestedSelection | undefined
  readonly data?: SessionData | undefined
  readonly initialPersistence?: HarnessPersistence | undefined
  readonly title?: string | undefined
  readonly setup?: AgentSetup | undefined
  readonly signal?: AbortSignal | undefined
}
export function requestedSelectionOf(input: { readonly model?: string | undefined; readonly reasoningEffort?: string | undefined }): RequestedSelection | undefined {
  if (input.model === undefined && input.reasoningEffort === undefined) return undefined
  return {
    ...input.model === undefined ? {} : { model: input.model },
    ...input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort },
  }
}

const SESSION_TITLE_MAX_BYTES = 200

export function normalizeTitleOption(title: string | undefined): string | undefined {
  if (title === undefined) return undefined
  const normalized = normalizeSessionTitle(title, SESSION_TITLE_MAX_BYTES)
  if (normalized.length === 0) throw new TypeError('title must contain visible text')
  return normalized
}

export function requireSessionCheckout(relations: HubRelations, sessionId: string): CheckoutRecord {
  const checkout = relations.checkoutOfSession(sessionId)
  if (checkout === undefined) throw new Error('session has no checkout binding: ' + sessionId)
  return checkout
}

export function hubAgentSummaryOf(
  hub: HubAgent,
  relations: HubRelations,
  createdBy: string | undefined,
): HubAgentSummary {
  const cwd = hub.currentWorkingDirectory()
  const model = hub.model.current()
  return {
    sessionId: String(hub.id),
    adapterId: hub.adapterId,
    checkoutId: requireSessionCheckout(relations, String(hub.id)).id,
    status: hub.status,
    ...model === undefined ? {} : { model: model.model },
    ...cwd === undefined ? {} : { cwd },
    ...createdBy === undefined ? {} : { createdBy },
  }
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
    ...base?.maxTokens === undefined ? {} : { maxTokens: base.maxTokens },
    provider: providerId,
  }
}

export function effectiveOrigin(record: SessionRecord): HarnessLaunchOrigin {
  if (record.launch?.kind === 'fork') {
    return {
      kind: 'fork',
      parentSessionId: record.launch.parentSessionId,
    }
  }
  if (record.launch?.kind === 'revert') {
    return {
      kind: 'revert',
      parentSessionId: record.launch.parentSessionId,
      token: record.launch.token,
    }
  }
  if (record.launch?.kind === 'import') return { kind: 'import' }
  return { kind: 'resume' }
}

export function requireCapability(
  info: RegisteredAdapterInfo,
  key: Exclude<keyof HarnessCapabilities, 'inputs'>,
  operation: string,
): void {
  if (!info.capabilities[key]) throw new Error('harness adapter does not support ' + operation)
}

export function validateOriginCapabilities(info: RegisteredAdapterInfo, origin: HarnessLaunchOrigin): void {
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
  if (typeof text !== 'string' || text.trim().length === 0) throw new TypeError('message must not be empty')
  return text
}

export function newSessionId(adapterId: string): SessionId {
  return brandString<SessionId>(HUB_SESSION_PREFIX + adapterId + '-' + randomUUID())
}

export async function canonicalExistingDirectory(cwd: string): Promise<string> {
  const canonical = await realpathNormalize(resolve(cwd))
  if (!(await stat(canonical)).isDirectory()) throw new Error('cwd is not a directory: ' + canonical)
  return canonical
}

function isMissingPathError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

/**
 * 规范化已归档会话的目录路径，允许末尾目录已被回收。
 * 目录存在时与 canonicalExistingDirectory 一致；缺失时解析最近仍存在的祖先并拼回缺失部分。
 */
export async function canonicalArchivedDirectory(cwd: string): Promise<string> {
  const absolute = resolve(cwd)
  try {
    return await canonicalExistingDirectory(absolute)
  } catch (error: unknown) {
    if (!isMissingPathError(error)) throw error
  }
  const segments = [basename(absolute)]
  let current = dirname(absolute)
  for (;;) {
    try {
      const canonicalAncestor = await realpathNormalize(current)
      if (!(await stat(canonicalAncestor)).isDirectory()) {
        throw new Error('cwd ancestor is not a directory: ' + canonicalAncestor)
      }
      return resolve(canonicalAncestor, ...segments.toReversed())
    } catch (error: unknown) {
      if (!isMissingPathError(error)) throw error
      const parent = dirname(current)
      if (parent === current) return absolute
      segments.push(basename(current))
      current = parent
    }
  }
}

export function pathWithinWorkspace(workspacePath: string, path: string): boolean {
  const rel = relative(workspacePath, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

export function configRecord(config: HarnessLaunchConfig | undefined): ConfigRecord | undefined {
  if (config === undefined) return undefined
  return {
    providerOptions: config.providerOptions ?? {},
    ...config.mode === undefined ? {} : { mode: config.mode },
  }
}

export function configView(record: ConfigRecord, selection: ModelSelection): HarnessConfigState {
  return {
    model: selection.model,
    ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
    ...record.mode === undefined ? {} : { mode: record.mode },
    providerOptions: record.providerOptions,
  }
}
