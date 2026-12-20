/** SessionLifecycle 的共享类型与纯辅助函数：会话 ID、配置记录、origin 能力校验和目录规范化。 */

import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import { realpathNormalize } from '@deepseek-ai/dsh-workspace'
import type { AgentHandle, AgentOptions, AgentSetup, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { SessionData } from '@deepseek-ai/dsh-session-data'
import type { SessionEvent, SessionHeaderMeta, SessionId } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import { normalizeSessionTitle } from '@deepseek-ai/dsh-session-title'
import type { HubAgent, HubCheckoutBinding } from './agent.ts'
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
import type {
  CheckoutRecord,
  SessionAdapterConfig,
  StoredSessionRecord,
} from '../shared/schema/storage.ts'
import type { HubRelations } from './relations.ts'
import type { LiveAgentPublisher } from './live-agent-publisher.ts'
import type { CheckoutManager } from './checkout-manager.ts'
import type { HubAgentSummary, HubLiveAgentSummary } from '../shared/schema/hub.ts'
import type { SessionRuntime } from '../shared/schema/session-runtime.ts'
import { titleOfEvents, type HubActiveTurnBehavior } from './tool-views.ts'
import { sessionRuntimeOfRecord } from './session-runtime.ts'
import { readHubSessionHeader } from './session-read.ts'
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
  readonly checkouts: CheckoutManager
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
  readonly binding: HubCheckoutBinding
  readonly workingDirectory?: string
  readonly initialConfig?: SessionAdapterConfig
  readonly initialLaunchConfig?: HarnessLaunchConfig
  readonly initialCatalog?: HarnessCatalogInfo
  readonly initialPersistence?: HarnessPersistence
  readonly handshakePersistence?: HarnessPersistence
  readonly beforeCommit?: () => Promise<void>
  readonly title?: string
}

export interface PublishResumeParams extends PublishBaseParams {
  readonly mode: 'resume'
  readonly checkoutId: string
  /** 冷恢复按 origin、句柄与 step/start 选择的启动语义；省略时按 resume。 */
  readonly launchOrigin?: HarnessLaunchOrigin
}

export type PublishParams = PublishCreateParams | PublishResumeParams

export type HubHandle = AgentHandle & { readonly agent: HubAgent }

export interface PublishCreatedInput {
  readonly entry: AdapterEntry
  readonly binding: HubCheckoutBinding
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

export async function sessionCreatedAt(ctx: Context, sessionId: SessionId): Promise<number> {
  const header = await readHubSessionHeader(ctx, sessionId)
  return header.createdAt
}

export function requireSessionCheckout(relations: HubRelations, sessionId: string): CheckoutRecord {
  const checkout = relations.checkoutOfSession(sessionId)
  if (checkout === undefined) throw new Error('session has no checkout binding: ' + sessionId)
  return checkout
}

/** 管理工具只有处理绑定了 Checkout 的会话；记录和 Checkout 必须同时存在。 */
export interface ManagedSession {
  readonly sessionId: string
  readonly record: StoredSessionRecord
  readonly checkout: CheckoutRecord
  readonly runtime: SessionRuntime
}

export function requireManagedSession(relations: HubRelations, sessionId: string): ManagedSession {
  const record = relations.sessionRecord(sessionId)
  if (record === undefined) throw new Error('session has no checkout binding: ' + sessionId)
  const checkout = relations.checkout(record.checkout_id)
  if (checkout === undefined) throw new Error('session checkout is missing: ' + sessionId)
  return { sessionId, record, checkout, runtime: sessionRuntimeOfRecord(record) }
}

export function hubLiveAgentSummaryOf(
  hub: HubAgent,
  relations: HubRelations,
  createdBy: string | undefined,
): HubLiveAgentSummary {
  const model = hub.model.current()
  return {
    sessionId: String(hub.id),
    adapterId: hub.adapterId,
    checkoutId: requireSessionCheckout(relations, String(hub.id)).id,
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
): HubAgentSummary {
  return { runtime: 'adapter', ...hubLiveAgentSummaryOf(hub, relations, createdBy) }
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

export async function canonicalExistingDirectory(cwd: string): Promise<string> {
  const canonical = await realpathNormalize(resolve(cwd))
  if (!(await stat(canonical)).isDirectory())
    throw new Error('cwd is not a directory: ' + canonical)
  return canonical
}

function isMissingPathError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
  )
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
