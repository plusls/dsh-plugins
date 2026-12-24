/** Hub Session 生命周期：创建、恢复、fork、revert、导入与 live Agent 句柄发布。 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  Agent,
  AgentHandle,
  AgentOptions,
  AgentSetup,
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
import type { HubAgent } from './agent.ts'
import type { SessionForkRequestLike, SessionForkValueLike } from './ambient.ts'
import {
  harnessProviderId,
  type HarnessListSessionsRequest,
  type HarnessLaunchOrigin,
  type HarnessSessionSummary,
} from '../shared/contract.ts'
import { buildHistorySeed } from './import.ts'
import { validateAdapterLaunchConfigBeforeOpen, validateSessionSummaries } from './models.ts'
import { resolveRevertBoundary, revertableMessageIdsThrough } from './revert.ts'
import { titleOfEvents } from './tool-views.ts'
import { appendForgeWorktreeRequest, type PendingForgeWorktreeRequest } from './records.ts'
import type { HubAgentSummary, SessionOwner } from '../shared/schema/hub.ts'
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
  latestTurnBoundary,
  hubAgentSummaryOf,
  newSessionId,
  normalizeTitleOption,
  recordedSelection,
  requireCapability,
  requireManagedSession,
  requireMessage,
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
  type StartHubAgentOptions,
} from './session-lifecycle-support.ts'
import { CommittedCreationError, type CreationTarget } from './session-group.ts'
import {
  assertWorktreeAvailable,
  requestWorktree,
  watchWorktreeCreation,
  type WorktreeWait,
} from './worktree-lifecycle.ts'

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
  readonly agentOptions?: AgentOptions | undefined
  readonly setup?: AgentSetup | undefined
  readonly signal?: AbortSignal | undefined
  readonly messages: RestoreMessages
}

interface RestoreTarget {
  readonly entry: AdapterEntry
  readonly launchOrigin: HarnessLaunchOrigin
}

export class SessionLifecycle {
  private readonly resumeInFlight = new Map<SessionId, Promise<AgentHandle>>()

  constructor(private readonly deps: SessionLifecycleDeps) {}

  private get ctx(): Context {
    return this.deps.ctx
  }

  private async publishAndBind(input: {
    readonly entry: AdapterEntry
    readonly target: CreationTarget
    readonly sessionId: SessionId
    readonly origin: import('../shared/contract.ts').HarnessCreateOrigin
    readonly presetId: string | undefined
    readonly config: import('../shared/schema/adapter.ts').HarnessLaunchConfig | undefined
    readonly initialCatalog?: import('../shared/contract.ts').HarnessCatalogInfo | undefined
    readonly requestedSelection?: ReturnType<typeof requestedSelectionOf>
    readonly data?: SessionData
    readonly initialPersistence?: import('../shared/contract.ts').HarnessPersistence
    readonly handshakePersistence?: import('../shared/contract.ts').HarnessPersistence
    readonly beforeCommit?: (() => Promise<void>) | undefined
    readonly beforeLaunch?: ((hub: HubAgent) => Promise<void> | void) | undefined
    readonly title?: string | undefined
    readonly signal?: AbortSignal | undefined
    readonly forgeRequest?: PendingForgeWorktreeRequest | undefined
  }): Promise<HubHandle> {
    let handle: HubHandle | undefined
    let rollbackBinding: (() => Promise<void>) | undefined
    try {
      handle = await this.deps.publisher.publishCreated({
        entry: input.entry,
        sessionId: input.sessionId,
        cwd: input.target.cwd,
        workingDirectory: input.target.cwd,
        origin: input.origin,
        presetId: input.presetId,
        config: input.config,
        ...(input.initialCatalog === undefined ? {} : { initialCatalog: input.initialCatalog }),
        ...(input.requestedSelection === undefined
          ? {}
          : { requestedSelection: input.requestedSelection }),
        ...(input.data === undefined ? {} : { data: input.data }),
        ...(input.initialPersistence === undefined
          ? {}
          : { initialPersistence: input.initialPersistence }),
        ...(input.handshakePersistence === undefined
          ? {}
          : { handshakePersistence: input.handshakePersistence }),
        beforeCommit: async () => {
          rollbackBinding = await this.deps.groups.bindCreatedSession(
            String(input.sessionId),
            input.target,
          )
          await input.beforeCommit?.()
        },
        ...(input.beforeLaunch === undefined ? {} : { beforeLaunch: input.beforeLaunch }),
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      if (input.forgeRequest !== undefined)
        appendForgeWorktreeRequest(handle.agent.session, input.forgeRequest)
      rollbackBinding = undefined
      return handle
    } catch (error: unknown) {
      const failures: unknown[] = [error]
      let rolledBack = false
      if (rollbackBinding !== undefined) {
        const rollback = rollbackBinding
        rollbackBinding = undefined
        try {
          await rollback()
          rolledBack = true
        } catch (rollbackError: unknown) {
          failures.push(rollbackError)
        }
      }
      if (rolledBack) {
        try {
          await this.deps.relations.deleteAdapterSession(String(input.sessionId))
        } catch (cleanupError: unknown) {
          failures.push(cleanupError)
        }
      }
      const failure =
        failures.length === 1
          ? error
          : new AggregateError(
              failures,
              'session creation failed and binding rollback also failed',
              {
                cause: error,
              },
            )
      return await this.deps.groups.failCreation(input.sessionId, handle, failure)
    }
  }

  /** 在指定 owner 下按 runtime 创建并启动 peer Agent。 */
  async startAgent(options: StartHubAgentOptions): Promise<HubAgentSummary> {
    const message = requireMessage(options.message)
    const title = normalizeTitleOption(options.title)
    if (isDshStartAgentOptions(options)) {
      if (options.worktree !== undefined) assertWorktreeAvailable(this.ctx)
      return await this.startDshAgent(options, message, title)
    }
    const entry = this.deps.adapters.require(options.runtime.adapterId)
    await this.deps.adapters.assertAvailable(entry)
    if (options.fork === true) {
      if (options.worktree !== undefined) {
        throw new TypeError('worktree is not supported when forking an agent')
      }
      return await this.forkAgent(options, entry, message)
    }
    if (options.worktree !== undefined) assertWorktreeAvailable(this.ctx)
    const target = await this.deps.groups.resolveCreationTarget(
      options.owner,
      options.callerSessionId,
    )
    const sessionId = newSessionId(entry.adapter.id)
    const config = options.config ?? { mode: null }
    const worktree = options.worktree
    const firstMessage = createUserMessage({
      content: [{ type: 'text', text: message }],
      source: { kind: 'user' },
    })
    let handle: HubHandle | undefined
    let started: HubHandle
    let worktreeWait: WorktreeWait | undefined
    try {
      const initialCatalog = await validateAdapterLaunchConfigBeforeOpen(
        entry,
        target.cwd,
        config,
        options.model,
        options.reasoningEffort,
        options.signal,
      )
      const presetId = await resolvePresetId(this.ctx, options.agentPreset)
      started = await this.publishAndBind({
        entry,
        target,
        sessionId,
        origin: { kind: 'create' },
        presetId,
        config,
        ...(initialCatalog === undefined ? {} : { initialCatalog }),
        requestedSelection: requestedSelectionOf(options),
        ...(worktree === undefined
          ? {}
          : {
              beforeLaunch: async (agent: HubAgent) => {
                await requestWorktree(this.ctx, agent.session, worktree, options.signal)
              },
            }),
        ...(title === undefined ? {} : { title }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      handle = started
      if (worktree !== undefined) {
        worktreeWait = watchWorktreeCreation(
          this.ctx,
          started.agent.session,
          started.agent,
          String(firstMessage.id),
          options.signal,
        )
      }
    } catch (error: unknown) {
      worktreeWait?.dispose()
      return await this.deps.groups.failCreation(sessionId, handle, error)
    }
    let summary: HubAgentSummary
    try {
      summary = await this.deps.publisher.completeStarted(started.agent, {
        message: firstMessage,
        createdBy: options.createdBy,
      })
    } catch (error: unknown) {
      worktreeWait?.dispose()
      return await this.deps.groups.failCreation(sessionId, handle, error)
    }
    if (worktree === undefined) return summary
    if (worktreeWait === undefined) throw new Error('worktree watcher was not initialized')
    try {
      await worktreeWait.promise
    } catch (error: unknown) {
      throw new CommittedCreationError(String(started.agent.id), error)
    } finally {
      worktreeWait.dispose()
    }
    return hubAgentSummaryOf(
      started.agent,
      this.deps.relations,
      options.createdBy,
      this.deps.groups.inheritedWorkspaceIdOf(String(started.agent.id)),
    )
  }

  /** 将草稿的首条消息与配置交给新建的 adapter 会话；原空白 DSH 占位会话保持不变。 */
  async startDraftAdapterAgent(input: {
    readonly owner: SessionOwner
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
    const target = await this.deps.groups.resolveCreationTarget(input.owner)
    const sessionId = newSessionId(entry.adapter.id)
    const launchConfig = {
      mode: input.config.mode ?? null,
      ...(input.config.providerOptions === undefined
        ? {}
        : { providerOptions: input.config.providerOptions }),
    }
    let handle: HubHandle
    try {
      const initialCatalog = await validateAdapterLaunchConfigBeforeOpen(
        entry,
        target.cwd,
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
      handle = await this.publishAndBind({
        entry,
        target,
        sessionId,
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
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.forgeRequest === undefined ? {} : { forgeRequest: input.forgeRequest }),
      })
      handle.agent.followup(createUserMessage({ content: input.content, source: input.source }))
      return { sessionId: String(handle.agent.id) }
    } catch (error: unknown) {
      return await this.deps.groups.failCreation(sessionId, handle!, error)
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
    const target = await this.deps.groups.resolveCreationTarget(
      options.owner,
      options.callerSessionId,
    )
    const firstMessage = createUserMessage({
      content: [{ type: 'text', text: message }],
      source: { kind: 'user' },
    })
    let agent: Agent | undefined
    let worktreeWait: WorktreeWait | undefined
    const created = await this.deps.groups
      .createStartedNativeSession({
        target,
        ...(presetId === undefined ? {} : { agentPreset: presetId }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        prepare: async (createdAgent) => {
          agent = createdAgent
          if (selection !== undefined) createdAgent.model.select(selection)
          if (mode !== undefined && presets !== undefined) presets.set(createdAgent.session, mode)
          if (title !== undefined) applyNativeSessionTitle(this.ctx, createdAgent.session, title)
          if (options.worktree !== undefined) {
            await requestWorktree(this.ctx, createdAgent.session, options.worktree, options.signal)
            worktreeWait = watchWorktreeCreation(
              this.ctx,
              createdAgent.session,
              createdAgent,
              String(firstMessage.id),
              options.signal,
            )
          }
          await this.ctx.sessions.flush(createdAgent.session)
        },
        start: async () => {
          if (agent === undefined) throw new Error('created native session agent is unavailable')
          if (options.createdBy !== undefined) {
            await this.deps.relations.recordBirth(options.createdBy, String(agent.id))
          }
          agent.followup(firstMessage)
        },
      })
      .catch((error: unknown) => {
        worktreeWait?.dispose()
        throw error
      })
    if (agent === undefined) {
      worktreeWait?.dispose()
      throw new Error('created native session agent is unavailable: ' + String(created.sessionId))
    }
    if (worktreeWait !== undefined) {
      try {
        await worktreeWait.promise
      } catch (error: unknown) {
        throw new CommittedCreationError(String(created.sessionId), error)
      } finally {
        worktreeWait.dispose()
      }
    }
    const current = agent.model.current()
    const cwd =
      sessionDirectoryFrom(
        this.ctx.get('workingDirectory'),
        agent.session.header,
        agent.session.snapshotEvents(),
        agent.session,
      ) ?? target.cwd
    return {
      runtime: 'dsh',
      sessionId: String(created.sessionId),
      adapterId: null,
      parentSessionId: target.owner.kind === 'agent' ? target.owner.sessionId : null,
      workspaceId: target.workspaceId,
      status: agent.status,
      title: titleOfEvents(agent.session.snapshotEvents()),
      model: current?.model ?? null,
      cwd,
      createdBy: options.createdBy ?? null,
    }
  }

  /** 创建一个没有首条消息的 Hub Session；发送沿用普通 Session composer。 */
  async startBlankAgent(
    options: import('./session-lifecycle-support.ts').StartBlankHubAgentOptions,
  ): Promise<HubAgentSummary> {
    const entry = this.deps.adapters.require(options.adapterId)
    await this.deps.adapters.assertAvailable(entry)
    const config = options.config ?? { mode: null }
    const target = await this.deps.groups.resolveCreationTarget(
      options.owner,
      options.callerSessionId,
    )
    const sessionId = newSessionId(entry.adapter.id)
    try {
      const initialCatalog = await validateAdapterLaunchConfigBeforeOpen(
        entry,
        target.cwd,
        config,
        options.model,
        options.reasoningEffort,
        options.signal,
      )
      const presetId = await resolvePresetId(this.ctx, options.agentPreset)
      const handle = await this.publishAndBind({
        entry,
        target,
        sessionId,
        origin: { kind: 'create' },
        presetId,
        config,
        ...(initialCatalog === undefined ? {} : { initialCatalog }),
        requestedSelection: requestedSelectionOf(options),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      return await this.deps.publisher.completeStarted(handle.agent, {})
    } catch (error: unknown) {
      return await this.deps.groups.failCreation(sessionId, undefined, error)
    }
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
    const record = this.deps.relations.adapterSession(String(sourceId))
    const sourceRuntime = record === undefined ? undefined : sessionRuntimeOfRecord(record)
    if (sourceRuntime?.kind !== 'adapter') {
      throw new Error('fork source is not an Agent Hub Session: ' + String(sourceId))
    }
    if (sourceRuntime.adapterId !== entry.adapter.id)
      throw new Error('a fork must stay in the source harness adapter')
    const parentHandle = this.deps.relations.resumeHandleOf(String(sourceId))
    const boundary = latestTurnBoundary(events)
    if (boundary === undefined) throw new Error('session has no completed turn to fork from')
    const owner = options.owner ?? this.deps.groups.ownerOfSession(String(sourceId))
    if (owner === undefined) throw new Error('fork source has no owner')
    let target = await this.deps.groups.resolveCreationTarget(owner)
    if (options.owner === undefined) {
      const worktree = await this.deps.groups.inheritedWorktreeCwdOf(String(sourceId))
      if (worktree !== undefined) target = { ...target, cwd: worktree }
    }
    const childId = newSessionId(entry.adapter.id)
    const title = normalizeTitleOption(options.title)
    let handle: HubHandle | undefined
    try {
      const config = options.config ?? { mode: null }
      const initialCatalog = await validateAdapterLaunchConfigBeforeOpen(
        entry,
        target.cwd,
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
          cwd: target.cwd,
          ...(presetId === undefined ? {} : { agentPreset: presetId }),
        },
      })
      const revertMessageIds = revertableMessageIdsThrough(events, boundary)
      handle = await this.publishAndBind({
        entry,
        target,
        sessionId: childId,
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
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      await handle.agent.reloadRevertPoints()
      return await this.deps.publisher.completeStarted(handle.agent, {
        message: createUserMessage({
          content: [{ type: 'text', text: message }],
          source: { kind: 'user' },
        }),
        createdBy: options.createdBy,
      })
    } catch (error: unknown) {
      return await this.deps.groups.failCreation(childId, handle, error)
    }
  }

  /** DSH 原生 fork 命中 Hub Session：按 adapter fork 能力创建同 owner 的子 Hub Session。 */
  async forkFromNativeSession(request: SessionForkRequestLike): Promise<SessionForkValueLike> {
    const sourceId = request.sessionId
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
    const record = this.deps.relations.adapterSession(String(sourceId))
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
    const owner = this.deps.groups.ownerOfSession(String(sourceId))
    if (owner === undefined) throw new Error('fork source has no owner')
    let target = await this.deps.groups.resolveCreationTarget(owner)
    const inheritedWorktree = await this.deps.groups.inheritedWorktreeCwdOf(String(sourceId))
    if (inheritedWorktree !== undefined) target = { ...target, cwd: inheritedWorktree }
    const childId = newSessionId(entry.adapter.id)
    let handle: HubHandle | undefined
    try {
      const presetId = sourceHeader.agentPreset
      const data = await source.fork(childId, {
        at: SessionSeq(boundary),
        meta: {
          cwd: target.cwd,
          ...(presetId === undefined ? {} : { agentPreset: presetId }),
        },
      })
      const revertMessageIds = revertableMessageIdsThrough(events, boundary)
      handle = await this.publishAndBind({
        entry,
        target,
        sessionId: childId,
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
      return await this.deps.groups.failCreation(childId, handle, error)
    }
  }

  async revertAgent(sessionId: string, options: RevertHubAgentOptions): Promise<HubAgentSummary> {
    const id = brandString<SessionId>(sessionId)
    const { record } = requireManagedSession(this.deps.relations, sessionId)
    const adapterId = record.adapterId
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
    const owner = this.deps.groups.ownerOfSession(sessionId)
    if (owner === undefined) throw new Error('revert source has no owner')
    let target = await this.deps.groups.resolveCreationTarget(owner)
    const inheritedWorktree = await this.deps.groups.inheritedWorktreeCwdOf(sessionId)
    if (inheritedWorktree !== undefined) target = { ...target, cwd: inheritedWorktree }
    const childId = newSessionId(adapterId)
    const parentHandle = this.deps.relations.resumeHandleOf(sessionId)
    const adapterConfig = this.deps.relations.adapterConfigOf(sessionId)
    const title = titleOfEvents(events)
    const header = sourceHeader
    const data = await source.fork(childId, {
      at: SessionSeq(boundary),
      meta: {
        cwd: target.cwd,
        ...(header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset }),
      },
    })
    let handle: HubHandle | undefined
    try {
      const revertMessageIds = revertableMessageIdsThrough(events, boundary)
      handle = await this.publishAndBind({
        entry,
        target,
        sessionId: childId,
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
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      await handle.agent.reloadRevertPoints()
      handle.agent.inbox.clear()
      return await this.deps.publisher.completeStarted(handle.agent, {
        createdBy: options.createdBy,
      })
    } catch (error: unknown) {
      return await this.deps.groups.failCreation(childId, handle, error)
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
    const target = await this.deps.groups.resolveCreationTarget(
      options.owner,
      options.callerSessionId,
    )
    const initialCatalog = await validateAdapterLaunchConfigBeforeOpen(
      entry,
      target.cwd,
      config,
      options.model,
      options.reasoningEffort,
      options.signal,
    )
    const history = await entry.adapter.readHistory(persistence)
    const sessionId = newSessionId(entry.adapter.id)
    let handle: HubHandle | undefined
    try {
      const presetId = await resolvePresetId(this.ctx, options.agentPreset)
      const seed = buildHistorySeed(history, {})
      const header: SessionHeader = {
        version: SESSION_FORMAT_VERSION,
        id: sessionId,
        createdAt: seed[0]?.time ?? Date.now(),
        cwd: target.cwd,
        isSeeded: false,
        ...(presetId === undefined ? {} : { agentPreset: presetId }),
      }
      validateSessionLog(header, seed)
      const signalOptions: SessionDataCreateOptions =
        options.signal === undefined ? {} : { signal: options.signal }
      const data = await this.ctx.sessionData.create(header, { ...signalOptions, seed })
      handle = await this.publishAndBind({
        entry,
        target,
        sessionId,
        origin: { kind: 'import' },
        presetId,
        config,
        ...(initialCatalog === undefined ? {} : { initialCatalog }),
        requestedSelection: requestedSelectionOf(options),
        data,
        initialPersistence: persistence,
        title: normalizedTitle,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      return await this.deps.publisher.completeStarted(handle.agent, {
        createdBy: options.createdBy,
      })
    } catch (error: unknown) {
      return await this.deps.groups.failCreation(sessionId, handle, error)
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

  async createFromData(data: SessionData): Promise<AgentHandle> {
    await data.close().catch(() => undefined)
    throw new Error('Agent Hub Sessions must fork through hub_start_agent with fork=true')
  }

  private async restoreSessionValidated(
    params: RestoreParams,
    target: RestoreTarget,
  ): Promise<AgentHandle> {
    return await this.deps.publisher.publish({
      mode: 'resume',
      launchOrigin: target.launchOrigin,
      sessionId: params.sessionId,
      adapter: target.entry.adapter,
      adapterInfo: target.entry.info,
      providerId: harnessProviderId(target.entry.adapter.id),
      ...(params.agentOptions === undefined ? {} : { baseOptions: params.agentOptions }),
      ...(params.setup === undefined ? {} : { setup: params.setup }),
      ...(params.signal === undefined ? {} : { signal: params.signal }),
    })
  }

  /** 恢复入口共用的身份、能力、模型路由与 adapter 记录校验。 */
  private async validateRestoreTarget(
    sessionId: string,
    events: readonly SessionEvent[],
    messages: RestoreMessages,
  ): Promise<RestoreTarget> {
    const record = this.deps.relations.adapterSession(sessionId)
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
      record.origin.kind === 'new' && !hasResumeHandle && !hasStep
        ? { kind: 'create' }
        : { kind: 'resume' }
    validateOriginCapabilities(entry.info, launchOrigin)
    const selection = recordedSelection(events)
    if (selection === undefined) throw new Error(messages.missingSelection)
    if (selection.provider !== harnessProviderId(entry.adapter.id)) {
      throw new Error('session model provider does not match the harness adapter')
    }
    return { entry, launchOrigin }
  }

  private async restoreSession(params: RestoreParams): Promise<AgentHandle> {
    const target = await this.validateRestoreTarget(
      params.sessionId,
      params.events,
      params.messages,
    )
    return await this.restoreSessionValidated(params, target)
  }
}
