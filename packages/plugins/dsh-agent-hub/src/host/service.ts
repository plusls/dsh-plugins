/** Agent Hub 宿主服务：Cordis 门面，平级组合注册表、关系存储、发布器、Checkout、生命周期与工具。 */

import { Context, Service } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { canonicalClientTimeZone } from '@deepseek-ai/dsh-util-time'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { AttachmentAdmissionPart, ImageMediaType } from '@deepseek-ai/dsh-attachment/types'
import { HubRelations, hubDomainSpec, type CheckoutRecord, type HubDomain } from './relations.ts'
import { DraftCoordinator } from './draft-coordinator.ts'
import { registerHubTools } from './tools.ts'
import { registerHubHttp } from './host-http.ts'
import type {
  HarnessAdapter,
  HarnessCapabilities,
  HarnessCatalogInfo,
  HarnessConfigChanges,
  HarnessConfigState,
  HarnessListSessionsRequest,
  HarnessSessionSummary,
  HarnessSharedSkill,
  HarnessStatus,
} from '../shared/contract.ts'
import type { AgentHubService as AgentHubServiceContract } from './public-service.ts'
import { readSharedSkill } from './shared-skill.ts'
import { isFileUploadsLike, workspaceDirectoryOf, type WorkspaceRegistryLike } from './ambient.ts'
import {
  installHostAdapterCommandFilter,
  installRegistryBridge,
  installSessionForkBridge,
  installSessionPromptBridge,
} from './dsh-compat/index.ts'
import { AdapterRegistry, type AdapterView } from './adapter-registry.ts'
import { CheckoutManager, type CheckoutListFilter } from './checkout-manager.ts'
import { LiveAgentPublisher } from './live-agent-publisher.ts'
import { SessionLifecycle } from './session-lifecycle.ts'
import {
  SessionOperations,
  type AgentListFilter,
  type AgentSnapshot,
  type SessionSnapshot,
} from './session-operations.ts'
import { registerArchiveHooks } from './archive-hooks.ts'
import { isAdapterSessionRouting } from './session-identity.ts'
import { hasOpenForgeWorktreeRequest, openForgeWorktreeRequestOf } from './records.ts'
import { titleOfEvents } from './tool-views.ts'
import type { DraftPromptRequest, FileUploadsLike } from './ambient.ts'
import type { RegisteredAdapterInfo } from './models.ts'
import type {
  BeginDraftSessionTarget,
  HubActionOk,
  HubCheckoutArchivePreview,
  HubDraftSessionTarget,
  HubDraftSessionView,
  HubLiveAgentSummary,
  HubState,
} from '../shared/schema/hub.ts'
import type { SessionRuntimeTarget } from '../shared/schema/session-runtime.ts'
import type { DraftSessionRecord } from './draft-coordinator.ts'
import type {
  ConfigureHubAgentOptions,
  DescribeHubCatalogOptions,
  ImportHubSessionOptions,
  QueryHubActivityOptions,
  RevertHubAgentOptions,
  SendHubMessageOptions,
  StartBlankHubAgentOptions,
  StartHubAgentOptions,
} from './session-lifecycle-support.ts'
import type { ActivityEntry, HubSendMessageResult } from './tool-views.ts'

export type HubAgentSummary = import('../shared/schema/hub.ts').HubAgentSummary
export type HubSessionState = import('../shared/schema/hub.ts').HubSessionState
export type HubStateView = HubState
export type { RegisteredAdapterInfo }
export type {
  ConfigureHubAgentOptions,
  DescribeHubCatalogOptions,
  ImportHubSessionOptions,
  QueryHubActivityOptions,
  RevertHubAgentOptions,
  SendHubMessageOptions,
  StartBlankHubAgentOptions,
  StartHubAgentOptions,
} from './session-lifecycle-support.ts'
export type { ActivityEntry, HubSendDisposition, HubSendMessageResult } from './tool-views.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'agent-hub/adapters-changed': () => void
    'agent-hub/agents-changed': (sessionId: string) => void
    // 浏览器 SSE 在状态变化时通知所有页面重新拉取 HubState。
    'agent-hub/state-changed': () => void
    'agent-hub/timeline': (event: import('../shared/contract.ts').TimelineNotification) => void
  }
}

export class AgentHubService extends Service implements AgentHubServiceContract {
  static inject = [
    'agents',
    'sessions',
    'sessionData',
    'sessionPersistence',
    'sessionQuery',
    'workspaceRegistry',
    'systemPrompt',
    'tools',
    'storageDomain',
    'llm',
    'attachments',
    'commands',
    'userQuestions',
    'approval',
  ]

  private readonly host: { readonly ctx: Context }
  private readonly adapters: AdapterRegistry
  private readonly drafts = new DraftCoordinator()
  private restorePatches: (() => void) | undefined
  private relations: HubRelations | undefined
  private publisher: LiveAgentPublisher | undefined
  private checkouts: CheckoutManager | undefined
  private lifecycle: SessionLifecycle | undefined
  private operations: SessionOperations | undefined

  constructor(ctx: Context) {
    super(ctx, 'agentHub')
    this.host = { ctx }
    this.adapters = new AdapterRegistry(ctx)
  }

  protected async [Service.init](): Promise<void> {
    const domain: HubDomain = await this.host.ctx.storageDomain.open(hubDomainSpec)
    this.host.ctx.effect(
      () => async () => {
        await domain.close()
      },
      'agentHub.domain',
    )
    const relations = new HubRelations(domain)
    await relations.migrate()
    this.relations = relations
    let publisher: LiveAgentPublisher
    let lifecycle: SessionLifecycle | undefined
    const checkouts = new CheckoutManager({
      ctx: this.host.ctx,
      relations,
      drafts: this.drafts,
      findLiveHubAgent: (sessionId) => publisher.hubAgent(sessionId),
    })
    publisher = new LiveAgentPublisher({
      ctx: this.host.ctx,
      adapters: this.adapters,
      relations,
      checkouts,
    })
    lifecycle = new SessionLifecycle({
      ctx: this.host.ctx,
      adapters: this.adapters,
      relations,
      publisher,
      checkouts,
    })
    const operations = new SessionOperations({
      ctx: this.host.ctx,
      adapters: this.adapters,
      relations,
      publisher,
      checkouts,
      resume: async (sessionId, signal) => {
        await lifecycle.resumeFromRegistry({
          resumeSessionId: sessionId,
          ...(signal === undefined ? {} : { signal }),
        })
      },
    })
    this.publisher = publisher
    this.checkouts = checkouts
    this.lifecycle = lifecycle
    this.operations = operations
    const isAdapterSession = (sessionId: string): boolean =>
      isAdapterSessionRouting(relations, sessionId, {
        live: publisher.hubAgent(brandString<SessionId>(sessionId)) !== undefined,
      })
    // 启动恢复期间先缓存 turn/start 事件，待独占清理完成后补扫，避免漏建或抢占。
    const bufferedTurnStarts: Session[] = []
    let startupReady = false
    this.host.ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/start') return
      // HubAgent（adapter 会话）的草稿提交由 HubTurnDriver 在首轮前或 pre-step 后自行完成，
      // 这里只处理 DSH 原生会话的 turn/start。
      if (publisher.hubAgent(session.header.id) !== undefined) return
      // 存在未决 Forge 请求时，原生会话可能要到 pre-step 才建出工作树，延后到那里提交。
      if (hasOpenForgeWorktreeRequest(session.snapshotEvents())) return
      if (!startupReady) {
        bufferedTurnStarts.push(session)
        return
      }
      checkouts.handleTurnStart(session)
    })
    this.host.ctx.on('agent/pre-step', async (event, next) => {
      const decision = await next()
      if (decision.kind !== 'enter') return decision
      const agent: import('@deepseek-ai/dsh-agent').Agent | undefined = event.agent
      if (agent === undefined || publisher.hubAgent(agent.id) !== undefined) return decision
      const origin = agent.session.header.origin
      if (origin === 'subagent' || origin === 'side') return decision
      const sessionId = String(agent.id)
      if (relations.checkoutOfSession(sessionId) !== undefined) return decision
      if (hasOpenForgeWorktreeRequest(agent.session.snapshotEvents())) {
        if (checkouts.hasDraft(sessionId)) {
          throw new Error('Forge worktree request is still pending for ' + sessionId)
        }
        return decision
      }
      await checkouts.completeDraftOnTurnStart(sessionId, agent.session)
      return decision
    })
    this.host.ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (publisher.hubAgent(agent.id) !== undefined) return
      const sessionId = String(agent.id)
      const draft = checkouts?.draftSession(sessionId)
      if (
        draft === undefined ||
        draft.runtime.kind !== 'dsh' ||
        draft.target.kind !== 'existing-checkout'
      )
        return
      if (message.source.kind !== 'user') return
      if (hasOpenForgeWorktreeRequest(agent.session.snapshotEvents())) return
      // DSH 在 turn/start 后立即认领输入并组装首个请求，目录切换必须先完成，不能等 pre-step。
      try {
        void agent
          .runMaintenance(async () => {
            await checkouts?.completeDraftOnTurnStart(sessionId, agent.session)
          })
          .catch((error: unknown) => {
            this.host.ctx.logger.warn(
              'agentHub: failed to prepare native draft session ' +
                sessionId +
                ': ' +
                (error instanceof Error ? error.message : String(error)),
            )
          })
      } catch (error: unknown) {
        this.host.ctx.logger.warn(
          'agentHub: failed to schedule native draft preparation ' +
            sessionId +
            ': ' +
            (error instanceof Error ? error.message : String(error)),
        )
      }
    })
    // 先归档未提交残留并收编可信原生会话，再清理空组与孤立数据。
    await checkouts.bootstrapCheckoutBindings()
    await checkouts.cleanupStartupState()
    startupReady = true
    for (const session of bufferedTurnStarts) checkouts.handleTurnStart(session)
    bufferedTurnStarts.length = 0
    this.restorePatches = installRegistryBridge(this.host.ctx, {
      resume: async (options) => await lifecycle.resumeFromRegistry(options),
      createFromData: async (data) => await lifecycle.createFromData(data),
      isAdapterSession,
    })
    this.host.ctx.effect(
      () => () => {
        this.restorePatches?.()
      },
      'agentHub.registryPatches',
    )
    const emitStateChanged = (): void => {
      this.host.ctx.emit('agent-hub/state-changed')
    }
    this.host.ctx.on('agent-hub/adapters-changed', emitStateChanged)
    this.host.ctx.on('agent-hub/agents-changed', emitStateChanged)
    this.host.ctx.on('workspace/session-archived', ({ sessionId }) => {
      checkouts.takeDraftSession(String(sessionId))
      emitStateChanged()
    })
    this.host.ctx.on('workspace/session-unarchiving', emitStateChanged)
    this.host.ctx.inject(['sessionController'], (sessionCtx) => {
      sessionCtx.effect(() => {
        const restoreFork = installSessionForkBridge(sessionCtx, {
          forkHubSession: (request) => lifecycle.forkFromNativeSession(request),
          bindForkedSession: (sourceSessionId, childSessionId) =>
            checkouts.bindForkedSession(sourceSessionId, childSessionId),
          isAdapterSession,
        })
        const restorePrompt = installSessionPromptBridge(sessionCtx, {
          intercept: async (request, signal, principal) =>
            await this.handleDraftPrompt(request, signal, principal),
        })
        return () => {
          restorePrompt()
          restoreFork()
        }
      }, 'agentHub.sessionControllerBridges')
    })
    this.host.ctx.inject(['workspaceRegistry'], (scope) => {
      scope.effect(() => {
        const registry = scope.get('workspaceRegistry')
        if (registry === undefined) return () => undefined
        return checkouts.installArchiveBridge(registry)
      }, 'agentHub.workspaceArchiveBridge')
    })
    this.host.ctx.inject(['commands'], (scope) => {
      scope.effect(
        () =>
          installHostAdapterCommandFilter(scope, {
            isAdapterRuntime: (sessionId) =>
              isAdapterSession(sessionId) || this.drafts.get(sessionId)?.runtime.kind === 'adapter',
            ownsAdapterCommand: (sessionId, name) =>
              publisher.hubAgent(brandString<SessionId>(sessionId))?.ownsAdapterCommand(name) ===
              true,
          }),
        'agentHub.adapterCommandFilter',
      )
    })
    this.host.ctx.effect(
      () => async () => {
        await publisher.disposeAll()
      },
      'agentHub.lifecycle',
    )
    registerArchiveHooks({
      ctx: this.host.ctx,
      adapters: this.adapters,
      publisher,
      relations,
    })
    registerHubTools(this.host.ctx, this)
    registerHubHttp(this.host.ctx, this)
  }

  private requireRelations(): HubRelations {
    if (this.relations === undefined) throw new Error('agent hub storage is unavailable')
    return this.relations
  }

  private requireOperations(): SessionOperations {
    if (this.operations === undefined) throw new Error('agent hub is not initialized')
    return this.operations
  }

  private requireCheckouts(): CheckoutManager {
    if (this.checkouts === undefined) throw new Error('agent hub is not initialized')
    return this.checkouts
  }

  private requireLifecycle(): SessionLifecycle {
    if (this.lifecycle === undefined) throw new Error('agent hub is not initialized')
    return this.lifecycle
  }

  async registerAdapter(adapter: HarnessAdapter): Promise<() => Promise<void>> {
    const unregister = await this.adapters.register(adapter)
    let released: Promise<void> | undefined
    return () =>
      (released ??= (async () => {
        unregister()
        await this.publisher?.releaseAdapter(adapter)
        this.host.ctx.emit('agent-hub/state-changed')
      })())
  }

  listAdapters(): readonly HarnessAdapter[] {
    return this.adapters.list()
  }

  sharedSkill(): HarnessSharedSkill {
    return readSharedSkill()
  }

  adapterInfo(id: string): RegisteredAdapterInfo | undefined {
    return this.adapters.info(id)
  }

  adapterStatus(id: string): Promise<HarnessStatus> {
    return this.adapters.status(id)
  }

  refreshAdapterViews(): Promise<readonly AdapterView[]> {
    return this.adapters.refreshViews()
  }

  /** 主动刷新 adapter 状态缓存并返回最新状态。 */
  async refreshAdapters(): Promise<HubStateView> {
    await this.adapters.refreshViews()
    return await this.describe()
  }

  listAgents(): HubLiveAgentSummary[] {
    return this.requireOperations().listAgents()
  }

  listAgentSnapshots(options: AgentListFilter = {}): Promise<readonly AgentSnapshot[]> {
    return this.requireOperations().listAgentSnapshots(options)
  }

  describeCatalog(options: DescribeHubCatalogOptions): Promise<HarnessCatalogInfo> {
    return this.requireOperations().describeCatalog(options)
  }

  startAgent(options: StartHubAgentOptions): Promise<HubAgentSummary> {
    return this.requireLifecycle().startAgent(options)
  }

  startBlankAgent(options: StartBlankHubAgentOptions): Promise<HubAgentSummary> {
    return this.requireLifecycle().startBlankAgent(options)
  }

  configureAgent(sessionId: string, changes: HarnessConfigChanges): Promise<HarnessConfigState> {
    return this.requireOperations().configureAgent(sessionId, changes)
  }

  /** HTTP configure action 使用的完整响应状态，复用刚返回的最新 Session 信息。 */
  configureAgentState(sessionId: string, changes: HarnessConfigChanges): Promise<HubSessionState> {
    return this.requireOperations().configureAgentState(sessionId, changes)
  }

  selectModel(
    sessionId: string,
    selection: { model: string; reasoningEffort?: string },
  ): Promise<HubSessionState> {
    return this.requireOperations().selectModel(sessionId, selection)
  }

  getSessionState(sessionId: string): Promise<HubSessionState> {
    return this.requireOperations().getSessionState(sessionId)
  }

  getSessionDetails(sessionId: string): Promise<SessionSnapshot> {
    return this.requireOperations().getSessionDetails(sessionId)
  }

  getSessionActivity(
    sessionId: string,
    options: QueryHubActivityOptions = {},
  ): Promise<{ readonly sessionId: string; readonly entries: readonly ActivityEntry[] }> {
    return this.requireOperations().getSessionActivity(sessionId, options)
  }

  configureSession(options: ConfigureHubAgentOptions): Promise<SessionSnapshot> {
    return this.requireOperations().configureSession(options)
  }

  sendAgentMessage(options: SendHubMessageOptions): Promise<HubSendMessageResult> {
    return this.requireOperations().sendAgentMessage(options)
  }

  revertAgent(sessionId: string, options: RevertHubAgentOptions): Promise<HubAgentSummary> {
    return this.requireLifecycle().revertAgent(sessionId, options)
  }

  listRemoteSessions(
    adapterId: string,
    request: HarnessListSessionsRequest,
  ): Promise<readonly HarnessSessionSummary[]> {
    return this.requireLifecycle().listRemoteSessions(adapterId, request)
  }

  importSession(options: ImportHubSessionOptions): Promise<HubAgentSummary> {
    return this.requireLifecycle().importSession(options)
  }

  listRelations() {
    const relations = this.relations
    return {
      births:
        relations?.listBirths().map(({ childSessionId, record }) => ({
          childSessionId,
          creatorSessionId: record.creatorSessionId,
          createdAt: record.createdAt,
        })) ?? [],
      dependencies: [...(relations?.listDependencies() ?? [])],
    }
  }

  async linkAgents(parentSessionId: string, childSessionId: string) {
    return await this.requireRelations().addDependency(parentSessionId, childSessionId)
  }

  unlinkAgents(parentSessionId: string, childSessionId: string): Promise<boolean> {
    return this.requireRelations().removeDependency(parentSessionId, childSessionId)
  }

  listCheckouts(): readonly CheckoutRecord[] {
    return this.checkouts?.listCheckouts() ?? []
  }

  queryCheckouts(options: CheckoutListFilter = {}): Promise<readonly CheckoutRecord[]> {
    return this.requireCheckouts().queryCheckouts(options)
  }

  renameCheckout(id: string, title: string | null): Promise<CheckoutRecord> {
    return this.requireCheckouts().renameCheckout(id, title)
  }

  previewCheckoutArchive(id: string): Promise<HubCheckoutArchivePreview> {
    return this.requireCheckouts().previewCheckoutArchive(id)
  }

  setCheckoutArchived(
    id: string,
    archived: boolean,
    options: { readonly stopActivity?: boolean } = {},
  ): Promise<CheckoutRecord> {
    return this.requireCheckouts().setCheckoutArchived(id, archived, options)
  }

  beginDraftSession(target: BeginDraftSessionTarget): Promise<{ readonly sessionId: string }> {
    return this.requireCheckouts().beginDraftSession(target)
  }

  setDraftCheckoutTitle(sessionId: string, title: string | null): Promise<HubActionOk> {
    return this.requireCheckouts().setDraftCheckoutTitle(sessionId, title)
  }

  private draftCatalogTarget(
    target: HubDraftSessionTarget,
  ): import('../shared/schema/hub.ts').HubTargetLocation {
    if (target.kind === 'existing-checkout')
      return { kind: 'checkout', checkoutId: target.checkoutId }
    const registry = this.workspaces()
    const workspace = registry?.list().find((candidate) => candidate.id === target.workspaceId)
    if (registry === undefined || workspace === undefined)
      throw new TypeError('unknown workspace ' + target.workspaceId)
    return { kind: 'new-checkout', cwd: workspaceDirectoryOf(registry, workspace) }
  }

  private async describeAdapterDraftCatalog(
    target: HubDraftSessionTarget,
    adapterId: string,
    config: import('../shared/schema/adapter.ts').HarnessLaunchConfig,
    model?: string,
    reasoningEffort?: string,
    signal?: AbortSignal,
  ): Promise<HarnessCatalogInfo> {
    return await this.requireOperations().describeCatalog({
      adapterId,
      target: this.draftCatalogTarget(target),
      config,
      ...(model === undefined ? {} : { model }),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...(signal === undefined ? {} : { signal }),
    })
  }

  /** 更新草稿运行时；adapter 会按草稿目标查询默认配置，不创建会话。 */
  async setDraftRuntime(
    sessionId: string,
    runtime: SessionRuntimeTarget,
  ): Promise<HubDraftSessionView> {
    return await this.drafts.serialize('session:' + sessionId, async () => {
      const current = this.drafts.get(sessionId)
      if (current === undefined) throw new Error('draft session does not exist: ' + sessionId)
      if (runtime.kind === 'dsh') {
        const next: DraftSessionRecord = { target: current.target, runtime, config: null }
        if (this.drafts.set(sessionId, next)) this.host.ctx.emit('agent-hub/state-changed')
        return { sessionId, ...next }
      }
      const entry = this.adapters.require(runtime.adapterId)
      await this.adapters.assertAvailable(entry)
      const info = await this.describeAdapterDraftCatalog(current.target, runtime.adapterId, {
        mode: null,
      })
      if (this.drafts.get(sessionId) !== current)
        throw new Error('draft session was removed or replaced: ' + sessionId)
      const next: DraftSessionRecord = { target: current.target, runtime, config: info.config }
      if (this.drafts.set(sessionId, next)) this.host.ctx.emit('agent-hub/state-changed')
      return { sessionId, ...next }
    })
  }

  /** 校验并更新草稿 adapter 配置；不创建 adapter 会话。 */
  async configureDraft(
    sessionId: string,
    changes: {
      readonly model?: string
      readonly reasoningEffort?: string
      readonly mode?: string | null
      readonly providerOptions?: import('../shared/schema/adapter.ts').HarnessProviderOptions
    },
  ): Promise<HubDraftSessionView> {
    return await this.drafts.serialize('session:' + sessionId, async () => {
      const current = this.drafts.get(sessionId)
      if (current === undefined) throw new Error('draft session does not exist: ' + sessionId)
      if (current.runtime.kind !== 'adapter')
        throw new Error('draft runtime is not an adapter: ' + sessionId)
      const model = changes.model ?? current.config?.model
      const reasoningEffort =
        changes.reasoningEffort ??
        (changes.model === undefined ? (current.config?.reasoningEffort ?? undefined) : undefined)
      const mode = changes.mode === undefined ? (current.config?.mode ?? null) : changes.mode
      const providerOptions = changes.providerOptions ?? current.config?.providerOptions
      const info = await this.describeAdapterDraftCatalog(
        current.target,
        current.runtime.adapterId,
        {
          mode,
          ...(providerOptions === undefined ? {} : { providerOptions }),
        },
        model,
        reasoningEffort,
      )
      if (this.drafts.get(sessionId) !== current)
        throw new Error('draft session was removed or replaced: ' + sessionId)
      const next: DraftSessionRecord = { ...current, config: info.config }
      if (this.drafts.set(sessionId, next)) this.host.ctx.emit('agent-hub/state-changed')
      return { sessionId, runtime: next.runtime, target: next.target, config: next.config }
    })
  }

  async describeDraftCatalog(
    sessionId: string,
    options: { readonly model?: string; readonly reasoningEffort?: string } = {},
  ): Promise<HarnessCatalogInfo> {
    const current = this.drafts.get(sessionId)
    if (current === undefined) throw new Error('draft session does not exist: ' + sessionId)
    if (current.runtime.kind !== 'adapter')
      throw new Error('draft runtime is not an adapter: ' + sessionId)
    const model = options.model ?? current.config?.model
    const reasoningEffort =
      options.reasoningEffort ??
      (options.model === undefined ? (current.config?.reasoningEffort ?? undefined) : undefined)
    const mode = current.config?.mode ?? null
    const providerOptions = current.config?.providerOptions
    return await this.describeAdapterDraftCatalog(
      current.target,
      current.runtime.adapterId,
      { mode, ...(providerOptions === undefined ? {} : { providerOptions }) },
      model,
      reasoningEffort,
    )
  }

  private draftFileUploads(): FileUploadsLike | undefined {
    const uploadsRaw: unknown = this.host.ctx.get('fileUploads')
    return isFileUploadsLike(uploadsRaw) ? uploadsRaw : undefined
  }

  private imageMediaTypeOf(mediaType: string): ImageMediaType {
    for (const accepted of this.host.ctx.attachments.imageLimits.mediaTypes) {
      if (accepted === mediaType) return accepted
    }
    throw new Error('image type is not accepted by this deployment: ' + mediaType)
  }

  private async admitDraftPromptContent(
    agent: Agent,
    request: DraftPromptRequest,
    signal: AbortSignal,
    inputs: HarnessCapabilities['inputs'],
  ): Promise<readonly ContentBlock[]> {
    const uploads = this.draftFileUploads()
    const parts: AttachmentAdmissionPart[] = []
    for (const part of request.content) {
      if (part.type === 'text') {
        parts.push(part)
        continue
      }
      if (part.type === 'image') {
        parts.push({
          type: 'image',
          mediaType: this.imageMediaTypeOf(part.mediaType),
          data: part.data,
          ...(part.name === undefined ? {} : { name: part.name }),
        })
        continue
      }
      const staged = uploads?.resolve(agent, part.receiptId)
      if (staged === undefined) throw new Error('File was not uploaded for this session.')
      if (staged.type === 'file') parts.push({ type: 'file', attachment: staged.attachment })
      else
        parts.push({
          type: 'image',
          attachment: staged.attachment,
          encodedBytes: staged.encodedBytes,
        })
    }
    // 上传图片在 DSH 线上也以 file receipt 传输，能力校验必须按解析后的真实内容类型进行。
    for (const part of parts) {
      if (!inputs.includes(part.type))
        throw new Error('adapter does not accept ' + part.type + ' input')
    }
    signal.throwIfAborted()
    const admitted = await this.host.ctx.attachments.admitPromptContent(parts)
    return admitted
  }

  /** 草稿首条消息提交：adapter 运行时新建正式 adapter 会话并接走消息，占位 DSH 会话保持空白。 */
  private async commitDraftAdapterPrompt(
    request: DraftPromptRequest,
    signal: AbortSignal,
    principal: unknown,
  ): Promise<string | undefined> {
    const sessionId = String(request.sessionId)
    const alreadyCommitted = this.drafts.committedPrompt(sessionId, request.requestId)
    if (alreadyCommitted !== undefined) return alreadyCommitted
    if (this.drafts.get(sessionId) === undefined) return undefined
    return await this.drafts.serialize('session:' + sessionId, async () => {
      const committed = this.drafts.committedPrompt(sessionId, request.requestId)
      if (committed !== undefined) return committed
      const current = this.requireCheckouts().draftSession(sessionId)
      if (current === undefined) throw new Error('draft session does not exist: ' + sessionId)
      if (current.runtime.kind !== 'adapter') return undefined
      const placeholderId = brandString<SessionId>(sessionId)
      const agent = this.host.ctx.agents.get(placeholderId)
      if (agent === undefined)
        throw new Error('draft placeholder session is unavailable: ' + sessionId)
      const entry = this.adapters.require(current.runtime.adapterId)
      await this.adapters.assertAvailable(entry)
      if (!request.content.some((part) => part.type !== 'text' || part.text.trim().length > 0)) {
        throw new Error('prompt content must include non-whitespace text or an attachment')
      }
      const clientTimeZone =
        request.clientTimeZone === undefined
          ? undefined
          : canonicalClientTimeZone(request.clientTimeZone)
      if (request.clientTimeZone !== undefined && clientTimeZone === undefined) {
        throw new TypeError('clientTimeZone must be UTC or a valid IANA Area/Location name')
      }
      const uploads = this.draftFileUploads()
      const receiptIds = request.content.flatMap((part) =>
        part.type === 'file' ? [part.receiptId] : [],
      )
      const binding = uploads?.bindPrompt(agent, receiptIds, request.requestId)
      try {
        const content = await this.admitDraftPromptContent(
          agent,
          request,
          signal,
          entry.info.capabilities.inputs,
        )
        const config =
          current.config ??
          (
            await this.describeAdapterDraftCatalog(current.target, current.runtime.adapterId, {
              mode: null,
            })
          ).config
        if (this.drafts.get(sessionId) !== current)
          throw new Error('draft session was removed or replaced: ' + sessionId)
        const events = agent.session.snapshotEvents()
        const title = titleOfEvents(events)
        const forgeRequest = openForgeWorktreeRequestOf(events)
        const source = {
          kind: 'user' as const,
          rpcId: request.requestId,
          ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
          ...(principal === undefined ? {} : { principal }),
        }
        const summary = await this.requireLifecycle().startDraftAdapterAgent({
          target: current.target,
          adapterId: current.runtime.adapterId,
          config,
          content,
          source,
          ...(title === null ? {} : { title }),
          ...(forgeRequest === undefined ? {} : { forgeRequest }),
          signal,
        })
        binding?.commit()
        uploads?.retirePrompt(agent, request.requestId)
        this.drafts.rememberCommittedPrompt(sessionId, request.requestId, summary.sessionId)
        this.requireCheckouts().rememberReusablePlaceholder(sessionId, current.target)
        this.drafts.delete(sessionId)
        this.host.ctx.emit('agent-hub/state-changed')
        return summary.sessionId
      } finally {
        binding?.[Symbol.dispose]()
      }
    })
  }

  /** SessionController.prompt 桥入口：非 adapter 草稿交回原生 prompt 处理。 */
  async handleDraftPrompt(
    request: DraftPromptRequest,
    signal: AbortSignal,
    principal?: unknown,
  ): Promise<{ readonly accepted: true } | undefined> {
    const sessionId = await this.commitDraftAdapterPrompt(request, signal, principal)
    return sessionId === undefined ? undefined : { accepted: true as const }
  }

  /** 浏览器草稿发送入口：直接创建 adapter 会话并返回新会话身份，占位会话的前端回执状态不被触碰。 */
  async submitDraftPrompt(
    request: DraftPromptRequest,
    signal: AbortSignal,
  ): Promise<{ readonly accepted: true; readonly sessionId: string }> {
    const sessionId = await this.commitDraftAdapterPrompt(request, signal, undefined)
    if (sessionId === undefined)
      throw new Error('draft session is not an adapter draft: ' + String(request.sessionId))
    return { accepted: true as const, sessionId }
  }

  async describe(): Promise<HubStateView> {
    const relations = this.requireRelations()
    const registry = this.workspaces()
    const workspaces =
      registry === undefined
        ? []
        : registry.list().map((workspace) => ({
            id: workspace.id,
            path: workspaceDirectoryOf(registry, workspace),
            title: workspace.title,
            sessionIds: workspace.sessionIds.map(String),
          }))
    const sessionAdapters = new Map<string, import('../shared/schema/hub.ts').HubSessionAdapter>()
    for (const entry of relations.listAdapterSessions()) sessionAdapters.set(entry.sessionId, entry)
    for (const entry of this.publisher?.listUnboundAdapterSessions() ?? [])
      sessionAdapters.set(entry.sessionId, entry)
    return {
      adapters: this.adapters.cachedViews(),
      agents: this.listAgents(),
      sessionAdapters: [...sessionAdapters.values()].toSorted((left, right) =>
        left.sessionId.localeCompare(right.sessionId),
      ),
      relations: this.listRelations(),
      checkouts: this.listCheckouts().map((record) => ({
        ...record,
        sessionIds: relations.sessionIdsOfCheckout(record.id),
      })),
      workspaces,
      drafts: this.checkouts?.listDrafts() ?? [],
    }
  }

  private workspaces(): WorkspaceRegistryLike | undefined {
    return this.host.ctx.get('workspaceRegistry')
  }

  /** 取消受 Hub 管理且当前存活的会话，避免越界中断未绑定 Checkout 的原生会话。 */
  cancelAgent(sessionId: string): void {
    this.requireOperations().cancelAgent(sessionId)
  }
}

export default AgentHubService
