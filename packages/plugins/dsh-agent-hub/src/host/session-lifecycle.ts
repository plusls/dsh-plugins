/** Hub Session 生命周期：创建、恢复、fork、revert、导入与 live Agent 句柄发布。 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  Agent,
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
import { createUserMessage, type ContentBlock, type MessageSource } from '@deepseek-ai/dsh-llm'
import type { SessionData, SessionDataCreateOptions } from '@deepseek-ai/dsh-session-data'
import type { Context } from '@deepseek-ai/cordis'
import { validateSessionLog } from '@deepseek-ai/dsh-session-store'
import type { AdapterEntry } from './adapter-registry.ts'
import type { SessionForkRequestLike, SessionForkValueLike } from './ambient.ts'
import {
  harnessProviderId,
  type HarnessListSessionsRequest,
  type HarnessLaunchOrigin,
  type HarnessSessionSummary,
} from '../shared/contract.ts'
import { buildHistorySeed } from './import.ts'
import { inboxHasPendingInput } from './inbox.ts'
import { validateAdapterLaunchConfigBeforeOpen, validateSessionSummaries } from './models.ts'
import { resolveRevertBoundary, revertableMessageIdsThrough } from './revert.ts'
import { titleOfEvents } from './tool-views.ts'
import { appendForgeWorktreeRequest, type PendingForgeWorktreeRequest } from './records.ts'
import type { CheckoutDraft } from './checkout-manager.ts'
import type { CheckoutRecord } from '../shared/schema/storage.ts'
import type { HubAgentSummary, HubDraftSessionTarget } from '../shared/schema/hub.ts'
import { readHubSession, readPersistedHubSession } from './session-read.ts'
import { sessionDirectoryFrom } from './session-directory.ts'
import { sessionRuntimeOfRecord } from './session-runtime.ts'
import {
  applyNativeSessionTitle,
  nativeDefaultModelSelection,
  permissionPresetServiceOf,
  resolveNativeModelSelectionForCurrent,
} from './native-session.ts'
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
  isDshStartAgentOptions,
  type AdapterStartHubAgentOptions,
  type DshStartHubAgentOptions,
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

interface RestoreTarget {
  readonly entry: AdapterEntry
  readonly checkout: CheckoutRecord
  readonly launchOrigin: HarnessLaunchOrigin
}

export class SessionLifecycle {
  private readonly resumeInFlight = new Map<SessionId, Promise<AgentHandle>>()

  constructor(private readonly deps: SessionLifecycleDeps) {}

  private get ctx(): Context {
    return this.deps.ctx
  }

  /** 在指定 Checkout 中按 runtime 创建并启动 peer Agent。 */
  async startAgent(options: StartHubAgentOptions): Promise<HubAgentSummary> {
    const message = requireMessage(options.message)
    const title = normalizeTitleOption(options.title)
    if (isDshStartAgentOptions(options)) {
      return await this.startDshAgent(options, message, title)
    }
    const entry = this.deps.adapters.require(options.runtime.adapterId)
    await this.deps.adapters.assertAvailable(entry)
    if (options.fork === true) return await this.forkAgent(options, entry, message)
    const checkout = await this.deps.checkouts.resolveCheckout(
      options.target,
      options.callerSessionId,
    )
    const headerCwd = this.deps.checkouts.sessionHeaderCwdForCheckout(checkout.record)
    const binding = this.deps.checkouts.checkoutBinding(checkout)
    const sessionId = newSessionId(entry.adapter.id)
    const config = options.config ?? { mode: null }
    let handle: HubHandle | undefined
    try {
      const initialCatalog = await validateAdapterLaunchConfigBeforeOpen(
        entry,
        checkout.record.path,
        config,
        options.model,
        options.reasoningEffort,
        options.signal,
      )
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
        ...(initialCatalog === undefined ? {} : { initialCatalog }),
        requestedSelection: requestedSelectionOf(options),
        ...(title === undefined ? {} : { title }),
        signal: options.signal,
      })
      if (checkout.created)
        await this.deps.checkouts.activateCreatedCheckout(checkout.record, handle)
      return await this.deps.publisher.completeStarted(handle.agent, {
        message,
        createdBy: options.createdBy,
      })
    } catch (error: unknown) {
      return await this.deps.checkouts.failCreation(
        sessionId,
        handle,
        error,
        checkout.created ? checkout.record.id : undefined,
      )
    }
  }

  /** 将草稿的首条消息与配置交给新建的 adapter 会话；原空白 DSH 占位会话保持不变。 */
  async startDraftAdapterAgent(input: {
    readonly target: HubDraftSessionTarget
    readonly adapterId: string
    readonly config: import('../shared/schema/adapter.ts').HarnessConfigState
    readonly content: readonly ContentBlock[]
    readonly source: MessageSource
    readonly title?: string | undefined
    readonly forgeRequest?: PendingForgeWorktreeRequest | undefined
    readonly signal?: AbortSignal | undefined
  }): Promise<{ readonly sessionId: string }> {
    const entry = this.deps.adapters.require(input.adapterId)
    await this.deps.adapters.assertAvailable(entry)
    const checkout = await this.deps.checkouts.resolveDraftCheckout(input.target)
    const headerCwd = this.deps.checkouts.sessionHeaderCwdForCheckout(checkout.record)
    const binding = this.deps.checkouts.checkoutBinding(checkout)
    const sessionId = newSessionId(entry.adapter.id)
    const launchConfig = {
      mode: input.config.mode ?? null,
      ...(input.config.providerOptions === undefined
        ? {}
        : { providerOptions: input.config.providerOptions }),
    }
    let handle: HubHandle | undefined
    try {
      const initialCatalog = await validateAdapterLaunchConfigBeforeOpen(
        entry,
        checkout.record.path,
        launchConfig,
        input.config.model,
        input.config.reasoningEffort ?? undefined,
        input.signal,
      )
      const presetId = await resolvePresetId(this.ctx, undefined)
      const title =
        input.title === undefined || input.title === null
          ? undefined
          : normalizeTitleOption(input.title)
      handle = await this.deps.publisher.publishCreated({
        entry,
        binding,
        sessionId,
        cwd: headerCwd,
        workingDirectory: checkout.record.path,
        origin: { kind: 'create' },
        presetId,
        config: launchConfig,
        ...(initialCatalog === undefined ? {} : { initialCatalog }),
        requestedSelection: {
          model: input.config.model,
          ...(input.config.reasoningEffort === null
            ? {}
            : { reasoningEffort: input.config.reasoningEffort }),
        },
        ...(title === undefined ? {} : { title }),
        signal: input.signal,
      })
      if (checkout.created) {
        const workspace = this.ctx
          .get('workspaceRegistry')
          ?.list()
          .find((candidate) => candidate.id === checkout.record.workspaceId)
        if (workspace === undefined)
          throw new TypeError('unknown workspace ' + checkout.record.workspaceId)
        await workspace.attachSession(handle.agent.id)
        this.deps.checkouts.registerPendingDraftCheckout(String(sessionId), input.target)
      }
      if (input.forgeRequest !== undefined) {
        appendForgeWorktreeRequest(handle.agent.session, input.forgeRequest)
      }
      handle.agent.followup(createUserMessage({ content: input.content, source: input.source }))
      return { sessionId: String(handle.agent.id) }
    } catch (error: unknown) {
      this.deps.checkouts.clearPendingDraftCheckout(String(sessionId))
      return await this.deps.checkouts.failCreation(
        sessionId,
        handle,
        error,
        checkout.created ? checkout.record.id : undefined,
      )
    }
  }

  private async startDshAgent(
    options: DshStartHubAgentOptions,
    message: string,
    title: string | undefined,
  ): Promise<HubAgentSummary> {
    const mode = options.mode
    const presets = mode === undefined ? undefined : permissionPresetServiceOf(this.ctx)
    if (mode !== undefined) {
      if (presets === undefined) {
        throw new Error('permission preset service is unavailable; cannot set dsh session mode')
      }
      presets.resolve(mode)
    }
    const presetId =
      options.agentPreset === undefined
        ? undefined
        : this.ctx.get('agentPresets') === undefined
          ? options.agentPreset
          : (await this.ctx.get('agentPresets')!.resolve(options.agentPreset)).id
    const selection = await resolveNativeModelSelectionForCurrent(
      this.ctx,
      nativeDefaultModelSelection(this.ctx),
      options,
    )
    const checkout = await this.deps.checkouts.resolveCheckout(
      options.target,
      options.callerSessionId,
    )
    let agent: Agent | undefined
    const created = await this.deps.checkouts.createStartedNativeSession(checkout.record, {
      checkoutCreated: checkout.created,
      ...(presetId === undefined ? {} : { agentPreset: presetId }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      prepare: async (createdAgent) => {
        agent = createdAgent
        if (selection !== undefined) createdAgent.model.select(selection)
        if (mode !== undefined && presets !== undefined) presets.set(createdAgent.session, mode)
        if (title !== undefined) applyNativeSessionTitle(this.ctx, createdAgent.session, title)
        await this.ctx.sessions.flush(createdAgent.session)
      },
      start: async () => {
        if (agent === undefined) throw new Error('created native session agent is unavailable')
        if (options.createdBy !== undefined) {
          await this.deps.relations.recordBirth(options.createdBy, String(agent.id))
        }
        agent.followup(
          createUserMessage({
            content: [{ type: 'text', text: message }],
            source: { kind: 'user' },
          }),
        )
      },
    })
    if (agent === undefined)
      throw new Error('created native session agent is unavailable: ' + String(created.sessionId))
    const current = agent.model.current()
    const cwd =
      sessionDirectoryFrom(
        this.ctx.get('workingDirectory'),
        agent.session.header,
        agent.session.snapshotEvents(),
        agent.session,
      ) ?? checkout.record.path
    return {
      runtime: 'dsh',
      sessionId: String(created.sessionId),
      adapterId: null,
      checkoutId: checkout.record.id,
      status: agent.status,
      title: titleOfEvents(agent.session.snapshotEvents()),
      model: current?.model ?? null,
      cwd,
      createdBy: options.createdBy ?? null,
    }
  }

  /** 创建一个没有首条消息的 Hub Session；发送沿用普通 Session composer。 */
  async startBlankAgent(options: StartBlankHubAgentOptions): Promise<HubAgentSummary> {
    const entry = this.deps.adapters.require(options.adapterId)
    await this.deps.adapters.assertAvailable(entry)
    const config = options.config ?? { mode: null }
    const checkout = await this.deps.checkouts.requireUsableCheckout(options.checkoutId)
    if (options.reuseBlank === true) {
      const reusable = await this.reusableBlankHubSession(
        checkout,
        entry.adapter.id,
        options.signal,
      )
      if (reusable !== undefined) return reusable
    }
    const sessionId = newSessionId(entry.adapter.id)
    let handle: HubHandle | undefined
    try {
      const headerCwd = this.deps.checkouts.sessionHeaderCwdForCheckout(checkout)
      const workingDirectory = options.workingDirectory ?? checkout.path
      const initialCatalog = await validateAdapterLaunchConfigBeforeOpen(
        entry,
        workingDirectory,
        config,
        options.model,
        options.reasoningEffort,
        options.signal,
      )
      const presetId = await resolvePresetId(this.ctx, options.agentPreset)
      handle = await this.deps.publisher.publishCreated({
        entry,
        binding: { kind: 'checkout', checkoutId: checkout.id },
        sessionId,
        cwd: headerCwd,
        workingDirectory,
        origin: { kind: 'create' },
        presetId,
        config,
        ...(initialCatalog === undefined ? {} : { initialCatalog }),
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
    checkout: CheckoutDraft,
    adapterId: string,
    signal?: AbortSignal,
  ): Promise<HubAgentSummary | undefined> {
    const archived = new Set(
      (this.ctx.get('workspaceRegistry')?.archivedSessionIds ?? []).map(String),
    )
    for (const sessionId of this.deps.relations.sessionIdsOfCheckout(checkout.id)) {
      if (archived.has(sessionId)) continue
      const id = brandString<SessionId>(sessionId)
      const live = this.deps.publisher.hubAgent(id)
      if (live !== undefined) {
        if (live.adapterId !== adapterId) continue
        const boundary = this.ctx.agents.turnBoundaryOf(live.session)
        const liveAgent = this.ctx.agents.get(live.id)
        const pendingInput =
          liveAgent !== undefined &&
          (liveAgent.status === 'running' ||
            liveAgent.inbox.nextTurn.length > 0 ||
            liveAgent.inbox.nextStep.length > 0)
        if (boundary.openTurnStartSeq === null && boundary.lastTurn === 0 && !pendingInput) {
          return hubAgentSummaryOf(live, this.deps.relations, undefined)
        }
        continue
      }
      const record = this.deps.relations.sessionRecord(sessionId)
      const runtime = record === undefined ? undefined : sessionRuntimeOfRecord(record)
      if (runtime?.kind !== 'adapter' || runtime.adapterId !== adapterId) continue
      const { header, events } = await readHubSession(this.ctx, id, signal)
      if (events.some((event) => event.type === 'turn/start')) continue
      if (inboxHasPendingInput(events)) continue
      const selection = recordedSelection(events)
      const cwd =
        sessionDirectoryFrom(this.ctx.get('workingDirectory'), header, events) ?? checkout.path
      return {
        runtime: 'adapter',
        sessionId,
        adapterId,
        checkoutId: checkout.id,
        status: 'idle',
        title: titleOfEvents(events),
        model: selection?.model ?? null,
        cwd,
        createdBy: null,
      }
    }
    return undefined
  }

  private async forkAgent(
    options: AdapterStartHubAgentOptions,
    entry: AdapterEntry,
    message: string,
  ): Promise<HubAgentSummary> {
    if (options.callerSessionId === undefined) {
      throw new TypeError('fork requires a calling Hub Session')
    }
    requireCapability(entry.info, 'fork', 'forking from a native session')
    const sourceId = brandString<SessionId>(options.callerSessionId)
    const {
      data: source,
      header: sourceHeader,
      events,
    } = await readPersistedHubSession(this.ctx, sourceId, options.signal)
    const record = this.deps.relations.sessionRecord(String(sourceId))
    const sourceRuntime = record === undefined ? undefined : sessionRuntimeOfRecord(record)
    if (sourceRuntime?.kind !== 'adapter') {
      throw new Error('fork source is not an Agent Hub Session: ' + String(sourceId))
    }
    if (sourceRuntime.adapterId !== entry.adapter.id)
      throw new Error('a fork must stay in the source harness adapter')
    const parentHandle = this.deps.relations.resumeHandleOf(String(sourceId))
    const boundary = latestTurnBoundary(events)
    if (boundary === undefined) throw new Error('session has no completed turn to fork from')
    const checkout = await this.deps.checkouts.resolveCheckout(
      options.target,
      options.callerSessionId,
    )
    const headerCwd = this.deps.checkouts.sessionHeaderCwdForCheckout(checkout.record)
    const binding = this.deps.checkouts.checkoutBinding(checkout)
    const childId = newSessionId(entry.adapter.id)
    const title = normalizeTitleOption(options.title)
    let handle: HubHandle | undefined
    try {
      const config = options.config ?? { mode: null }
      const initialCatalog = await validateAdapterLaunchConfigBeforeOpen(
        entry,
        checkout.record.path,
        config,
        options.model,
        options.reasoningEffort,
        options.signal,
      )
      const presetId =
        options.agentPreset === undefined
          ? sourceHeader.agentPreset
          : await resolvePresetId(this.ctx, options.agentPreset)
      const data = await source.fork(childId, {
        at: SessionSeq(boundary),
        meta: {
          cwd: headerCwd,
          ...(presetId === undefined ? {} : { agentPreset: presetId }),
        },
      })
      const revertMessageIds = revertableMessageIdsThrough(events, boundary)
      handle = await this.deps.publisher.publishCreated({
        entry,
        binding,
        sessionId: childId,
        cwd: headerCwd,
        workingDirectory: checkout.record.path,
        origin: { kind: 'fork', parentSessionId: String(sourceId) },
        presetId,
        config,
        ...(initialCatalog === undefined ? {} : { initialCatalog }),
        requestedSelection: requestedSelectionOf(options),
        data,
        ...(parentHandle === undefined ? {} : { handshakePersistence: parentHandle }),
        beforeCommit: async () => {
          await this.deps.relations.copyRevertPoints(
            String(sourceId),
            String(childId),
            revertMessageIds,
          )
        },
        ...(title === undefined ? {} : { title }),
        signal: options.signal,
      })
      if (checkout.created)
        await this.deps.checkouts.activateCreatedCheckout(checkout.record, handle)
      await handle.agent.reloadRevertPoints()
      return await this.deps.publisher.completeStarted(handle.agent, {
        message,
        createdBy: options.createdBy,
      })
    } catch (error: unknown) {
      return await this.deps.checkouts.failCreation(
        childId,
        handle,
        error,
        checkout.created ? checkout.record.id : undefined,
      )
    }
  }

  /** DSH 原生 fork 命中 Hub Session：按 adapter fork 能力创建同 Checkout 的子 Hub Session。 */
  async forkFromNativeSession(request: SessionForkRequestLike): Promise<SessionForkValueLike> {
    const sourceId = request.sessionId
    if (request.origin !== undefined && request.origin !== 'side') {
      throw new TypeError('origin must be "side"')
    }
    if (
      request.atSeq !== undefined &&
      (!Number.isSafeInteger(request.atSeq) || request.atSeq < 0)
    ) {
      throw new TypeError('atSeq must be a non-negative safe integer')
    }
    const {
      data: source,
      header: sourceHeader,
      events,
    } = await readPersistedHubSession(this.ctx, sourceId)
    const record = this.deps.relations.sessionRecord(String(sourceId))
    const sourceRuntime = record === undefined ? undefined : sessionRuntimeOfRecord(record)
    if (sourceRuntime?.kind !== 'adapter') {
      throw new Error('fork source is not an Agent Hub Session: ' + String(sourceId))
    }
    const entry = this.deps.adapters.entry(sourceRuntime.adapterId)
    if (entry === undefined)
      throw new Error(
        'harness adapter ' + JSON.stringify(sourceRuntime.adapterId) + ' is not registered',
      )
    const parentHandle = this.deps.relations.resumeHandleOf(String(sourceId))
    requireCapability(entry.info, 'fork', 'forking from a native session')
    await this.deps.adapters.assertAvailable(entry)
    const boundary = request.atSeq ?? latestTurnBoundary(events)
    if (boundary === undefined) throw new Error('session has no completed turn to fork from')
    if (!events.some((event) => event.seq === boundary)) {
      throw new Error(
        'event ' +
          String(boundary) +
          ' does not exist in session "' +
          String(sourceId) +
          '" (last seq: ' +
          String(events.at(-1)?.seq ?? 'none') +
          ')',
      )
    }
    const checkout = await this.deps.checkouts.resolveCheckout(undefined, String(sourceId))
    const headerCwd = this.deps.checkouts.sessionHeaderCwdForCheckout(checkout.record)
    const childId = newSessionId(entry.adapter.id)
    let handle: HubHandle | undefined
    try {
      const presetId = sourceHeader.agentPreset
      const data = await source.fork(childId, {
        at: SessionSeq(boundary),
        meta: {
          cwd: headerCwd,
          ...(presetId === undefined ? {} : { agentPreset: presetId }),
          ...(request.origin === 'side'
            ? { origin: 'side' as const, parentSession: sourceId }
            : {}),
        },
      })
      const revertMessageIds = revertableMessageIdsThrough(events, boundary)
      handle = await this.deps.publisher.publishCreated({
        entry,
        binding: { kind: 'checkout', checkoutId: checkout.record.id },
        sessionId: childId,
        cwd: headerCwd,
        workingDirectory: checkout.record.path,
        origin: { kind: 'fork', parentSessionId: String(sourceId) },
        presetId,
        data,
        config: { mode: null },
        ...(parentHandle === undefined ? {} : { handshakePersistence: parentHandle }),
        beforeCommit: async () => {
          await this.deps.relations.copyRevertPoints(
            String(sourceId),
            String(childId),
            revertMessageIds,
          )
        },
      })
      await handle.agent.reloadRevertPoints()
      return { sessionId: childId }
    } catch (error: unknown) {
      return await this.deps.checkouts.failCreation(childId, handle, error)
    }
  }

  async revertAgent(sessionId: string, options: RevertHubAgentOptions): Promise<HubAgentSummary> {
    const id = brandString<SessionId>(sessionId)
    const { runtime, checkout: boundCheckout } = requireManagedSession(
      this.deps.relations,
      sessionId,
    )
    if (runtime.kind !== 'adapter') {
      throw new Error('revert is not supported for native DSH sessions: ' + sessionId)
    }
    const adapterId = runtime.adapterId
    const live = this.deps.publisher.hubAgent(id)
    if (live !== undefined) await live.flushRevertPoints()
    const {
      data: source,
      header: sourceHeader,
      events,
    } = await readPersistedHubSession(this.ctx, id, options.signal)
    const entry = this.deps.adapters.require(adapterId)
    requireCapability(entry.info, 'revertConversation', 'conversation revert')
    await this.deps.adapters.assertAvailable(entry)
    const point = this.deps.relations.revertPointOf(sessionId, options.messageId)
    if (point === undefined)
      throw new Error('session message has no revert point: ' + options.messageId)
    const boundary = resolveRevertBoundary(events, options.messageId)
    if (recordedSelection(events) === undefined)
      throw new Error('session has no recorded model selection')
    const checkout = await this.deps.checkouts.requireUsableCheckout(boundCheckout.id)
    const headerCwd = this.deps.checkouts.sessionHeaderCwdForCheckout(checkout)
    const childId = newSessionId(adapterId)
    const parentHandle = this.deps.relations.resumeHandleOf(sessionId)
    const adapterConfig = this.deps.relations.adapterConfigOf(sessionId)
    const title = titleOfEvents(events)
    const header = sourceHeader
    const data = await source.fork(childId, {
      at: SessionSeq(boundary),
      meta: {
        cwd: headerCwd,
        ...(header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset }),
      },
    })
    let handle: HubHandle | undefined
    try {
      const revertMessageIds = revertableMessageIdsThrough(events, boundary)
      handle = await this.deps.publisher.publishCreated({
        entry,
        binding: { kind: 'checkout', checkoutId: checkout.id },
        sessionId: childId,
        cwd: headerCwd,
        workingDirectory: checkout.path,
        origin: { kind: 'revert', parentSessionId: sessionId, token: point.restoreToken },
        presetId: header.agentPreset,
        config: {
          mode: adapterConfig.mode,
          providerOptions: adapterConfig.providerOptions,
        },
        data,
        beforeCommit: async () => {
          await this.deps.relations.copyRevertPoints(sessionId, String(childId), revertMessageIds)
        },
        ...(parentHandle === undefined ? {} : { handshakePersistence: parentHandle }),
        ...(title === null ? {} : { title }),
        signal: options.signal,
      })
      await handle.agent.reloadRevertPoints()
      handle.agent.inbox.clear()
      return await this.deps.publisher.completeStarted(handle.agent, {
        createdBy: options.createdBy,
      })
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
    if (entry.adapter.listSessions === undefined) throw new Error('adapter has no listSessions()')
    return validateSessionSummaries(await entry.adapter.listSessions(request))
  }

  async importSession(options: ImportHubSessionOptions): Promise<HubAgentSummary> {
    const entry = this.deps.adapters.require(options.adapterId)
    requireCapability(entry.info, 'history', 'reading native history during import')
    requireCapability(entry.info, 'resume', 'opening an imported native session')
    await this.deps.adapters.assertAvailable(entry)
    const persistence = options.persistence
    const config = options.config ?? { mode: null }
    if (entry.adapter.readHistory === undefined) throw new Error('adapter has no readHistory()')
    const normalizedTitle = normalizeTitleOption(options.title)
    const checkout = await this.deps.checkouts.resolveCheckout(
      options.target,
      options.callerSessionId,
    )
    const initialCatalog = await validateAdapterLaunchConfigBeforeOpen(
      entry,
      checkout.record.path,
      config,
      options.model,
      options.reasoningEffort,
      options.signal,
    )
    const history = await entry.adapter.readHistory(persistence)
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
        ...(presetId === undefined ? {} : { agentPreset: presetId }),
      }
      validateSessionLog(header, seed)
      const signalOptions: SessionDataCreateOptions =
        options.signal === undefined ? {} : { signal: options.signal }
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
        ...(initialCatalog === undefined ? {} : { initialCatalog }),
        requestedSelection: requestedSelectionOf(options),
        data,
        initialPersistence: persistence,
        title: normalizedTitle,
        signal: options.signal,
      })
      if (checkout.created)
        await this.deps.checkouts.activateCreatedCheckout(checkout.record, handle)
      return await this.deps.publisher.completeStarted(handle.agent, {
        createdBy: options.createdBy,
      })
    } catch (error: unknown) {
      return await this.deps.checkouts.failCreation(
        sessionId,
        handle,
        error,
        checkout.created ? checkout.record.id : undefined,
      )
    }
  }

  async resumeFromRegistry(options: ResumeAgentOptions): Promise<AgentHandle> {
    const sessionId = options.resumeSessionId
    const pending = this.resumeInFlight.get(sessionId)
    if (pending !== undefined) return await pending
    if (this.ctx.agents.get(sessionId) !== undefined) {
      throw new Error('Agent Hub Session ' + String(sessionId) + ' is already running')
    }
    const task = (async (): Promise<AgentHandle> => {
      const stored = await readHubSession(this.ctx, sessionId, options.signal)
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
    })()
    this.resumeInFlight.set(sessionId, task)
    try {
      return await task
    } finally {
      if (this.resumeInFlight.get(sessionId) === task) this.resumeInFlight.delete(sessionId)
    }
  }

  async createFromData(
    data: SessionData,
    options: CreateAgentFromDataOptions,
  ): Promise<AgentHandle> {
    let childId: string
    let events: readonly SessionEvent[]
    let target: RestoreTarget
    const messages: RestoreMessages = {
      missingRecord: 'Agent Hub session data has no session record',
      missingSelection: 'Agent Hub session has no recorded model selection',
    }
    try {
      events = await data.readEvents()
      childId = String(data.header.id)
      target = await this.validateRestoreTarget(childId, events, messages)
      if (options.mode !== 'restore') {
        throw new Error('Agent Hub Sessions must fork through hub_start_agent with fork=true')
      }
    } catch (error: unknown) {
      await data.close().catch(() => undefined)
      throw error
    }
    return await this.restoreSession(
      {
        sessionId: data.header.id,
        events,
        data,
        agentOptions: options.agentOptions,
        setup: options.setup,
        signal: options.signal,
        messages,
      },
      target,
    )
  }

  private async restoreSessionValidated(
    params: RestoreParams,
    target: RestoreTarget,
  ): Promise<AgentHandle> {
    return await this.deps.publisher.publish({
      mode: 'resume',
      launchOrigin: target.launchOrigin,
      checkoutId: target.checkout.id,
      ...(params.data === undefined ? {} : { data: params.data }),
      sessionId: params.sessionId,
      adapter: target.entry.adapter,
      adapterInfo: target.entry.info,
      providerId: harnessProviderId(target.entry.adapter.id),
      ...(params.agentOptions === undefined ? {} : { baseOptions: params.agentOptions }),
      ...(params.setup === undefined ? {} : { setup: params.setup }),
      ...(params.signal === undefined ? {} : { signal: params.signal }),
    })
  }

  /** 恢复入口共用的身份、能力、模型路由与 Checkout 归属校验。 */
  private async validateRestoreTarget(
    sessionId: string,
    events: readonly SessionEvent[],
    messages: RestoreMessages,
  ): Promise<RestoreTarget> {
    const record = this.deps.relations.sessionRecord(sessionId)
    if (record === undefined) throw new Error(messages.missingRecord)
    const runtime = sessionRuntimeOfRecord(record)
    if (runtime.kind !== 'adapter') {
      throw new Error(messages.missingRecord)
    }
    const entry = this.deps.adapters.require(runtime.adapterId)
    if (entry.adapter.type !== runtime.adapterType) {
      throw new Error('session adapter type does not match adapter ' + entry.adapter.id)
    }
    await this.deps.adapters.assertAvailable(entry)
    const hasResumeHandle = this.deps.relations.resumeHandleOf(sessionId) !== undefined
    const hasStep = events.some((event) => event.type === 'step/start')
    const launchOrigin: HarnessLaunchOrigin =
      record.origin !== null && record.origin.kind === 'new' && !hasResumeHandle && !hasStep
        ? { kind: 'create' }
        : { kind: 'resume' }
    validateOriginCapabilities(entry.info, launchOrigin)
    const selection = recordedSelection(events)
    if (selection === undefined) throw new Error(messages.missingSelection)
    if (selection.provider !== harnessProviderId(entry.adapter.id)) {
      throw new Error('session model provider does not match the harness adapter')
    }
    const checkout = requireSessionCheckout(this.deps.relations, sessionId)
    return { entry, checkout, launchOrigin }
  }

  private async restoreSession(
    params: RestoreParams,
    validated?: RestoreTarget,
  ): Promise<AgentHandle> {
    const target =
      validated ??
      (await this.validateRestoreTarget(params.sessionId, params.events, params.messages))
    return await this.restoreSessionValidated(params, target)
  }
}
