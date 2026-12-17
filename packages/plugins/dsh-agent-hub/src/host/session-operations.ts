/** Hub 会话查询与操作：列表、详情、活动、配置、消息和模型选择。 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent, type SessionHeader, type SessionId, type UserMessage } from '@deepseek-ai/dsh-session'
import type { AdapterRegistry } from './adapter-registry.ts'
import type { HubAgent, HubRuntimeChangeRequest } from './agent.ts'
import type { CheckoutManager } from './checkout-manager.ts'
import {
  HUB_SESSION_PREFIX,
  type HarnessCatalogInfo,
  type HarnessConfigChanges,
  type HarnessConfigState,
  type HarnessSessionInfo,
} from '../shared/contract.ts'
import type { LiveAgentPublisher } from './live-agent-publisher.ts'
import {
  validateCatalogInfo,
  validateCatalogRequest,
  validateLaunchConfig,
} from './models.ts'
import type { HubRelations } from './relations.ts'
import type { HubAgentSummary, HubSessionState } from '../shared/schema/hub.ts'
import type { CheckoutRecord } from '../shared/schema/storage.ts'
import { readStoredSession } from './session-snapshot.ts'
import { sessionDirectoryFrom } from './session-directory.ts'
import {
  canonicalExistingDirectory,
  configView,
  hubAgentSummaryOf,
  normalizeTitleOption,
  recordedSelection,
  requireMessage,
  requireManagedSession,
  requireSessionCheckout,
  type ConfigureHubAgentOptions,
  type DescribeHubCatalogOptions,
  type QueryHubActivityOptions,
  type SendHubMessageOptions,
} from './session-lifecycle-support.ts'
import {
  applyNativeSessionTitle,
  nativePermissionMode,
  nativeSelectionFromEvents,
  permissionPresetServiceOf,
  resolveNativeAgent,
} from './native-session.ts'
import {
  DEFAULT_ACTIVITY_LIMIT,
  MAX_ACTIVITY_LIMIT,
  isAgentStatus,
  lastEventTime,
  normalizeLimit,
  projectActivity,
  selectActivity,
  titleOfEvents,
  type ActivityEntry,
  type HubActiveTurnBehavior,
  type HubSendMessageResult,
} from './tool-views.ts'

export interface SessionOperationsDeps {
  readonly ctx: Context
  readonly adapters: AdapterRegistry
  readonly relations: HubRelations
  readonly publisher: LiveAgentPublisher
  readonly checkouts: CheckoutManager
  readonly resume: (sessionId: SessionId, signal?: AbortSignal) => Promise<void>
}

export interface AgentSnapshot {
  readonly sessionId: string
  readonly title?: string
  readonly adapterId: string | null
  readonly status: 'running' | 'idle' | 'cold'
  readonly checkoutId: string
  readonly cwd: string
  readonly model?: string
  readonly createdBy?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly archived: boolean
}

export interface SessionConfigSnapshot {
  /** 当前模型 id；原生 DSH 会话尚未记录模型选择时为 null。 */
  readonly model: string | null
  readonly reasoningEffort?: string
  /** Hub adapter 权限模式，或原生 DSH 会话的权限预设名；未设置时省略。 */
  readonly mode?: string
  /** adapter 专有配置；原生 DSH 会话固定为空对象。 */
  readonly providerOptions: HarnessConfigState['providerOptions']
}

export interface SessionSnapshot {
  readonly sessionId: string
  readonly title?: string
  /** Hub adapter id；绑定 Checkout 的原生 DSH 会话为 null。 */
  readonly adapterId: string | null
  readonly checkoutId: string
  readonly cwd: string
  readonly status: 'running' | 'idle' | 'cold'
  readonly archived: boolean
  readonly createdBy?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly config: SessionConfigSnapshot
}

export interface AgentListFilter {
  readonly statuses?: readonly AgentSnapshot['status'][]
  readonly adapterId?: string
  readonly checkoutId?: string
  readonly includeArchived?: boolean
}

export class SessionOperations {
  constructor(private readonly deps: SessionOperationsDeps) {}

  private get ctx(): Context {
    return this.deps.ctx
  }

  listAgents(): HubAgentSummary[] {
    return this.publisherLiveAgents().flatMap(({ hub, createdBy }) =>
      hub.isPendingCheckout() ? [] : [hubAgentSummaryOf(hub, this.deps.relations, createdBy)])
  }

  private publisherLiveAgents(): { hub: HubAgent; createdBy: string | undefined }[] {
    const entries: { hub: HubAgent; createdBy: string | undefined }[] = []
    for (const sessionId of this.deps.publisher.liveSessionIds()) {
      const hub = this.deps.publisher.hubAgent(sessionId)
      if (hub === undefined) continue
      entries.push({
        hub,
        createdBy: this.deps.relations.birthOf(String(hub.id))?.creatorSessionId,
      })
    }
    return entries
  }

  async listAgentSnapshots(options: AgentListFilter = {}): Promise<readonly AgentSnapshot[]> {
    const statusFilter = options.statuses === undefined || options.statuses.length === 0
      ? undefined
      : new Set(options.statuses)
    for (const status of statusFilter ?? []) {
      if (!isAgentStatus(status)) throw new TypeError('invalid agent status ' + JSON.stringify(status))
    }
    const includeArchived = options.includeArchived === true
    const archivedIds = new Set((this.ctx.get('workspaceRegistry')?.archivedSessionIds ?? []).map(String))
    const snapshots: AgentSnapshot[] = []
    for (const { sessionId, record } of this.deps.relations.listSessionRecords()) {
      const checkout = this.deps.relations.checkout(record.checkout_id)
      if (checkout === undefined) throw new Error('session checkout is missing: ' + sessionId)
      const archived = checkout.archived || archivedIds.has(sessionId)
      if (!includeArchived && archived) continue
      if (options.checkoutId !== undefined && checkout.id !== options.checkoutId) continue
      if (options.adapterId !== undefined && record.adapter_id !== options.adapterId) continue
      const id = brandString<SessionId>(sessionId)
      let snapshot: AgentSnapshot | undefined
      if (record.adapter_id === null) {
        const agent = this.ctx.agents.get(id)
        if (agent !== undefined) {
          const cwd = sessionDirectoryFrom(
            this.ctx.get('workingDirectory'),
            agent.session.header,
            agent.session.snapshotEvents(),
            agent.session,
          ) ?? checkout.path
          snapshot = this.liveAgentSnapshot(agent, null, cwd, checkout, archived)
        }
      } else {
        const hub = this.deps.publisher.hubAgent(id)
        if (hub !== undefined) {
          snapshot = this.liveAgentSnapshot(hub, record.adapter_id, hub.currentWorkingDirectory(), checkout, archived)
        }
      }
      if (snapshot === undefined) {
        if (statusFilter !== undefined && !statusFilter.has('cold')) continue
        snapshot = await this.storedAgentSnapshot(sessionId, record.adapter_id, checkout, archived)
        if (snapshot === undefined) continue
      }
      if (statusFilter !== undefined && !statusFilter.has(snapshot.status)) continue
      snapshots.push(snapshot)
    }
    return snapshots
  }

  private liveAgentSnapshot(
    agent: Agent,
    adapterId: string | null,
    cwd: string,
    checkout: CheckoutRecord,
    archived: boolean,
  ): AgentSnapshot {
    const sessionId = String(agent.id)
    const events = agent.session.snapshotEvents()
    const header = agent.session.header
    const title = titleOfEvents(events)
    const model = agent.model.current()?.model
    const createdBy = this.deps.relations.birthOf(sessionId)?.creatorSessionId
    return {
      sessionId,
      ...title === undefined ? {} : { title },
      adapterId,
      status: agent.status,
      checkoutId: checkout.id,
      cwd,
      ...model === undefined ? {} : { model },
      ...createdBy === undefined ? {} : { createdBy },
      createdAt: header.createdAt,
      updatedAt: lastEventTime(events) ?? header.createdAt,
      archived,
    }
  }

  private async storedAgentSnapshot(
    sessionId: string,
    adapterId: string | null,
    checkout: CheckoutRecord,
    archived: boolean,
  ): Promise<AgentSnapshot | undefined> {
    const id = brandString<SessionId>(sessionId)
    let stored: Awaited<ReturnType<typeof readStoredSession>>
    try {
      stored = await readStoredSession(this.ctx, id)
    } catch (error: unknown) {
      this.ctx.logger.warn('agentHub: failed to read stored session ' + sessionId + ': '
        + (error instanceof Error ? error.message : String(error)))
      return undefined
    }
    const selection = adapterId === null
      ? nativeSelectionFromEvents(stored.events)
      : recordedSelection(stored.events)
    const header = stored.data.header
    const title = titleOfEvents(stored.events)
    const cwd = sessionDirectoryFrom(this.ctx.get('workingDirectory'), header, stored.events) ?? checkout.path
    const createdBy = this.deps.relations.birthOf(sessionId)?.creatorSessionId
    return {
      sessionId,
      ...title === undefined ? {} : { title },
      adapterId,
      status: 'cold',
      checkoutId: checkout.id,
      cwd,
      ...selection === undefined ? {} : { model: selection.model },
      ...createdBy === undefined ? {} : { createdBy },
      createdAt: header.createdAt,
      updatedAt: lastEventTime(stored.events) ?? header.createdAt,
      archived,
    }
  }

  private isSessionArchived(sessionId: string, checkout: CheckoutRecord): boolean {
    if (checkout.archived) return true
    return (this.ctx.get('workspaceRegistry')?.archivedSessionIds ?? []).some(id => String(id) === sessionId)
  }

  private ensureHubSessionId(sessionId: string): void {
    if (!sessionId.startsWith(HUB_SESSION_PREFIX)) throw new Error('not an Agent Hub session: ' + sessionId)
  }

  async getSessionDetails(sessionId: string): Promise<SessionSnapshot> {
    const { record, checkout } = requireManagedSession(this.deps.relations, sessionId)
    const id = brandString<SessionId>(sessionId)
    if (record.adapter_id === null) {
      return await this.nativeSessionDetails(sessionId, id, checkout)
    }
    const live = this.deps.publisher.hubAgent(id)
    let events: readonly SessionEvent[]
    let header: SessionHeader
    let adapterId: string
    let status: SessionSnapshot['status']
    if (live !== undefined) {
      events = live.session.snapshotEvents()
      header = live.session.header
      adapterId = live.adapterId
      status = live.status
    } else {
      const stored = await readStoredSession(this.ctx, id)
      events = stored.events
      header = stored.data.header
      adapterId = record.adapter_id
      status = 'cold'
    }
    const selection = recordedSelection(events) ?? (live === undefined ? undefined : live.model.current())
    if (selection === undefined) throw new Error('session has no recorded model selection')
    const title = titleOfEvents(events)
    const createdBy = this.deps.relations.birthOf(sessionId)?.creatorSessionId
    const cwd = live === undefined
      ? sessionDirectoryFrom(this.ctx.get('workingDirectory'), header, events) ?? checkout.path
      : live.currentWorkingDirectory()
    return {
      sessionId,
      ...title === undefined ? {} : { title },
      adapterId,
      checkoutId: checkout.id,
      cwd,
      status,
      archived: this.isSessionArchived(sessionId, checkout),
      ...createdBy === undefined ? {} : { createdBy },
      createdAt: header.createdAt,
      updatedAt: lastEventTime(events) ?? header.createdAt,
      config: this.configSnapshotOf(configView(this.deps.relations.adapterConfigOf(sessionId), selection)),
    }
  }

  private configSnapshotOf(config: HarnessConfigState): SessionConfigSnapshot {
    return {
      model: config.model,
      ...config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort },
      ...config.mode === undefined ? {} : { mode: config.mode },
      providerOptions: config.providerOptions,
    }
  }

  private async nativeSessionDetails(
    sessionId: string,
    id: SessionId,
    checkout: CheckoutRecord,
  ): Promise<SessionSnapshot> {
    const liveAgent = this.ctx.agents.get(id)
    const liveSession = this.ctx.sessions.get(id)
    let events: readonly SessionEvent[]
    let header: SessionHeader
    let status: SessionSnapshot['status']
    const session = liveSession ?? liveAgent?.session
    if (session !== undefined) {
      events = session.snapshotEvents()
      header = session.header
      status = liveAgent === undefined ? 'cold' : liveAgent.status
    } else {
      const stored = await readStoredSession(this.ctx, id)
      events = stored.events
      header = stored.data.header
      status = 'cold'
    }
    const liveSessionForRead = liveSession ?? liveAgent?.session
    const selection = liveAgent?.model.current() ?? nativeSelectionFromEvents(events)
    const mode = nativePermissionMode(this.ctx, liveSessionForRead, events)
    const title = titleOfEvents(events)
    const createdBy = this.deps.relations.birthOf(sessionId)?.creatorSessionId
    const cwd = sessionDirectoryFrom(this.ctx.get('workingDirectory'), header, events, liveSessionForRead) ?? checkout.path
    return {
      sessionId,
      ...title === undefined ? {} : { title },
      adapterId: null,
      checkoutId: checkout.id,
      cwd,
      status,
      archived: this.isSessionArchived(sessionId, checkout),
      ...createdBy === undefined ? {} : { createdBy },
      createdAt: header.createdAt,
      updatedAt: lastEventTime(events) ?? header.createdAt,
      config: {
        model: selection?.model ?? null,
        ...selection?.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
        ...mode === undefined ? {} : { mode },
        providerOptions: {},
      },
    }
  }

  async getSessionActivity(
    sessionId: string,
    options: QueryHubActivityOptions = {},
  ): Promise<{ readonly sessionId: string; readonly entries: readonly ActivityEntry[] }> {
    requireManagedSession(this.deps.relations, sessionId)
    const limit = normalizeLimit(options.limit, DEFAULT_ACTIVITY_LIMIT, MAX_ACTIVITY_LIMIT)
    let beforeSeq: number | undefined
    if (options.beforeSeq !== undefined) {
      if (!Number.isSafeInteger(options.beforeSeq) || options.beforeSeq < 0) {
        throw new TypeError('beforeSeq must be a non-negative integer')
      }
      beforeSeq = options.beforeSeq
    }
    const id = brandString<SessionId>(sessionId)
    const { events } = await readStoredSession(this.ctx, id)
    const entries = selectActivity(projectActivity(events), {
      limit,
      ...beforeSeq === undefined ? {} : { beforeSeq },
    })
    return { sessionId, entries }
  }

  private async setSessionTitle(sessionId: string, title: string): Promise<void> {
    const id = brandString<SessionId>(sessionId)
    const live = this.deps.publisher.hubAgent(id)
    if (live !== undefined) {
      live.session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
      await this.ctx.sessions.flush(live.session)
      return
    }
    const data = await this.ctx.sessionData.open(id, { mode: 'write' })
    try {
      data.append([{
        seq: SessionSeq(Number(data.seq)),
        time: Date.now(),
        type: 'session/title',
        data: { title, messageSeqs: [], source: { kind: 'user' } },
      }])
      await data.flush()
    } finally {
      await data.close()
    }
  }

  /**
   * 校验并应用同一次配置修改；模型与配置校验都在写事件前完成，避免部分应用。
   * Web 配置/模型入口与工具配置入口共用这一底层实现。
   */
  private async applyRuntimeChanges(hub: HubAgent, request: HubRuntimeChangeRequest): Promise<HarnessSessionInfo> {
    const entry = this.deps.adapters.entry(hub.adapterId)
    if (entry === undefined) throw new Error('unknown harness adapter ' + JSON.stringify(hub.adapterId))
    return await hub.applyRuntimeChanges(request)
  }

  /** 工具入口：支持自动唤醒冷会话并可选修改标题。 */
  async configureSession(options: ConfigureHubAgentOptions): Promise<SessionSnapshot> {
    const { sessionId } = options
    const { record, checkout } = requireManagedSession(this.deps.relations, sessionId)
    const id = brandString<SessionId>(sessionId)
    const title = normalizeTitleOption(options.title)
    if (record.adapter_id === null) {
      return await this.configureNativeSession(options, title, checkout)
    }
    const hasModelChange = options.model !== undefined || options.reasoningEffort !== undefined
    const hasConfigureChange = options.mode !== undefined || options.providerOptions !== undefined
    if (!hasModelChange && !hasConfigureChange) {
      if (title === undefined) return await this.getSessionDetails(sessionId)
      await this.setSessionTitle(sessionId, title)
      this.ctx.emit('agent-hub/agents-changed', sessionId)
      return await this.getSessionDetails(sessionId)
    }
    if (this.isSessionArchived(sessionId, checkout)) {
      throw new Error('session "' + sessionId + '" is archived; unarchive it before modifying its configuration')
    }
    let hub = this.deps.publisher.hubAgent(id)
    if (hub === undefined) {
      await this.deps.resume(id)
      hub = this.deps.publisher.hubAgent(id)
      if (hub === undefined) throw new Error('failed to resume Agent Hub Session ' + sessionId)
    }
    const modelChange = hasModelChange
      ? {
          ...options.model === undefined ? {} : { model: options.model },
          ...options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort },
        }
      : undefined
    const configChanges = hasConfigureChange
      ? {
          ...options.mode === undefined ? {} : { mode: options.mode },
          ...options.providerOptions === undefined ? {} : { providerOptions: options.providerOptions },
        }
      : undefined
    await this.applyRuntimeChanges(hub, {
      ...modelChange === undefined ? {} : { modelChange },
      ...configChanges === undefined ? {} : { configChanges },
    })
    if (title !== undefined) await this.setSessionTitle(sessionId, title)
    this.ctx.emit('agent-hub/agents-changed', sessionId)
    return await this.getSessionDetails(sessionId)
  }

  private async configureNativeSession(
    options: ConfigureHubAgentOptions,
    title: string | undefined,
    checkout: CheckoutRecord,
  ): Promise<SessionSnapshot> {
    const { sessionId } = options
    if (options.providerOptions !== undefined) {
      throw new TypeError('providerOptions is only supported for harness adapter sessions')
    }
    const hasModelChange = options.model !== undefined || options.reasoningEffort !== undefined
    const hasModeChange = options.mode !== undefined
    if (!hasModelChange && !hasModeChange && title === undefined) {
      return await this.getSessionDetails(sessionId)
    }
    if (this.isSessionArchived(sessionId, checkout)) {
      throw new Error('session "' + sessionId + '" is archived; unarchive it before modifying its configuration')
    }
    const presets = options.mode === undefined ? undefined : permissionPresetServiceOf(this.ctx)
    if (options.mode !== undefined) {
      if (presets === undefined) {
        throw new Error('permission preset service is unavailable; cannot change native session mode')
      }
      presets.resolve(options.mode)
    }
    const { agent } = await resolveNativeAgent(this.ctx, brandString<SessionId>(sessionId))
    let selection: ModelSelection | undefined
    if (hasModelChange) selection = await this.resolveNativeModelSelection(options, agent)
    if (selection !== undefined) agent.model.select(selection)
    if (options.mode !== undefined && presets !== undefined) presets.set(agent.session, options.mode)
    if (title !== undefined) applyNativeSessionTitle(this.ctx, agent.session, title)
    await this.ctx.sessions.flush(agent.session)
    this.ctx.emit('agent-hub/agents-changed', sessionId)
    return await this.getSessionDetails(sessionId)
  }

  private async resolveNativeModelSelection(
    options: ConfigureHubAgentOptions,
    agent: Agent,
  ): Promise<ModelSelection | undefined> {
    if (options.model === undefined && options.reasoningEffort === undefined) return undefined
    const current = agent.model.current()
    let provider: string
    let model: string
    if (options.model === undefined) {
      if (current === undefined) throw new Error('session has no recorded model selection')
      provider = current.provider
      model = current.model
    } else if (options.model.includes('/')) {
      if (current !== undefined && await this.ctx.llm.isModelInCatalog(current.provider, options.model)) {
        provider = current.provider
        model = options.model
      } else {
        const separator = options.model.indexOf('/')
        provider = options.model.slice(0, separator)
        model = options.model.slice(separator + 1)
        if (provider.length === 0 || model.length === 0) {
          throw new TypeError('model route must have non-empty provider and model')
        }
      }
    } else {
      if (current === undefined) throw new Error('session has no recorded model selection')
      provider = current.provider
      model = options.model
    }
    const reasoningEffort = options.reasoningEffort !== undefined
      ? brandString<ReasoningEffortId>(options.reasoningEffort)
      : options.model === undefined ? current?.reasoningEffort : undefined
    const selection: ModelSelection = {
      provider,
      model,
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
    }
    if (!await this.ctx.llm.isModelInCatalog(selection.provider, selection.model)) {
      throw new Error('model ' + JSON.stringify(selection.model)
        + ' is unavailable for provider ' + JSON.stringify(selection.provider))
    }
    await this.ctx.llm.resolveCallConfig(selection)
    return selection
  }

  private async sessionTitleById(sessionId: string): Promise<string | undefined> {
    const id = brandString<SessionId>(sessionId)
    const live = this.ctx.sessions.get(id)
    if (live !== undefined) return titleOfEvents(live.snapshotEvents())
    try {
      const data = await this.ctx.sessionData.open(id, { mode: 'read' })
      return titleOfEvents(await data.readEvents())
    } catch {
      return undefined
    }
  }

  async sendAgentMessage(options: SendHubMessageOptions): Promise<HubSendMessageResult> {
    const text = requireMessage(options.text)
    if (options.senderSessionId.length === 0) throw new TypeError('senderSessionId must not be empty')
    if (options.senderSessionId === options.sessionId) {
      throw new Error('hub_send_message cannot send a message to the calling session')
    }
    const { record, checkout } = requireManagedSession(this.deps.relations, options.sessionId)
    const id = brandString<SessionId>(options.sessionId)
    if (this.isSessionArchived(options.sessionId, checkout)) {
      throw new Error('session "' + options.sessionId + '" is archived; unarchive it before sending a message')
    }
    const behavior = options.activeTurnBehavior ?? 'queue'
    if (behavior !== 'queue' && behavior !== 'steer' && behavior !== 'interrupt') {
      throw new TypeError('invalid activeTurnBehavior')
    }
    options.signal?.throwIfAborted()
    if (record.adapter_id === null) {
      return await this.sendNativeAgentMessage(options, id, text, behavior)
    }
    let hub = this.deps.publisher.hubAgent(id)
    let resumed = false
    if (hub === undefined) {
      await this.deps.resume(id, options.signal)
      hub = this.deps.publisher.hubAgent(id)
      if (hub === undefined) throw new Error('failed to resume Agent Hub Session ' + options.sessionId)
      resumed = true
    }
    const message = await this.attributedMessage(options.senderSessionId, text)
    let disposition: HubSendMessageResult['disposition']
    const wasRunning = hub.status === 'running'
    if (behavior === 'steer' && wasRunning && hub.canSteer()) {
      hub.steer(message)
      disposition = 'steered'
    } else if (behavior === 'interrupt' && wasRunning) {
      hub.cancel({ kind: 'user' }, { keepInbox: true })
      hub.followup(message)
      disposition = 'interrupted'
    } else {
      hub.followup(message)
      disposition = wasRunning ? 'queued' : 'started'
    }
    return {
      messageId: String(message.id),
      disposition,
      status: hub.status === 'running' ? 'running' : 'idle',
      resumed,
    }
  }

  private async attributedMessage(senderSessionId: string, text: string): Promise<UserMessage> {
    const senderTitle = await this.sessionTitleById(senderSessionId)
    const senderId = brandString<SessionId>(senderSessionId)
    const attribution = 'Session ' + senderSessionId
      + (senderTitle === undefined ? '' : ' (' + senderTitle + ')') + ' sent a message: '
    return createUserMessage({
      content: [{ type: 'text', text: attribution }, { type: 'text', text }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: senderId },
    })
  }

  private async sendNativeAgentMessage(
    options: SendHubMessageOptions,
    id: SessionId,
    text: string,
    behavior: HubActiveTurnBehavior,
  ): Promise<HubSendMessageResult> {
    const { agent, resumed } = await resolveNativeAgent(this.ctx, id, options.signal)
    const message = await this.attributedMessage(options.senderSessionId, text)
    const wasRunning = agent.status === 'running'
    let disposition: HubSendMessageResult['disposition']
    if (behavior === 'steer' && wasRunning) {
      agent.steer(message)
      disposition = 'steered'
    } else if (behavior === 'interrupt' && wasRunning) {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      agent.followup(message)
      disposition = 'interrupted'
    } else {
      agent.followup(message)
      disposition = wasRunning ? 'queued' : 'started'
    }
    return {
      messageId: String(message.id),
      disposition,
      status: agent.status === 'running' ? 'running' : 'idle',
      resumed,
    }
  }

  cancelAgent(sessionId: string): void {
    const { record } = requireManagedSession(this.deps.relations, sessionId)
    const id = brandString<SessionId>(sessionId)
    if (record.adapter_id === null) {
      const agent = this.ctx.agents.get(id)
      if (agent === undefined) throw new Error('agent is not running: ' + sessionId)
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      return
    }
    const agent = this.deps.publisher.hubAgent(id)
    if (agent === undefined) throw new Error('agent is not running: ' + sessionId)
    agent.cancel({ kind: 'user' })
  }

  async describeCatalog(options: DescribeHubCatalogOptions): Promise<HarnessCatalogInfo> {
    const entry = this.deps.adapters.require(options.adapterId)
    if (!entry.info.capabilities.describeCatalog) {
      throw new Error('harness adapter does not support describeCatalog()')
    }
    await this.deps.adapters.assertAvailable(entry)
    const cwd = await this.resolveCatalogDirectory(options, options.callerSessionId)
    options.signal?.throwIfAborted()
    const request = validateCatalogRequest({
      cwd,
      ...options.model === undefined ? {} : { model: options.model },
      ...options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort },
      config: validateLaunchConfig(options.config),
    })
    const info = await entry.adapter.describeCatalog!(request, options.signal ?? new AbortController().signal)
    options.signal?.throwIfAborted()
    return validateCatalogInfo(info, entry.info.capabilities)
  }

  /** catalog 查询不创建 Checkout 或目录，只解析已有 Checkout 或现有 cwd。 */
  private async resolveCatalogDirectory(
    options: { readonly checkoutId?: string | undefined; readonly cwd?: string | undefined },
    callerSessionId: string | undefined,
  ): Promise<string> {
    if (options.checkoutId !== undefined && options.cwd !== undefined) {
      throw new TypeError('checkoutId and cwd cannot be used together')
    }
    if (options.checkoutId !== undefined) return (await this.deps.checkouts.requireUsableCheckout(options.checkoutId)).path
    if (options.cwd !== undefined) return await canonicalExistingDirectory(options.cwd)
    if (callerSessionId === undefined) {
      throw new TypeError('checkoutId or cwd is required when no Session is calling')
    }
    const bound = this.deps.relations.checkoutOfSession(callerSessionId)
    if (bound === undefined) throw new TypeError('calling Session has no checkout; pass checkoutId or cwd')
    return (await this.deps.checkouts.requireUsableCheckout(bound.id)).path
  }

  private async configureLiveAgent(
    sessionId: string,
    changes: HarnessConfigChanges,
  ): Promise<{ readonly agent: HubAgent; readonly info: HarnessSessionInfo }> {
    const agent = this.deps.publisher.hubAgent(brandString<SessionId>(sessionId))
    if (agent === undefined) throw new Error('agent is not running: ' + sessionId)
    const info = await this.applyRuntimeChanges(agent, { configChanges: changes })
    this.ctx.emit('agent-hub/agents-changed', sessionId)
    return { agent, info }
  }

  /** Web 配置入口：只操作在线会话，返回当前配置。 */
  async configureAgent(sessionId: string, changes: HarnessConfigChanges): Promise<HarnessConfigState> {
    const { info } = await this.configureLiveAgent(sessionId, changes)
    return info.config
  }

  /** HTTP configure action 在同一份最新 info 上构造响应，不再次 refreshSessionInfo。 */
  async configureAgentState(sessionId: string, changes: HarnessConfigChanges): Promise<HubSessionState> {
    const { agent, info } = await this.configureLiveAgent(sessionId, changes)
    return this.liveSessionState(agent, info, sessionId)
  }

  /** 从 live Agent 与已知最新 HarnessSessionInfo 构造前端会话状态。 */
  private liveSessionState(live: HubAgent, info: HarnessSessionInfo, sessionId: string): HubSessionState {
    const current = live.model.current()
    if (current === undefined) throw new Error('session has no recorded model selection')
    const boundCheckout = this.deps.relations.checkoutOfSession(sessionId)
    return {
      sessionId,
      adapterId: live.adapterId,
      ...boundCheckout === undefined ? {} : { checkoutId: boundCheckout.id },
      status: live.status,
      selection: {
        model: current.model,
        ...current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort },
      },
      config: info.config,
      catalog: info.catalog,
      capabilities: live.harnessCapabilities,
      revertableMessageIds: this.revertableMessageIdsOf(sessionId),
    }
  }

  private revertableMessageIdsOf(sessionId: string): string[] {
    return this.deps.relations.listRevertPoints(sessionId).map(point => point.messageId)
  }

  async getSessionState(sessionId: string): Promise<HubSessionState> {
    const id = brandString<SessionId>(sessionId)
    this.ensureHubSessionId(sessionId)
    const live = this.deps.publisher.hubAgent(id)
    if (live !== undefined) {
      await live.flushRevertPoints()
      const info = await live.refreshSessionInfo()
      return this.liveSessionState(live, info, sessionId)
    }
    const { events } = await readStoredSession(this.ctx, id)
    const record = this.deps.relations.sessionRecord(sessionId)
    if (record === undefined || record.adapter_id === null) {
      throw new Error('session has no Agent Hub record: ' + sessionId)
    }
    const boundCheckout = requireSessionCheckout(this.deps.relations, sessionId)
    const entry = this.deps.adapters.require(record.adapter_id)
    const selection = recordedSelection(events)
    if (selection === undefined) throw new Error('session has no recorded model selection')
    return {
      sessionId,
      adapterId: record.adapter_id,
      checkoutId: boundCheckout.id,
      status: 'cold',
      selection: {
        model: selection.model,
        ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
      },
      config: configView(this.deps.relations.adapterConfigOf(sessionId), selection),
      capabilities: entry.info.capabilities,
      revertableMessageIds: this.revertableMessageIdsOf(sessionId),
    }
  }

  /** Web 模型选择入口：只操作在线会话。 */
  async selectModel(sessionId: string, selection: { model: string; reasoningEffort?: string }): Promise<HubSessionState> {
    const agent = this.deps.publisher.hubAgent(brandString<SessionId>(sessionId))
    if (agent === undefined) throw new Error('agent is not running: ' + sessionId)
    const info = await this.applyRuntimeChanges(agent, {
      modelChange: {
        model: selection.model,
        ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
      },
    })
    this.ctx.emit('agent-hub/agents-changed', sessionId)
    return this.liveSessionState(agent, info, sessionId)
  }
}
