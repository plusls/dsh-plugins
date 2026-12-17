/** Hub Session 生命周期：创建、恢复、fork、revert、导入与 live Agent 句柄管理。 */

import { brandString } from '@deepseek-ai/dsh-brand'
import { randomUUID } from 'node:crypto'
import type {
  AgentHandle,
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
import { isSessionControllerLike, type SessionForkRequestLike, type SessionForkValueLike, type PresetServiceLike, type WorkspaceLike } from './ambient.ts'
import { CheckoutSessions } from './checkout-sessions.ts'
import { runCheckoutBootstrap } from './checkout-bootstrap.ts'
import {
  HUB_SESSION_PREFIX,
  harnessProviderId,
  type HarnessAdapter,
  type HarnessCatalogInfo,
  type HarnessConfigChanges,
  type HarnessConfigState,
  type HarnessLaunchOrigin,
  type HarnessListSessionsRequest,
  type HarnessSessionSummary,
} from '../shared/contract.ts'
import { buildHistorySeed } from './import.ts'
import { LiveAgentPublisher } from './live-agent-publisher.ts'
import {
  validateLaunchConfig,
  validateListSessionsRequest,
  validatePersistence,
  validateSessionSummaries,
} from './models.ts'
import { appendForgeWorktreeRequest, checkpointsOf, pendingForgeWorktreeRequestOf } from './records.ts'
import type { CheckoutRecord } from '../shared/schema/storage.ts'
import type { HubAgent } from './agent.ts'
import type { HubAgentSummary, HubSessionAdapter, HubSessionState } from '../shared/schema/hub.ts'
import { readStoredSession } from './session-snapshot.ts'
import { sessionDirectoryFrom } from './session-directory.ts'
import { SessionOperations } from './session-operations.ts'
import type { ActivityEntry, HubSendMessageResult, HubSessionToolView } from './tool-views.ts'
import {
  canonicalExistingDirectory,
  hubAgentSummaryOf,
  latestTurnBoundary,
  newSessionId,
  normalizeTitleOption,
  recordedSelection,
  requireCapability,
  requireMessage,
  requireSessionCheckout,
  sessionCreatedAt,
  requestedSelectionOf,
  validateOriginCapabilities,
  type DescribeHubCatalogOptions,
  type ConfigureHubAgentOptions,
  type HubHandle,
  type ImportHubSessionOptions,
  type ListHubAgentsOptions,
  type ListHubAgentsResult,
  type QueryHubActivityOptions,
  type ReplaceBlankRuntimeOptions,
  type RevertHubAgentOptions,
  type SendHubMessageOptions,
  type SessionLifecycleDeps,
  type StartBlankHubAgentOptions,
  type StartHubAgentOptions,
} from './session-lifecycle-support.ts'
import type { PendingCheckoutRecord } from './pending-checkouts.ts'

export { canonicalExistingDirectory }
export type {
  DescribeHubCatalogOptions,
  ConfigureHubAgentOptions,
  ImportHubSessionOptions,
  ListHubAgentsOptions,
  ListHubAgentsResult,
  ReplaceBlankRuntimeOptions,
  QueryHubActivityOptions,
  RequestedSelection,
  RevertHubAgentOptions,
  SendHubMessageOptions,
  SessionLifecycleDeps,
  StartBlankHubAgentOptions,
  StartHubAgentOptions,
} from './session-lifecycle-support.ts'

type PendingReplacementTarget =
  | { readonly kind: 'hub'; readonly sessionId: SessionId; readonly handle: HubHandle }
  | { readonly kind: 'native'; readonly sessionId: SessionId }

export class SessionLifecycle {
  private readonly publisher: LiveAgentPublisher
  private readonly checkoutSessions: CheckoutSessions
  private readonly operations: SessionOperations

  constructor(private readonly deps: SessionLifecycleDeps) {
    this.checkoutSessions = new CheckoutSessions({
      ctx: deps.ctx,
      relations: deps.relations,
      createCheckout: deps.createCheckout,
    })
    this.publisher = new LiveAgentPublisher({
      ctx: deps.ctx,
      adapters: deps.adapters,
      relations: deps.relations,
      ensureCheckout: deps.ensureCheckout,
      emitAgentsChanged: deps.emitAgentsChanged,
      attachSessionToCheckout: (checkout, sessionId) => this.checkoutSessions.attachSessionToCheckout(checkout, sessionId),
    })
    this.operations = new SessionOperations({
      ctx: deps.ctx,
      adapters: deps.adapters,
      relations: deps.relations,
      publisher: this.publisher,
      checkoutSessions: this.checkoutSessions,
      emitAgentsChanged: deps.emitAgentsChanged,
      resume: async (sessionId, signal) => {
        await this.resumeFromRegistry({
          resumeSessionId: sessionId,
          ...signal === undefined ? {} : { signal },
        })
      },
    })
  }

  listUnboundAdapterSessions(): HubSessionAdapter[] {
    return this.publisher.listUnboundAdapterSessions()
  }

  private get ctx(): Context {
    return this.deps.ctx
  }

  private presets(): PresetServiceLike | undefined {
    return this.ctx.get('agentPresets')
  }

  hubAgent(sessionId: SessionId): HubAgent | undefined {
    return this.publisher.hubAgent(sessionId)
  }

  listAgents(): HubAgentSummary[] {
    return this.operations.listAgents()
  }

  listAgentViews(options: ListHubAgentsOptions = {}): Promise<ListHubAgentsResult> {
    return this.operations.listAgentViews(options)
  }

  getSessionToolView(sessionId: string): Promise<HubSessionToolView> {
    return this.operations.getSessionToolView(sessionId)
  }

  getSessionActivity(
    sessionId: string,
    options: QueryHubActivityOptions = {},
  ): Promise<{ readonly sessionId: string; readonly entries: readonly ActivityEntry[] }> {
    return this.operations.getSessionActivity(sessionId, options)
  }

  configureAgentTool(options: ConfigureHubAgentOptions): Promise<HubSessionToolView> {
    return this.operations.configureAgentTool(options)
  }

  sendAgentMessage(options: SendHubMessageOptions): Promise<HubSendMessageResult> {
    return this.operations.sendAgentMessage(options)
  }

  describeCatalog(options: DescribeHubCatalogOptions): Promise<HarnessCatalogInfo> {
    return this.operations.describeCatalog(options)
  }

  configureAgent(sessionId: string, changes: HarnessConfigChanges): Promise<HarnessConfigState> {
    return this.operations.configureAgent(sessionId, changes)
  }

  getSessionState(sessionId: string): Promise<HubSessionState> {
    return this.operations.getSessionState(sessionId)
  }

  selectModel(sessionId: string, selection: { model: string; reasoningEffort?: string }): Promise<HubSessionState> {
    return this.operations.selectModel(sessionId, selection)
  }

  createCheckoutSession(checkoutId: string): Promise<{ readonly sessionId: string }> {
    return this.checkoutSessions.createCheckoutSession(checkoutId)
  }

  /** 在指定 Checkout 中创建或复用 blank Hub Session；发送沿用普通 Session composer。 */
  async startAgent(options: StartHubAgentOptions): Promise<HubAgentSummary> {
    const entry = this.deps.adapters.require(options.adapterId)
    await this.deps.adapters.assertAvailable(entry)
    const config = options.config === undefined ? undefined : validateLaunchConfig(options.config)
    const message = requireMessage(options.message)
    const title = normalizeTitleOption(options.title)
    if (options.fork === true) return await this.forkAgent(options, entry, message)
    const checkout = await this.checkoutSessions.resolveCheckout(options, options.callerSessionId)
    const headerCwd = this.checkoutSessions.sessionHeaderCwdForCheckout(checkout.record)
    const sessionId = newSessionId(entry.adapter.id)
    let handle: HubHandle | undefined
    try {
      const presetId = await this.resolvePresetId(options.agentPreset)
      handle = await this.publisher.publishCreated({
        entry,
        binding: { kind: 'checkout', checkoutId: checkout.record.id },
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
      return await this.publisher.completeStarted(handle.agent, { message, createdBy: options.createdBy })
    } catch (error: unknown) {
      return await this.checkoutSessions.failCreation(checkout, sessionId, handle, error)
    }
  }

  /** 创建一个没有首条消息的 Hub Session；发送沿用普通 Session composer。 */
  async startBlankAgent(options: StartBlankHubAgentOptions): Promise<HubAgentSummary> {
    const entry = this.deps.adapters.require(options.adapterId)
    await this.deps.adapters.assertAvailable(entry)
    const config = options.config === undefined ? undefined : validateLaunchConfig(options.config)
    const checkout = await this.checkoutSessions.requireUsableCheckout(options.checkoutId)
    if (options.reuseBlank === true) {
      const reusable = await this.reusableBlankHubSession(checkout, entry.adapter.id, options.signal)
      if (reusable !== undefined) return reusable
    }
    const sessionId = newSessionId(entry.adapter.id)
    let handle: HubHandle | undefined
    try {
      const headerCwd = this.checkoutSessions.sessionHeaderCwdForCheckout(checkout)
      const presetId = await this.resolvePresetId(options.agentPreset)
      handle = await this.publisher.publishCreated({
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
      return await this.publisher.completeStarted(handle.agent, {})
    } catch (error: unknown) {
      return await this.checkoutSessions.failCreation({ record: checkout, created: false }, sessionId, handle, error)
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
      const live = this.hubAgent(id)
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

  /**
   * 首条消息之前切换 Checkout 中 blank Session 的运行时；原生与 Hub blank 可以互相切换。
   * 旧 Session 解除 Checkout 归属并归档，旧 Hub Session 的 live Agent 同时释放，两个 Session 不会同时成为可见成员。
   */
  async replaceBlankRuntime(options: ReplaceBlankRuntimeOptions): Promise<{ readonly sessionId: string }> {
    const oldId = brandString<SessionId>(options.sessionId)
    const relations = this.deps.relations
    const checkout = relations.checkoutOfSession(options.sessionId)
    const pending = checkout === undefined ? this.deps.pendingCheckouts.get(options.sessionId) : undefined
    if (checkout === undefined && pending === undefined) {
      throw new Error('session has no checkout binding or pending checkout: ' + options.sessionId)
    }
    if (checkout?.archived === true) throw new Error('checkout is archived: ' + checkout.id)
    const { data, events } = await readStoredSession(this.ctx, oldId)
    const header = data.header
    if (header.origin === 'subagent' || header.origin === 'side') {
      throw new TypeError('only a main Session can switch runtime')
    }
    if (events.some(event => event.type === 'turn/start')) {
      throw new TypeError('runtime is fixed once a Session has started a turn')
    }
    if (checkout === undefined) {
      if (pending === undefined) throw new Error('session has no pending checkout: ' + options.sessionId)
      return await this.replacePendingBlankRuntime(oldId, pending, options, events)
    }
    const current = sessionDirectoryFrom(this.ctx.get('workingDirectory'), header, events, this.ctx.sessions.get(oldId))
    if (current === undefined) throw new TypeError('session has no working directory: ' + options.sessionId)
    const oldIsHub = options.sessionId.startsWith(HUB_SESSION_PREFIX)
    const target = await this.replaceBlankTarget(oldId, checkout, oldIsHub, options, current)
    if (target === undefined) return { sessionId: options.sessionId }
    const oldState = relations.sessionStateSnapshot(options.sessionId)
    try {
      await relations.unbindSessionCheckout(options.sessionId)
      await this.archiveReplacedSession(oldId)
    } catch (error: unknown) {
      const errors: unknown[] = [error]
      try {
        if (oldState !== undefined) await relations.restoreSessionState(options.sessionId, oldState)
      } catch (bindingError: unknown) {
        errors.push(bindingError)
      }
      try {
        if (target.createdFresh) {
          if (target.kind === 'hub') await this.discardHubSession(target.sessionId)
          else await this.discardNativeSession(target.sessionId)
        }
      } catch (cleanupError: unknown) {
        errors.push(cleanupError)
      }
      if (errors.length === 1) throw error
      throw new AggregateError(errors, 'runtime replacement failed and cleanup also failed', { cause: error })
    }
    if (oldIsHub) await this.disposeHubHandle(oldId)
    return { sessionId: String(target.sessionId) }
  }

  private async replacePendingBlankRuntime(
    oldId: SessionId,
    pending: PendingCheckoutRecord,
    options: ReplaceBlankRuntimeOptions,
    events: readonly SessionEvent[],
  ): Promise<{ readonly sessionId: string }> {
    const registry = this.ctx.get('workspaceRegistry')
    const workspace = registry?.list().find(candidate => candidate.id === pending.workspaceId)
    if (workspace === undefined) throw new TypeError('unknown workspace ' + pending.workspaceId)
    await canonicalExistingDirectory(workspace.path)
    const oldIsHub = String(oldId).startsWith(HUB_SESSION_PREFIX)
    const currentAdapterId = oldIsHub ? this.hubAgent(oldId)?.adapterId : undefined
    if (oldIsHub && currentAdapterId === undefined) throw new Error('pending Hub Session is not live: ' + String(oldId))
    if (!oldIsHub && options.runtime.kind === 'native') return { sessionId: options.sessionId }
    if (oldIsHub && options.runtime.kind === 'hub' && options.runtime.adapterId === currentAdapterId) {
      return { sessionId: options.sessionId }
    }
    const target: PendingReplacementTarget = options.runtime.kind === 'hub'
      ? { kind: 'hub', ...(await this.createPendingBlankHubSession(workspace, options.runtime, options.signal)) }
      : { kind: 'native', sessionId: await this.createPendingNativeSession(workspace.id) }
    const migratedPending = this.deps.pendingCheckouts.get(options.sessionId)
    if (migratedPending === undefined) {
      await this.cleanupPendingReplacement(target)
      throw new Error('pending checkout state disappeared during runtime switch: ' + options.sessionId)
    }
    try {
      const request = pendingForgeWorktreeRequestOf(events)
      if (request !== undefined) {
        const targetSession = this.ctx.sessions.get(target.sessionId)
        if (targetSession === undefined) throw new Error('replacement session is not live: ' + String(target.sessionId))
        appendForgeWorktreeRequest(targetSession, request)
        await this.ctx.sessions.flush(targetSession)
      }
      this.deps.pendingCheckouts.delete(options.sessionId)
      this.deps.pendingCheckouts.set(String(target.sessionId), migratedPending)
      await this.archiveReplacedSession(oldId)
    } catch (error: unknown) {
      this.deps.pendingCheckouts.delete(String(target.sessionId))
      this.deps.pendingCheckouts.set(options.sessionId, migratedPending)
      const errors: unknown[] = [error]
      try {
        await this.cleanupPendingReplacement(target)
      } catch (cleanupError: unknown) {
        errors.push(cleanupError)
      }
      if (errors.length === 1) throw error
      throw new AggregateError(errors, 'runtime replacement failed and cleanup also failed', { cause: error })
    }
    if (oldIsHub) await this.disposeHubHandle(oldId)
    return { sessionId: String(target.sessionId) }
  }

  private async createPendingBlankHubSession(
    workspace: WorkspaceLike,
    runtime: Extract<ReplaceBlankRuntimeOptions['runtime'], { kind: 'hub' }>,
    signal?: AbortSignal,
  ): Promise<{ readonly sessionId: SessionId; readonly handle: HubHandle }> {
    const entry = this.deps.adapters.require(runtime.adapterId)
    await this.deps.adapters.assertAvailable(entry)
    const config = runtime.config === undefined ? undefined : validateLaunchConfig(runtime.config)
    const sessionId = newSessionId(entry.adapter.id)
    let handle: HubHandle | undefined
    try {
      const presetId = await this.resolvePresetId(runtime.agentPreset)
      handle = await this.publisher.publishCreated({
        entry,
        binding: { kind: 'pending' },
        sessionId,
        cwd: workspace.path,
        workingDirectory: workspace.path,
        origin: { kind: 'create' },
        presetId,
        config,
        requestedSelection: requestedSelectionOf(runtime),
        signal,
      })
      await workspace.attachSession(handle.agent.id)
      return { sessionId: brandString<SessionId>(String(handle.agent.id)), handle }
    } catch (error: unknown) {
      const errors: unknown[] = [error]
      if (handle !== undefined) {
        try {
          await handle.dispose()
        } catch (cleanupError: unknown) {
          errors.push(cleanupError)
        }
      }
      try {
        await this.checkoutSessions.archiveFailedSession(sessionId)
      } catch (cleanupError: unknown) {
        errors.push(cleanupError)
      }
      if (errors.length === 1) throw error
      throw new AggregateError(errors, 'pending Hub Session creation failed and cleanup also failed', { cause: error })
    }
  }

  /** 在项目 Workspace 下创建尚未绑定 Checkout 的原生 blank Session。 */
  async createPendingNativeSession(workspaceId: string): Promise<SessionId> {
    const controller: unknown = this.ctx.get('sessionController')
    if (!isSessionControllerLike(controller)) throw new TypeError('Host Session controller is unavailable')
    const requestedId = brandString<SessionId>('session-' + randomUUID())
    const created = await controller.create({ sessionId: requestedId, workspaceId })
    return brandString<SessionId>(String(created.sessionId))
  }

  private async cleanupPendingReplacement(target: PendingReplacementTarget): Promise<void> {
    const errors: unknown[] = []
    try {
      await this.archiveReplacedSession(target.sessionId)
    } catch (error: unknown) {
      errors.push(error)
    }
    if (target.kind === 'hub') {
      try {
        await target.handle.dispose()
      } catch (error: unknown) {
        errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'failed to clean up replacement session')
  }

  /** 生成替换目标；当前运行时已与目标一致时返回 undefined。 */
  private async replaceBlankTarget(
    oldId: SessionId,
    checkout: CheckoutRecord,
    oldIsHub: boolean,
    options: ReplaceBlankRuntimeOptions,
    currentDirectory: string,
  ): Promise<{ readonly kind: 'native' | 'hub'; readonly sessionId: SessionId; readonly createdFresh: boolean } | undefined> {
    const runtime = options.runtime
    if (!oldIsHub) {
      if (runtime.kind === 'native') return undefined
      return {
        kind: 'hub',
        sessionId: await this.createBlankHubSession(checkout.id, runtime, currentDirectory, options.signal),
        createdFresh: true,
      }
    }
    const currentRecord = this.deps.relations.sessionRecord(String(oldId))
    const currentAdapterId = currentRecord?.adapter_id ?? this.hubAgent(oldId)?.adapterId
    if (currentAdapterId === undefined || currentAdapterId === null) throw new Error('Hub Session has no adapter record: ' + String(oldId))
    if (runtime.kind === 'native') {
      const created = await this.checkoutSessions.createNativeCheckoutSession(checkout.id, true, currentDirectory)
      return { kind: 'native', sessionId: created.sessionId, createdFresh: created.createdFresh }
    }
    if (runtime.adapterId === currentAdapterId) return undefined
    return {
      kind: 'hub',
      sessionId: await this.createBlankHubSession(checkout.id, runtime, currentDirectory, options.signal),
      createdFresh: true,
    }
  }

  private async createBlankHubSession(
    checkoutId: string,
    runtime: Extract<ReplaceBlankRuntimeOptions['runtime'], { kind: 'hub' }>,
    workingDirectory: string,
    signal?: AbortSignal,
  ): Promise<SessionId> {
    const created = await this.startBlankAgent({
      checkoutId,
      adapterId: runtime.adapterId,
      workingDirectory,
      ...runtime.model === undefined ? {} : { model: runtime.model },
      ...runtime.reasoningEffort === undefined ? {} : { reasoningEffort: runtime.reasoningEffort },
      ...runtime.agentPreset === undefined ? {} : { agentPreset: runtime.agentPreset },
      ...runtime.config === undefined ? {} : { config: runtime.config },
      ...signal === undefined ? {} : { signal },
    })
    return brandString<SessionId>(created.sessionId)
  }

  /** 旧 blank 必须离开可见列表；归档失败时调用方会恢复 Checkout binding 并丢弃新目标 Session。 */
  private async archiveReplacedSession(sessionId: SessionId): Promise<void> {
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined) throw new Error('workspace registry is unavailable; cannot archive the replaced session')
    await registry.archiveSession(sessionId)
  }

  /** 丢弃替换失败时刚创建的 Hub Session：解除归属、归档并释放 live Agent。 */
  private async discardHubSession(sessionId: SessionId): Promise<void> {
    const errors: unknown[] = []
    try {
      await this.deps.relations.unbindSessionCheckout(String(sessionId))
    } catch (error: unknown) {
      errors.push(error)
    }
    try {
      await this.archiveReplacedSession(sessionId)
    } catch (error: unknown) {
      errors.push(error)
    }
    const handle = this.publisher.handleOf(sessionId)
    if (handle !== undefined) {
      try {
        await handle.dispose()
      } catch (error: unknown) {
        errors.push(error)
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'failed to discard the replacement Hub Session')
  }

  /** 丢弃替换失败时刚创建的原生 Session：解除归属并归档。 */
  private async discardNativeSession(sessionId: SessionId): Promise<void> {
    const errors: unknown[] = []
    try {
      await this.deps.relations.unbindSessionCheckout(String(sessionId))
    } catch (error: unknown) {
      errors.push(error)
    }
    try {
      await this.archiveReplacedSession(sessionId)
    } catch (error: unknown) {
      errors.push(error)
    }
    if (errors.length > 0) throw new AggregateError(errors, 'failed to discard the replacement native Session')
  }

  /** 替换成功后释放旧 Hub Session 的 live Agent；失败只告警，因为归档已提交。 */
  private async disposeHubHandle(sessionId: SessionId): Promise<void> {
    const handle = this.publisher.handleOf(sessionId)
    if (handle === undefined) return
    try {
      await handle.dispose()
    } catch (error: unknown) {
      this.ctx.logger.warn('agentHub: failed to dispose replaced Hub Session ' + String(sessionId) + ': '
        + (error instanceof Error ? error.message : String(error)))
    }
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
    const checkout = await this.checkoutSessions.resolveCheckout(options, options.callerSessionId)
    const headerCwd = this.checkoutSessions.sessionHeaderCwdForCheckout(checkout.record)
    const childId = newSessionId(entry.adapter.id)
    const title = normalizeTitleOption(options.title)
    let handle: HubHandle | undefined
    try {
      const presetId = options.agentPreset === undefined
        ? source.header.agentPreset
        : await this.resolvePresetId(options.agentPreset)
      const data = await source.fork(childId, {
        at: SessionSeq(boundary),
        meta: {
          cwd: headerCwd,
          ...presetId === undefined ? {} : { agentPreset: presetId },
        },
      })
      const config = options.config === undefined ? undefined : validateLaunchConfig(options.config)
      handle = await this.publisher.publishCreated({
        entry,
        binding: { kind: 'checkout', checkoutId: checkout.record.id },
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
      return await this.publisher.completeStarted(handle.agent, { message, createdBy: options.createdBy })
    } catch (error: unknown) {
      return await this.checkoutSessions.failCreation(checkout, childId, handle, error)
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
    const checkout = await this.checkoutSessions.resolveCheckout({}, String(sourceId))
    const headerCwd = this.checkoutSessions.sessionHeaderCwdForCheckout(checkout.record)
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
      handle = await this.publisher.publishCreated({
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
      return { sessionId: childId }
    } catch (error: unknown) {
      return await this.checkoutSessions.failCreation(checkout, childId, handle, error)
    }
  }

  /** 普通 Session 被 DSH 原生 fork 后绑定到源 Session 相同的 Checkout。 */
  async bindForkedSession(sourceSessionId: string, childSessionId: string): Promise<void> {
    const checkout = this.deps.relations.checkoutOfSession(sourceSessionId)
    if (checkout === undefined) return
    await this.deps.relations.bindSessionCheckout(childSessionId, checkout.id, await sessionCreatedAt(this.ctx, brandString<SessionId>(childSessionId)))
    await this.checkoutSessions.attachSessionToCheckout(checkout, brandString<SessionId>(childSessionId))
    this.ctx.emit('agent-hub/state-changed')
  }

  async revertAgent(sessionId: string, options: RevertHubAgentOptions = {}): Promise<HubAgentSummary> {
    const id = brandString<SessionId>(sessionId)
    const { data: source, events } = await readStoredSession(this.ctx, id, options.signal)
    const record = this.deps.relations.sessionRecord(sessionId)
    if (record === undefined || record.adapter_id === null) {
      throw new Error('not an Agent Hub session: ' + sessionId)
    }
    const entry = this.deps.adapters.require(record.adapter_id)
    requireCapability(entry.info, 'revertConversation', 'conversation revert')
    await this.deps.adapters.assertAvailable(entry)
    const checkpoints = checkpointsOf(events)
    const checkpoint = options.atSeq === undefined
      ? checkpoints.at(-1)
      : checkpoints.find(candidate => candidate.eventSeq === options.atSeq)
    if (checkpoint === undefined) throw new Error('session has no revert checkpoint at the requested event')
    this.validateBoundary(checkpoint.eventSeq, events.length)
    if (recordedSelection(events) === undefined) throw new Error('session has no recorded model selection')
    const checkout = await this.checkoutSessions.requireUsableCheckout(requireSessionCheckout(this.deps.relations, sessionId).id)
    const headerCwd = this.checkoutSessions.sessionHeaderCwdForCheckout(checkout)
    const childId = newSessionId(record.adapter_id)
    const parentHandle = this.deps.relations.resumeHandleOf(sessionId)
    const header = source.header
    const data = await source.fork(childId, {
      at: SessionSeq(checkpoint.eventSeq),
      meta: { cwd: headerCwd, ...header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset } },
    })
    let handle: HubHandle | undefined
    try {
      handle = await this.publisher.publishCreated({
        entry,
        binding: { kind: 'checkout', checkoutId: checkout.id },
        sessionId: childId,
        cwd: headerCwd,
        workingDirectory: checkout.path,
        origin: { kind: 'revert', parentSessionId: sessionId, token: checkpoint.token },
        presetId: header.agentPreset,
        config: undefined,
        data,
        ...parentHandle === undefined ? {} : { initialPersistence: parentHandle },
        signal: options.signal,
      })
      return await this.publisher.completeStarted(handle.agent, { createdBy: options.createdBy })
    } catch (error: unknown) {
      return await this.checkoutSessions.failCreation({ record: checkout, created: false }, childId, handle, error)
    }
  }

  private validateBoundary(boundary: number, eventCount: number): void {
    if (!Number.isSafeInteger(boundary) || boundary < 0 || boundary >= eventCount) {
      throw new TypeError('checkpoint event sequence is not in the source Session')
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
    const checkout = await this.checkoutSessions.resolveCheckout(options, options.callerSessionId)
    const headerCwd = this.checkoutSessions.sessionHeaderCwdForCheckout(checkout.record)
    const sessionId = newSessionId(entry.adapter.id)
    let handle: HubHandle | undefined
    try {
      const presetId = await this.resolvePresetId(options.agentPreset)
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
      handle = await this.publisher.publishCreated({
        entry,
        binding: { kind: 'checkout', checkoutId: checkout.record.id },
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
      return await this.publisher.completeStarted(handle.agent, { createdBy: options.createdBy })
    } catch (error: unknown) {
      return await this.checkoutSessions.failCreation(checkout, sessionId, handle, error)
    }
  }

  private async resolvePresetId(requested: string | undefined): Promise<string | undefined> {
    const presets = this.presets()
    return presets === undefined ? requested : (await presets.resolve(requested)).id
  }

  async resumeFromRegistry(options: ResumeAgentOptions): Promise<AgentHandle> {
    const sessionId = options.resumeSessionId
    if (this.ctx.agents.get(sessionId) !== undefined) {
      throw new Error('Agent Hub Session ' + String(sessionId) + ' is already running')
    }
    const stored = await readStoredSession(this.ctx, sessionId, options.signal)
    const events = stored.events
    const record = this.deps.relations.sessionRecord(String(sessionId))
    if (record === undefined || record.adapter_id === null || record.adapter_type === null) {
      throw new Error('session has no Agent Hub record: ' + String(sessionId))
    }
    const entry = this.deps.adapters.require(record.adapter_id)
    if (entry.adapter.type !== record.adapter_type) {
      throw new Error('session adapter type does not match adapter ' + entry.adapter.id)
    }
    await this.deps.adapters.assertAvailable(entry)
    const origin: HarnessLaunchOrigin = { kind: 'resume' }
    validateOriginCapabilities(entry.info, origin)
    const selection = recordedSelection(events)
    if (selection === undefined) throw new Error('session has no recorded model selection')
    if (selection.provider !== harnessProviderId(entry.adapter.id)) {
      throw new Error('session model provider does not match the harness adapter')
    }
    const checkout = requireSessionCheckout(this.deps.relations, String(sessionId))
    return await this.publisher.publish({
      mode: 'resume',
      sessionId,
      adapter: entry.adapter,
      adapterInfo: entry.info,
      providerId: harnessProviderId(entry.adapter.id),
      binding: { kind: 'checkout', checkoutId: checkout.id },
      origin,
      ...options.agentOptions === undefined ? {} : { baseOptions: options.agentOptions },
      ...options.setup === undefined ? {} : { setup: options.setup },
      ...options.signal === undefined ? {} : { signal: options.signal },
    })
  }

  async createFromData(data: SessionData, options: CreateAgentFromDataOptions): Promise<AgentHandle> {
    const events = await data.readEvents()
    const childId = String(data.header.id)
    const record = this.deps.relations.sessionRecord(childId)
    if (record === undefined || record.adapter_id === null || record.adapter_type === null) {
      throw new Error('Agent Hub session data has no session record')
    }
    const entry = this.deps.adapters.require(record.adapter_id)
    if (entry.adapter.type !== record.adapter_type) {
      throw new Error('session adapter type does not match adapter ' + entry.adapter.id)
    }
    await this.deps.adapters.assertAvailable(entry)
    if (options.mode === 'restore') {
      const origin: HarnessLaunchOrigin = { kind: 'resume' }
      validateOriginCapabilities(entry.info, origin)
      const selection = recordedSelection(events)
      if (selection === undefined) throw new Error('Agent Hub session has no recorded model selection')
      if (selection.provider !== harnessProviderId(entry.adapter.id)) {
        throw new Error('session model provider does not match the harness adapter')
      }
      const checkout = requireSessionCheckout(this.deps.relations, childId)
      return await this.publisher.publish({
        mode: 'resume',
        data,
        sessionId: data.header.id,
        adapter: entry.adapter,
        adapterInfo: entry.info,
        providerId: harnessProviderId(entry.adapter.id),
        binding: { kind: 'checkout', checkoutId: checkout.id },
        origin,
        ...options.agentOptions === undefined ? {} : { baseOptions: options.agentOptions },
        ...options.setup === undefined ? {} : { setup: options.setup },
        ...options.signal === undefined ? {} : { signal: options.signal },
      })
    }
    throw new Error('Agent Hub Sessions must fork through hub_start_agent with fork=true')
  }

  async bootstrapCheckoutBindings(): Promise<void> {
    await runCheckoutBootstrap({
      ctx: this.ctx,
      relations: this.deps.relations,
      createCheckout: this.deps.createCheckout,
    })
  }

  async releaseAdapter(adapter: HarnessAdapter): Promise<void> {
    await this.publisher.releaseAdapter(adapter)
  }

  async disposeAll(): Promise<void> {
    await this.publisher.disposeAll()
  }
}

export type { AdapterEntry }
