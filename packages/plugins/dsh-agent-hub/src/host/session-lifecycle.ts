/** Hub Session 生命周期：创建、恢复、fork、revert、导入与 live Agent 句柄发布。 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  AgentHandle,
  AgentOptions,
  AgentSetup,
  CreateAgentFromDataOptions,
  ResumeAgentOptions,
} from '@deepseek-ai/dsh-agent'
import {
  SESSION_FORMAT_VERSION,
  SessionSeq,
  type SessionEvent,
  type SessionHeader,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import type { SessionData, SessionDataCreateOptions } from '@deepseek-ai/dsh-session-data'
import type { Context } from '@deepseek-ai/cordis'
import { validateSessionLog } from '@deepseek-ai/dsh-session-store'
import type { AdapterEntry } from './adapter-registry.ts'
import type { SessionForkRequestLike, SessionForkValueLike } from './ambient.ts'
import {
  harnessProviderId,
  type HarnessLaunchOrigin,
  type HarnessListSessionsRequest,
  type HarnessSessionSummary,
} from '../shared/contract.ts'
import { buildHistorySeed } from './import.ts'
import {
  validateLaunchConfig,
  validateListSessionsRequest,
  validatePersistence,
  validateSessionSummaries,
} from './models.ts'
import { resolveRevertBoundary, revertableMessageIdsThrough } from './revert.ts'
import { titleOfEvents } from './tool-views.ts'
import type { CheckoutRecord } from '../shared/schema/storage.ts'
import type { HubAgentSummary } from '../shared/schema/hub.ts'
import { readStoredSession } from './session-snapshot.ts'
import {
  hubAgentSummaryOf,
  latestTurnBoundary,
  newSessionId,
  normalizeTitleOption,
  recordedSelection,
  requireCapability,
  requireManagedSession,
  requireMessage,
  requireSessionCheckout,
  requestedSelectionOf,
  resolvePresetId,
  validateOriginCapabilities,
  type HubHandle,
  type ImportHubSessionOptions,
  type RevertHubAgentOptions,
  type SessionLifecycleDeps,
  type StartBlankHubAgentOptions,
  type StartHubAgentOptions,
} from './session-lifecycle-support.ts'

export type {
  ConfigureHubAgentOptions,
  DescribeHubCatalogOptions,
  ImportHubSessionOptions,
  ReplaceBlankRuntimeOptions,
  RevertHubAgentOptions,
  SendHubMessageOptions,
  SessionLifecycleDeps,
  StartBlankHubAgentOptions,
  StartHubAgentOptions,
} from './session-lifecycle-support.ts'

interface RestoreMessages {
  readonly missingRecord: string
  readonly missingSelection: string
}

interface RestoreParams {
  readonly sessionId: SessionId
  readonly events: readonly SessionEvent[]
  readonly data?: SessionData | undefined
  readonly agentOptions?: AgentOptions | undefined
  readonly setup?: AgentSetup | undefined
  readonly signal?: AbortSignal | undefined
  readonly messages: RestoreMessages
}

export class SessionLifecycle {
  constructor(private readonly deps: SessionLifecycleDeps) {}

  private get ctx(): Context {
    return this.deps.ctx
  }

  /** 在指定 Checkout 中创建或复用 blank Hub Session；发送沿用普通 Session composer。 */
  async startAgent(options: StartHubAgentOptions): Promise<HubAgentSummary> {
    const entry = this.deps.adapters.require(options.adapterId)
    await this.deps.adapters.assertAvailable(entry)
    const config = options.config === undefined ? undefined : validateLaunchConfig(options.config)
    const message = requireMessage(options.message)
    const title = normalizeTitleOption(options.title)
    if (options.fork === true) return await this.forkAgent(options, entry, message)
    const checkout = await this.deps.checkouts.resolveCheckout(options, options.callerSessionId)
    const headerCwd = this.deps.checkouts.sessionHeaderCwdForCheckout(checkout.record)
    const binding = this.deps.checkouts.checkoutBinding(checkout)
    const sessionId = newSessionId(entry.adapter.id)
    let handle: HubHandle | undefined
    try {
      const presetId = await resolvePresetId(this.ctx, options.agentPreset)
      handle = await this.deps.publisher.publishCreated({
        entry,
        binding,
        sessionId,
        cwd: headerCwd,
        workingDirectory: checkout.record.path,
        origin: { kind: 'create' },
        presetId,
        config,
        requestedSelection: requestedSelectionOf(options),
        ...title === undefined ? {} : { title },
        signal: options.signal,
      })
      if (checkout.created) await this.deps.checkouts.activateCreatedCheckout(checkout.record, handle)
      return await this.deps.publisher.completeStarted(handle.agent, { message, createdBy: options.createdBy })
    } catch (error: unknown) {
      return await this.deps.checkouts.failCreation(sessionId, handle, error)
    }
  }

  /** 创建一个没有首条消息的 Hub Session；发送沿用普通 Session composer。 */
  async startBlankAgent(options: StartBlankHubAgentOptions): Promise<HubAgentSummary> {
    const entry = this.deps.adapters.require(options.adapterId)
    await this.deps.adapters.assertAvailable(entry)
    const config = options.config === undefined ? undefined : validateLaunchConfig(options.config)
    const checkout = await this.deps.checkouts.requireUsableCheckout(options.checkoutId)
    if (options.reuseBlank === true) {
      const reusable = await this.reusableBlankHubSession(checkout, entry.adapter.id, options.signal)
      if (reusable !== undefined) return reusable
    }
    const sessionId = newSessionId(entry.adapter.id)
    let handle: HubHandle | undefined
    try {
      const headerCwd = this.deps.checkouts.sessionHeaderCwdForCheckout(checkout)
      const presetId = await resolvePresetId(this.ctx, options.agentPreset)
      handle = await this.deps.publisher.publishCreated({
        entry,
        binding: { kind: 'checkout', checkoutId: checkout.id },
        sessionId,
        cwd: headerCwd,
        workingDirectory: options.workingDirectory ?? checkout.path,
        origin: { kind: 'create' },
        presetId,
        config,
        requestedSelection: requestedSelectionOf(options),
        signal: options.signal,
      })
      return await this.deps.publisher.completeStarted(handle.agent, {})
    } catch (error: unknown) {
      return await this.deps.checkouts.failCreation(sessionId, handle, error)
    }
  }

  /** 读取同 Checkout 内仍可复用的 blank Hub Session；不启动新的原生进程。 */
  private async reusableBlankHubSession(
    checkout: CheckoutRecord,
    adapterId: string,
    signal?: AbortSignal,
  ): Promise<HubAgentSummary | undefined> {
    const archived = new Set((this.ctx.get('workspaceRegistry')?.archivedSessionIds ?? []).map(String))
    for (const sessionId of this.deps.relations.sessionIdsOfCheckout(checkout.id)) {
      if (archived.has(sessionId)) continue
      const id = brandString<SessionId>(sessionId)
      const live = this.deps.publisher.hubAgent(id)
      if (live !== undefined) {
        if (live.adapterId !== adapterId) continue
        const boundary = this.ctx.agents.turnBoundaryOf(live.session)
        if (boundary.openTurnStartSeq === null && boundary.lastTurn === 0) {
          return hubAgentSummaryOf(live, this.deps.relations, undefined)
        }
        continue
      }
      if (this.deps.relations.sessionRecord(sessionId)?.adapter_id !== adapterId) continue
      const { events } = await readStoredSession(this.ctx, id, signal)
      if (events.some(event => event.type === 'turn/start')) continue
      const selection = recordedSelection(events)
      return {
        sessionId,
        adapterId,
        checkoutId: checkout.id,
        status: 'idle',
        ...selection === undefined ? {} : { model: selection.model },
      }
    }
    return undefined
  }

  private async forkAgent(
    options: StartHubAgentOptions,
    entry: AdapterEntry,
    message: string,
  ): Promise<HubAgentSummary> {
    if (options.callerSessionId === undefined) {
      throw new TypeError('fork requires a calling Hub Session')
    }
    requireCapability(entry.info, 'fork', 'forking from a native session')
    const sourceId = brandString<SessionId>(options.callerSessionId)
    const { data: source, events } = await readStoredSession(this.ctx, sourceId, options.signal)
    const record = this.deps.relations.sessionRecord(String(sourceId))
    if (record === undefined || record.adapter_id === null) {
      throw new Error('fork source is not an Agent Hub Session: ' + String(sourceId))
    }
    if (record.adapter_id !== entry.adapter.id) throw new Error('a fork must stay in the source harness adapter')
    const parentHandle = this.deps.relations.resumeHandleOf(String(sourceId))
    const boundary = latestTurnBoundary(events)
    if (boundary === undefined) throw new Error('session has no completed turn to fork from')
    const checkout = await this.deps.checkouts.resolveCheckout(options, options.callerSessionId)
    const headerCwd = this.deps.checkouts.sessionHeaderCwdForCheckout(checkout.record)
    const binding = this.deps.checkouts.checkoutBinding(checkout)
    const childId = newSessionId(entry.adapter.id)
    const title = normalizeTitleOption(options.title)
    let handle: HubHandle | undefined
    try {
      const presetId = options.agentPreset === undefined
        ? source.header.agentPreset
        : await resolvePresetId(this.ctx, options.agentPreset)
      const data = await source.fork(childId, {
        at: SessionSeq(boundary),
        meta: {
          cwd: headerCwd,
          ...presetId === undefined ? {} : { agentPreset: presetId },
        },
      })
      const config = options.config === undefined ? undefined : validateLaunchConfig(options.config)
      handle = await this.deps.publisher.publishCreated({
        entry,
        binding,
        sessionId: childId,
        cwd: headerCwd,
        workingDirectory: checkout.record.path,
        origin: { kind: 'fork', parentSessionId: String(sourceId) },
        presetId,
        config,
        requestedSelection: requestedSelectionOf(options),
        data,
        ...parentHandle === undefined ? {} : { initialPersistence: parentHandle },
        ...title === undefined ? {} : { title },
        signal: options.signal,
      })
      await this.deps.relations.copyRevertPoints(String(sourceId), String(childId), revertableMessageIdsThrough(events, boundary))
      await handle.agent.reloadRevertPoints()
      if (checkout.created) await this.deps.checkouts.activateCreatedCheckout(checkout.record, handle)
      return await this.deps.publisher.completeStarted(handle.agent, { message, createdBy: options.createdBy })
    } catch (error: unknown) {
      return await this.deps.checkouts.failCreation(childId, handle, error)
    }
  }

  /** DSH 原生 fork 命中 Hub Session：按 adapter fork 能力创建同 Checkout 的子 Hub Session。 */
  async forkFromNativeSession(request: SessionForkRequestLike): Promise<SessionForkValueLike> {
    const sourceId = request.sessionId
    if (request.origin !== undefined && request.origin !== 'side') {
      throw new TypeError('origin must be "side"')
    }
    if (request.atSeq !== undefined && (!Number.isSafeInteger(request.atSeq) || request.atSeq < 0)) {
      throw new TypeError('atSeq must be a non-negative safe integer')
    }
    const { data: source, events } = await readStoredSession(this.ctx, sourceId)
    const record = this.deps.relations.sessionRecord(String(sourceId))
    if (record === undefined || record.adapter_id === null) {
      throw new Error('fork source is not an Agent Hub Session: ' + String(sourceId))
    }
    const entry = this.deps.adapters.entry(record.adapter_id)
    if (entry === undefined) throw new Error('harness adapter ' + JSON.stringify(record.adapter_id) + ' is not registered')
    const parentHandle = this.deps.relations.resumeHandleOf(String(sourceId))
    requireCapability(entry.info, 'fork', 'forking from a native session')
    await this.deps.adapters.assertAvailable(entry)
    const boundary = request.atSeq ?? latestTurnBoundary(events)
    if (boundary === undefined) throw new Error('session has no completed turn to fork from')
    if (!events.some(event => event.seq === boundary)) {
      throw new Error('event ' + String(boundary) + ' does not exist in session "' + String(sourceId)
        + '" (last seq: ' + String(events.at(-1)?.seq ?? 'none') + ')')
    }
    const checkout = await this.deps.checkouts.resolveCheckout({}, String(sourceId))
    const headerCwd = this.deps.checkouts.sessionHeaderCwdForCheckout(checkout.record)
    const childId = newSessionId(entry.adapter.id)
    let handle: HubHandle | undefined
    try {
      const presetId = source.header.agentPreset
      const data = await source.fork(childId, {
        at: SessionSeq(boundary),
        meta: {
          cwd: headerCwd,
          ...presetId === undefined ? {} : { agentPreset: presetId },
          ...request.origin === 'side'
            ? { origin: 'side' as const, parentSession: sourceId }
            : {},
        },
      })
      handle = await this.deps.publisher.publishCreated({
        entry,
        binding: { kind: 'checkout', checkoutId: checkout.record.id },
        sessionId: childId,
        cwd: headerCwd,
        workingDirectory: checkout.record.path,
        origin: { kind: 'fork', parentSessionId: String(sourceId) },
        presetId,
        data,
        config: undefined,
        ...parentHandle === undefined ? {} : { initialPersistence: parentHandle },
      })
      await this.deps.relations.copyRevertPoints(String(sourceId), String(childId), revertableMessageIdsThrough(events, boundary))
      await handle.agent.reloadRevertPoints()
      return { sessionId: childId }
    } catch (error: unknown) {
      return await this.deps.checkouts.failCreation(childId, handle, error)
    }
  }

  async revertAgent(sessionId: string, options: RevertHubAgentOptions): Promise<HubAgentSummary> {
    const id = brandString<SessionId>(sessionId)
    const { record, checkout: boundCheckout } = requireManagedSession(this.deps.relations, sessionId)
    const adapterId = record.adapter_id
    if (adapterId === null) {
      throw new Error('revert is not supported for native DSH sessions: ' + sessionId)
    }
    const live = this.deps.publisher.hubAgent(id)
    if (live !== undefined) await live.flushRevertPoints()
    const { data: source, events } = await readStoredSession(this.ctx, id, options.signal)
    const entry = this.deps.adapters.require(adapterId)
    requireCapability(entry.info, 'revertConversation', 'conversation revert')
    await this.deps.adapters.assertAvailable(entry)
    const point = this.deps.relations.revertPointOf(sessionId, options.messageId)
    if (point === undefined) throw new Error('session message has no revert point: ' + options.messageId)
    const boundary = resolveRevertBoundary(events, options.messageId)
    if (recordedSelection(events) === undefined) throw new Error('session has no recorded model selection')
    const checkout = await this.deps.checkouts.requireUsableCheckout(boundCheckout.id)
    const headerCwd = this.deps.checkouts.sessionHeaderCwdForCheckout(checkout)
    const childId = newSessionId(adapterId)
    const parentHandle = this.deps.relations.resumeHandleOf(sessionId)
    const title = titleOfEvents(events)
    const header = source.header
    const data = await source.fork(childId, {
      at: SessionSeq(boundary),
      meta: { cwd: headerCwd, ...header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset } },
    })
    let handle: HubHandle | undefined
    try {
      handle = await this.deps.publisher.publishCreated({
        entry,
        binding: { kind: 'checkout', checkoutId: checkout.id },
        sessionId: childId,
        cwd: headerCwd,
        workingDirectory: checkout.path,
        origin: { kind: 'revert', parentSessionId: sessionId, token: point.restoreToken },
        presetId: header.agentPreset,
        config: this.deps.relations.adapterConfigOf(sessionId),
        data,
        ...parentHandle === undefined ? {} : { initialPersistence: parentHandle },
        ...title === undefined ? {} : { title },
        signal: options.signal,
      })
      await this.deps.relations.copyRevertPoints(sessionId, String(childId), revertableMessageIdsThrough(events, boundary))
      await handle.agent.reloadRevertPoints()
      handle.agent.inbox.clear()
      return await this.deps.publisher.completeStarted(handle.agent, { createdBy: options.createdBy })
    } catch (error: unknown) {
      return await this.deps.checkouts.failCreation(childId, handle, error)
    }
  }

  async listRemoteSessions(
    adapterId: string,
    request: HarnessListSessionsRequest,
  ): Promise<readonly HarnessSessionSummary[]> {
    const entry = this.deps.adapters.require(adapterId)
    requireCapability(entry.info, 'listSessions', 'listing native sessions')
    await this.deps.adapters.assertAvailable(entry)
    const normalized = validateListSessionsRequest(request)
    if (entry.adapter.listSessions === undefined) throw new Error('adapter has no listSessions()')
    return validateSessionSummaries(await entry.adapter.listSessions(normalized))
  }

  async importSession(options: ImportHubSessionOptions): Promise<HubAgentSummary> {
    const entry = this.deps.adapters.require(options.adapterId)
    requireCapability(entry.info, 'history', 'reading native history during import')
    requireCapability(entry.info, 'resume', 'opening an imported native session')
    await this.deps.adapters.assertAvailable(entry)
    const persistence = validatePersistence(options.persistence)
    const config = options.config === undefined ? undefined : validateLaunchConfig(options.config)
    if (entry.adapter.readHistory === undefined) throw new Error('adapter has no readHistory()')
    const history = await entry.adapter.readHistory(persistence)
    const normalizedTitle = normalizeTitleOption(options.title)
    const checkout = await this.deps.checkouts.resolveCheckout(options, options.callerSessionId)
    const headerCwd = this.deps.checkouts.sessionHeaderCwdForCheckout(checkout.record)
    const binding = this.deps.checkouts.checkoutBinding(checkout)
    const sessionId = newSessionId(entry.adapter.id)
    let handle: HubHandle | undefined
    try {
      const presetId = await resolvePresetId(this.ctx, options.agentPreset)
      const seed = buildHistorySeed(history, {})
      const header: SessionHeader = {
        version: SESSION_FORMAT_VERSION,
        id: sessionId,
        createdAt: seed[0]?.time ?? Date.now(),
        cwd: headerCwd,
        isSeeded: false,
        ...presetId === undefined ? {} : { agentPreset: presetId },
      }
      validateSessionLog(header, seed)
      const signalOptions: SessionDataCreateOptions = options.signal === undefined ? {} : { signal: options.signal }
      const data = await this.ctx.sessionData.create(header, { ...signalOptions, seed })
      handle = await this.deps.publisher.publishCreated({
        entry,
        binding,
        sessionId,
        cwd: headerCwd,
        workingDirectory: checkout.record.path,
        origin: { kind: 'import' },
        presetId,
        config,
        requestedSelection: requestedSelectionOf(options),
        data,
        initialPersistence: persistence,
        title: normalizedTitle,
        signal: options.signal,
      })
      if (checkout.created) await this.deps.checkouts.activateCreatedCheckout(checkout.record, handle)
      return await this.deps.publisher.completeStarted(handle.agent, { createdBy: options.createdBy })
    } catch (error: unknown) {
      return await this.deps.checkouts.failCreation(sessionId, handle, error)
    }
  }

  async resumeFromRegistry(options: ResumeAgentOptions): Promise<AgentHandle> {
    const sessionId = options.resumeSessionId
    if (this.ctx.agents.get(sessionId) !== undefined) {
      throw new Error('Agent Hub Session ' + String(sessionId) + ' is already running')
    }
    const stored = await readStoredSession(this.ctx, sessionId, options.signal)
    return await this.restoreSession({
      sessionId,
      events: stored.events,
      agentOptions: options.agentOptions,
      setup: options.setup,
      signal: options.signal,
      messages: {
        missingRecord: 'session has no Agent Hub record: ' + String(sessionId),
        missingSelection: 'session has no recorded model selection',
      },
    })
  }

  async createFromData(data: SessionData, options: CreateAgentFromDataOptions): Promise<AgentHandle> {
    const events = await data.readEvents()
    const childId = String(data.header.id)
    const messages: RestoreMessages = {
      missingRecord: 'Agent Hub session data has no session record',
      missingSelection: 'Agent Hub session has no recorded model selection',
    }
    if (options.mode !== 'restore') {
      await this.validateRestoreTarget(childId, events, messages)
      throw new Error('Agent Hub Sessions must fork through hub_start_agent with fork=true')
    }
    return await this.restoreSession({
      sessionId: data.header.id,
      events,
      data,
      agentOptions: options.agentOptions,
      setup: options.setup,
      signal: options.signal,
      messages,
    })
  }

  /** 恢复入口共用的身份、能力、模型路由与 Checkout 归属校验。 */
  private async validateRestoreTarget(
    sessionId: string,
    events: readonly SessionEvent[],
    messages: RestoreMessages,
  ): Promise<{ readonly entry: AdapterEntry; readonly checkout: CheckoutRecord }> {
    const record = this.deps.relations.sessionRecord(sessionId)
    if (record === undefined || record.adapter_id === null || record.adapter_type === null) {
      throw new Error(messages.missingRecord)
    }
    const entry = this.deps.adapters.require(record.adapter_id)
    if (entry.adapter.type !== record.adapter_type) {
      throw new Error('session adapter type does not match adapter ' + entry.adapter.id)
    }
    await this.deps.adapters.assertAvailable(entry)
    validateOriginCapabilities(entry.info, { kind: 'resume' })
    const selection = recordedSelection(events)
    if (selection === undefined) throw new Error(messages.missingSelection)
    if (selection.provider !== harnessProviderId(entry.adapter.id)) {
      throw new Error('session model provider does not match the harness adapter')
    }
    const checkout = requireSessionCheckout(this.deps.relations, sessionId)
    return { entry, checkout }
  }

  private async restoreSession(params: RestoreParams): Promise<AgentHandle> {
    const { entry, checkout } = await this.validateRestoreTarget(params.sessionId, params.events, params.messages)
    const origin: HarnessLaunchOrigin = { kind: 'resume' }
    return await this.deps.publisher.publish({
      mode: 'resume',
      ...params.data === undefined ? {} : { data: params.data },
      sessionId: params.sessionId,
      adapter: entry.adapter,
      adapterInfo: entry.info,
      providerId: harnessProviderId(entry.adapter.id),
      binding: { kind: 'checkout', checkoutId: checkout.id },
      origin,
      ...params.agentOptions === undefined ? {} : { baseOptions: params.agentOptions },
      ...params.setup === undefined ? {} : { setup: params.setup },
      ...params.signal === undefined ? {} : { signal: params.signal },
    })
  }
}
