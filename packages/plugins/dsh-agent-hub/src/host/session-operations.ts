/** Hub 会话的工具面查询与操作：列表、详情、活动、配置、消息和模型选择。 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import type { AdapterRegistry } from './adapter-registry.ts'
import type { HubAgent } from './agent.ts'
import type { CheckoutSessions } from './checkout-sessions.ts'
import {
  HUB_SESSION_PREFIX,
  type HarnessCatalogInfo,
  type HarnessConfigChanges,
  type HarnessConfigState,
} from '../shared/contract.ts'
import type { LiveAgentPublisher } from './live-agent-publisher.ts'
import {
  validateCatalogInfo,
  validateCatalogRequest,
  validateConfigChanges,
  validateLaunchConfig,
  selectModel as selectValidatedModel,
} from './models.ts'
import type { HubRelations } from './relations.ts'
import {
  checkpointsOf,
  configOf,
  sessionRecordOf,
  timelineOf,
} from './records.ts'
import { isRecord } from '../shared/schema/common.ts'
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
  requireCapability,
  requireMessage,
  requireSessionCheckout,
  type ConfigureHubAgentOptions,
  type DescribeHubCatalogOptions,
  type ListHubAgentsOptions,
  type ListHubAgentsResult,
  type QueryHubActivityOptions,
  type SendHubMessageOptions,
} from './session-lifecycle-support.ts'
import {
  DEFAULT_ACTIVITY_LIMIT,
  DEFAULT_QUERY_LIMIT,
  MAX_ACTIVITY_LIMIT,
  MAX_QUERY_LIMIT,
  decodeCursorJson,
  encodeCursor,
  lastEventTime,
  normalizeLimit,
  projectActivity,
  selectActivity,
  titleOfEvents,
  type ActivityEntry,
  type HubAgentToolView,
  type HubSendMessageResult,
  type HubSessionToolView,
} from './tool-views.ts'

export interface SessionOperationsDeps {
  readonly ctx: Context
  readonly adapters: AdapterRegistry
  readonly relations: HubRelations
  readonly publisher: LiveAgentPublisher
  readonly checkoutSessions: CheckoutSessions
  readonly emitAgentsChanged: (sessionId: string) => void
  readonly resume: (sessionId: SessionId, signal?: AbortSignal) => Promise<void>
}

type HubAgentStatus = HubAgentToolView['status']

interface AgentSortKey {
  readonly archived: boolean
  readonly statusRank: number
  readonly updatedAt: number
  readonly sessionId: string
}

function isHubAgentStatus(value: unknown): value is HubAgentStatus {
  return value === 'running' || value === 'idle' || value === 'cold'
}

function agentStatusRank(status: HubAgentStatus): number {
  if (status === 'running') return 0
  if (status === 'idle') return 1
  if (status === 'cold') return 2
  throw new TypeError('unknown agent status ' + JSON.stringify(status))
}

function agentSortKey(view: HubAgentToolView): AgentSortKey {
  return {
    archived: view.archived,
    statusRank: agentStatusRank(view.status),
    updatedAt: view.updatedAt,
    sessionId: view.sessionId,
  }
}

function compareAgentSortKeys(left: AgentSortKey, right: AgentSortKey): number {
  if (left.archived !== right.archived) return left.archived ? 1 : -1
  if (left.statusRank !== right.statusRank) return left.statusRank - right.statusRank
  if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt
  return left.sessionId.localeCompare(right.sessionId)
}

function encodeAgentCursor(view: HubAgentToolView): string {
  return encodeCursor({
    v: 1,
    archived: view.archived,
    status: view.status,
    updatedAt: view.updatedAt,
    sessionId: view.sessionId,
  })
}

function decodeAgentCursor(value: string): AgentSortKey {
  const parsed = decodeCursorJson(value)
  if (!isRecord(parsed)
    || parsed['v'] !== 1
    || typeof parsed['archived'] !== 'boolean'
    || !isHubAgentStatus(parsed['status'])
    || typeof parsed['updatedAt'] !== 'number'
    || typeof parsed['sessionId'] !== 'string') {
    throw new TypeError('invalid cursor')
  }
  return {
    archived: parsed['archived'],
    statusRank: agentStatusRank(parsed['status']),
    updatedAt: parsed['updatedAt'],
    sessionId: parsed['sessionId'],
  }
}

export class SessionOperations {
  constructor(private readonly deps: SessionOperationsDeps) {}

  private get ctx(): Context {
    return this.deps.ctx
  }

  listAgents(): HubAgentSummary[] {
    return this.publisherLiveAgents().map(({ hub, createdBy }) =>
      hubAgentSummaryOf(hub, this.deps.relations, createdBy))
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

  async listAgentViews(options: ListHubAgentsOptions = {}): Promise<ListHubAgentsResult> {
    const statusFilter = options.statuses === undefined || options.statuses.length === 0
      ? undefined
      : new Set(options.statuses)
    for (const status of statusFilter ?? []) {
      if (!isHubAgentStatus(status)) throw new TypeError('invalid agent status ' + JSON.stringify(status))
    }
    const includeArchived = options.includeArchived === true
    const limit = normalizeLimit(options.limit, DEFAULT_QUERY_LIMIT, MAX_QUERY_LIMIT)
    const archivedIds = new Set((this.ctx.get('workspaceRegistry')?.archivedSessionIds ?? []).map(String))
    const views: HubAgentToolView[] = []
    const liveIds = new Set<string>()
    for (const sessionId of this.deps.publisher.liveSessionIds()) {
      const id = String(sessionId)
      const hub = this.deps.publisher.hubAgent(sessionId)
      if (hub === undefined) continue
      liveIds.add(id)
      const checkout = this.deps.relations.checkoutOfSession(id)
      if (checkout === undefined) continue
      const archived = checkout.archived || archivedIds.has(id)
      if (!includeArchived && archived) continue
      const view = this.liveAgentToolView(hub, checkout, archived)
      if (statusFilter !== undefined && !statusFilter.has(view.status)) continue
      if (options.adapterId !== undefined && view.adapterId !== options.adapterId) continue
      if (options.checkoutId !== undefined && view.checkoutId !== options.checkoutId) continue
      views.push(view)
    }
    if (statusFilter === undefined || statusFilter.has('cold')) {
      const snapshots = await this.ctx.sessionPersistence.list()
      for (const snapshot of snapshots) {
        const id = String(snapshot.header.id)
        if (liveIds.has(id) || !id.startsWith(HUB_SESSION_PREFIX)) continue
        const checkout = this.deps.relations.checkoutOfSession(id)
        if (checkout === undefined) continue
        const archived = checkout.archived || archivedIds.has(id)
        if (!includeArchived && archived) continue
        if (options.checkoutId !== undefined && checkout.id !== options.checkoutId) continue
        const view = await this.storedAgentToolView(id, checkout, archived)
        if (view === undefined) continue
        if (statusFilter !== undefined && !statusFilter.has(view.status)) continue
        if (options.adapterId !== undefined && view.adapterId !== options.adapterId) continue
        views.push(view)
      }
    }
    let filtered = views.toSorted((left, right) => compareAgentSortKeys(agentSortKey(left), agentSortKey(right)))
    if (options.cursor !== undefined) {
      const cursorKey = decodeAgentCursor(options.cursor)
      filtered = filtered.filter(view => compareAgentSortKeys(agentSortKey(view), cursorKey) > 0)
    }
    const page = filtered.slice(0, limit)
    const last = page.at(-1)
    const nextCursor = filtered.length > limit && last !== undefined ? encodeAgentCursor(last) : undefined
    return { agents: page, ...nextCursor === undefined ? {} : { nextCursor } }
  }

  private liveAgentToolView(hub: HubAgent, checkout: CheckoutRecord, archived: boolean): HubAgentToolView {
    const sessionId = String(hub.id)
    const events = hub.session.snapshotEvents()
    const header = hub.session.header
    const title = titleOfEvents(events)
    const model = hub.model.current()?.model
    const createdBy = this.deps.relations.birthOf(sessionId)?.creatorSessionId
    return {
      sessionId,
      ...title === undefined ? {} : { title },
      adapterId: hub.adapterId,
      status: hub.status,
      checkoutId: checkout.id,
      cwd: hub.currentWorkingDirectory(),
      ...model === undefined ? {} : { model },
      ...createdBy === undefined ? {} : { createdBy },
      createdAt: header.createdAt,
      updatedAt: lastEventTime(events) ?? header.createdAt,
      archived,
    }
  }

  private async storedAgentToolView(
    sessionId: string,
    checkout: CheckoutRecord,
    archived: boolean,
  ): Promise<HubAgentToolView | undefined> {
    const id = brandString<SessionId>(sessionId)
    let stored: Awaited<ReturnType<typeof readStoredSession>>
    try {
      stored = await readStoredSession(this.ctx, id)
    } catch (error: unknown) {
      this.ctx.logger.warn('agentHub: failed to read stored session ' + sessionId + ': '
        + (error instanceof Error ? error.message : String(error)))
      return undefined
    }
    const record = sessionRecordOf(stored.events)
    if (record === undefined || record.sessionId !== sessionId) return undefined
    const selection = recordedSelection(stored.events)
    const header = stored.data.header
    const title = titleOfEvents(stored.events)
    const cwd = sessionDirectoryFrom(this.ctx.get('workingDirectory'), header, stored.events) ?? checkout.path
    const createdBy = this.deps.relations.birthOf(sessionId)?.creatorSessionId
    return {
      sessionId,
      ...title === undefined ? {} : { title },
      adapterId: record.adapterId,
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

  async getSessionToolView(sessionId: string): Promise<HubSessionToolView> {
    this.ensureHubSessionId(sessionId)
    const id = brandString<SessionId>(sessionId)
    const live = this.deps.publisher.hubAgent(id)
    const checkout = requireSessionCheckout(this.deps.relations, sessionId)
    let events: readonly SessionEvent[]
    let header: SessionHeader
    let adapterId: string
    let status: HubSessionToolView['status']
    if (live !== undefined) {
      events = live.session.snapshotEvents()
      header = live.session.header
      adapterId = live.adapterId
      status = live.status
    } else {
      const stored = await readStoredSession(this.ctx, id)
      events = stored.events
      header = stored.data.header
      const record = sessionRecordOf(events)
      if (record === undefined) throw new Error('session has no Agent Hub record: ' + sessionId)
      if (record.sessionId !== sessionId) throw new Error('Agent Hub session record does not match its Session id')
      adapterId = record.adapterId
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
      config: configView(configOf(events), selection),
    }
  }

  async getSessionActivity(
    sessionId: string,
    options: QueryHubActivityOptions = {},
  ): Promise<{ readonly sessionId: string; readonly entries: readonly ActivityEntry[] }> {
    this.ensureHubSessionId(sessionId)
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
    const record = sessionRecordOf(events)
    if (record === undefined) throw new Error('session has no Agent Hub record: ' + sessionId)
    if (record.sessionId !== sessionId) throw new Error('Agent Hub session record does not match its Session id')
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

  async configureAgentTool(options: ConfigureHubAgentOptions): Promise<HubSessionToolView> {
    const { sessionId } = options
    this.ensureHubSessionId(sessionId)
    const id = brandString<SessionId>(sessionId)
    const title = normalizeTitleOption(options.title)
    const hasModelChange = options.model !== undefined || options.reasoningEffort !== undefined
    const hasConfigureChange = options.mode !== undefined || options.providerOptions !== undefined
    if (!hasModelChange && !hasConfigureChange) {
      if (title === undefined) return await this.getSessionToolView(sessionId)
      if (this.deps.publisher.hubAgent(id) === undefined) {
        const { events } = await readStoredSession(this.ctx, id)
        const record = sessionRecordOf(events)
        if (record === undefined) throw new Error('session has no Agent Hub record: ' + sessionId)
        if (record.sessionId !== sessionId) throw new Error('Agent Hub session record does not match its Session id')
      }
      await this.setSessionTitle(sessionId, title)
      this.deps.emitAgentsChanged(sessionId)
      return await this.getSessionToolView(sessionId)
    }
    const checkout = requireSessionCheckout(this.deps.relations, sessionId)
    if (this.isSessionArchived(sessionId, checkout)) {
      throw new Error('session "' + sessionId + '" is archived; unarchive it before modifying its configuration')
    }
    let hub = this.deps.publisher.hubAgent(id)
    if (hub === undefined) {
      await this.deps.resume(id)
      hub = this.deps.publisher.hubAgent(id)
      if (hub === undefined) throw new Error('failed to resume Agent Hub Session ' + sessionId)
    }
    const entry = this.deps.adapters.entry(hub.adapterId)
    if (entry === undefined) throw new Error('unknown harness adapter ' + JSON.stringify(hub.adapterId))
    const info = await hub.refreshSessionInfo()
    let selectionUpdate: { model: string; reasoningEffort?: string } | undefined
    if (hasModelChange) {
      requireCapability(entry.info, 'modelSwitch', 'model switching')
      const targetModel = options.model ?? info.config.model
      const targetEffort = options.reasoningEffort !== undefined
        ? options.reasoningEffort
        : options.model === undefined ? info.config.reasoningEffort : undefined
      const selected = selectValidatedModel(info.catalog, targetModel, targetEffort)
      selectionUpdate = {
        model: selected.model,
        ...selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort },
      }
    }
    let changes: HarnessConfigChanges | undefined
    if (hasConfigureChange) {
      requireCapability(entry.info, 'configure', 'configuration changes')
      changes = validateConfigChanges(info.catalog, {
        ...options.mode === undefined ? {} : { mode: options.mode },
        ...options.providerOptions === undefined ? {} : { providerOptions: options.providerOptions },
      })
    }
    if (selectionUpdate !== undefined) await hub.selectSessionModel(selectionUpdate)
    if (changes !== undefined) await hub.configureSession(changes)
    if (title !== undefined) await this.setSessionTitle(sessionId, title)
    this.deps.emitAgentsChanged(sessionId)
    return await this.getSessionToolView(sessionId)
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
    this.ensureHubSessionId(options.sessionId)
    const id = brandString<SessionId>(options.sessionId)
    const checkout = requireSessionCheckout(this.deps.relations, options.sessionId)
    if (this.isSessionArchived(options.sessionId, checkout)) {
      throw new Error('session "' + options.sessionId + '" is archived; unarchive it before sending a message')
    }
    const behavior = options.activeTurnBehavior ?? 'queue'
    if (behavior !== 'queue' && behavior !== 'steer' && behavior !== 'interrupt') {
      throw new TypeError('invalid activeTurnBehavior')
    }
    options.signal?.throwIfAborted()
    let hub = this.deps.publisher.hubAgent(id)
    let resumed = false
    if (hub === undefined) {
      await this.deps.resume(id, options.signal)
      hub = this.deps.publisher.hubAgent(id)
      if (hub === undefined) throw new Error('failed to resume Agent Hub Session ' + options.sessionId)
      resumed = true
    }
    const senderTitle = await this.sessionTitleById(options.senderSessionId)
    const senderId = brandString<SessionId>(options.senderSessionId)
    const attribution = 'Session ' + options.senderSessionId
      + (senderTitle === undefined ? '' : ' (' + senderTitle + ')') + ' sent a message: '
    const message = createUserMessage({
      content: [{ type: 'text', text: attribution }, { type: 'text', text }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: senderId },
    })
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
    if (options.checkoutId !== undefined) return (await this.deps.checkoutSessions.requireUsableCheckout(options.checkoutId)).path
    if (options.cwd !== undefined) return await canonicalExistingDirectory(options.cwd)
    if (callerSessionId === undefined) {
      throw new TypeError('checkoutId or cwd is required when no Session is calling')
    }
    const bound = this.deps.relations.checkoutOfSession(callerSessionId)
    if (bound === undefined) throw new TypeError('calling Session has no checkout; pass checkoutId or cwd')
    return (await this.deps.checkoutSessions.requireUsableCheckout(bound.id)).path
  }

  async configureAgent(sessionId: string, changes: HarnessConfigChanges): Promise<HarnessConfigState> {
    const agent = this.deps.publisher.hubAgent(brandString<SessionId>(sessionId))
    if (agent === undefined) throw new Error('agent is not running: ' + sessionId)
    const config = await agent.configureSession(changes)
    this.deps.emitAgentsChanged(sessionId)
    return config
  }

  async getSessionState(sessionId: string): Promise<HubSessionState> {
    const id = brandString<SessionId>(sessionId)
    this.ensureHubSessionId(sessionId)
    const { events } = await readStoredSession(this.ctx, id)
    const record = sessionRecordOf(events)
    if (record === undefined) throw new Error('session has no Agent Hub record: ' + sessionId)
    if (record.sessionId !== sessionId) throw new Error('Agent Hub session record does not match its Session id')
    const boundCheckout = requireSessionCheckout(this.deps.relations, sessionId)
    const entry = this.deps.adapters.require(record.adapterId)
    const live = this.deps.publisher.hubAgent(id)
    if (live !== undefined) {
      const info = await live.refreshSessionInfo()
      const current = live.model.current()
      if (current === undefined) throw new Error('session has no recorded model selection')
      return {
        sessionId,
        adapterId: record.adapterId,
        checkoutId: boundCheckout.id,
        status: live.status,
        selection: {
          model: current.model,
          ...current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort },
        },
        config: info.config,
        catalog: info.catalog,
        capabilities: entry.info.capabilities,
        checkpoints: live.checkpoints().map(checkpoint => checkpoint.eventSeq),
        timeline: timelineOf(events),
      }
    }
    const selection = recordedSelection(events)
    if (selection === undefined) throw new Error('session has no recorded model selection')
    return {
      sessionId,
      adapterId: record.adapterId,
      checkoutId: boundCheckout.id,
      status: 'cold',
      selection: {
        model: selection.model,
        ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
      },
      config: configView(configOf(events), selection),
      capabilities: entry.info.capabilities,
      checkpoints: checkpointsOf(events).map(checkpoint => checkpoint.eventSeq),
      timeline: timelineOf(events),
    }
  }

  async selectModel(sessionId: string, selection: { model: string; reasoningEffort?: string }): Promise<HubSessionState> {
    const agent = this.deps.publisher.hubAgent(brandString<SessionId>(sessionId))
    if (agent === undefined) throw new Error('agent is not running: ' + sessionId)
    await agent.selectSessionModel(selection)
    this.deps.emitAgentsChanged(sessionId)
    return await this.getSessionState(sessionId)
  }
}
