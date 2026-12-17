/** Agent Hub 宿主服务：Cordis 门面，平级组合注册表、关系存储、发布器、Checkout、生命周期与工具。 */

import { Context, Service } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { HubRelations, hubDomainSpec, type CheckoutRecord, type HubDomain } from './relations.ts'
import { PendingCheckouts } from './pending-checkouts.ts'
import { installWorkspaceArchiveBridge, type WorkspaceArchiveBridge } from './workspace-archive-bridge.ts'
import { registerHubTools } from './tools.ts'
import { registerHubHttp } from './host-http.ts'
import type {
  HarnessAdapter,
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
import type { WorkspaceRegistryLike } from './ambient.ts'
import { installRegistryBridge } from './registry-bridge.ts'
import { AdapterRegistry, type AdapterView } from './adapter-registry.ts'
import { CheckoutManager, type CheckoutListFilter, type RegisterCheckoutOptions } from './checkout-manager.ts'
import { LiveAgentPublisher } from './live-agent-publisher.ts'
import { SessionLifecycle } from './session-lifecycle.ts'
import { BlankRuntimeSwitcher } from './blank-runtime-switcher.ts'
import { SessionOperations, type AgentListFilter, type AgentSnapshot, type SessionSnapshot } from './session-operations.ts'
import { registerArchiveHooks } from './archive-hooks.ts'
import { installSessionForkBridge } from './session-fork-bridge.ts'
import type { RegisteredAdapterInfo } from './models.ts'
import type {
  HubActionOk,
  HubCheckoutArchivePreview,
  HubState,
} from '../shared/schema/hub.ts'
import type {
  ConfigureHubAgentOptions,
  DescribeHubCatalogOptions,
  ImportHubSessionOptions,
  QueryHubActivityOptions,
  ReplaceBlankRuntimeOptions,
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
  ReplaceBlankRuntimeOptions,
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
  static inject = ['agents', 'sessions', 'sessionData', 'sessionPersistence', 'workspaceRegistry', 'systemPrompt', 'tools', 'storageDomain', 'llm', 'attachments', 'commands', 'userQuestions', 'approval']

  private readonly host: { readonly ctx: Context }
  private readonly adapters: AdapterRegistry
  private readonly pendingCheckouts = new PendingCheckouts()
  private restorePatches: (() => void) | undefined
  private relations: HubRelations | undefined
  private publisher: LiveAgentPublisher | undefined
  private checkouts: CheckoutManager | undefined
  private lifecycle: SessionLifecycle | undefined
  private switcher: BlankRuntimeSwitcher | undefined
  private operations: SessionOperations | undefined
  private workspaceArchiveBridge: WorkspaceArchiveBridge | undefined

  constructor(ctx: Context) {
    super(ctx, 'agentHub')
    this.host = { ctx }
    this.adapters = new AdapterRegistry(ctx)
  }

  protected async [Service.init](): Promise<void> {
    const domain: HubDomain = await this.host.ctx.storageDomain.open(hubDomainSpec)
    this.host.ctx.effect(() => async () => { await domain.close() }, 'agentHub.domain')
    const relations = new HubRelations(domain)
    await relations.migrate()
    this.relations = relations
    let publisher: LiveAgentPublisher
    const checkouts = new CheckoutManager({
      ctx: this.host.ctx,
      relations,
      pendingCheckouts: this.pendingCheckouts,
      findLiveHubAgent: sessionId => publisher.hubAgent(sessionId),
    })
    publisher = new LiveAgentPublisher({
      ctx: this.host.ctx,
      adapters: this.adapters,
      relations,
      checkouts,
    })
    const lifecycle = new SessionLifecycle({
      ctx: this.host.ctx,
      adapters: this.adapters,
      relations,
      publisher,
      checkouts,
    })
    const switcher = new BlankRuntimeSwitcher({
      ctx: this.host.ctx,
      adapters: this.adapters,
      relations,
      publisher,
      checkouts,
      lifecycle,
      pendingCheckouts: this.pendingCheckouts,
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
          ...signal === undefined ? {} : { signal },
        })
      },
    })
    this.publisher = publisher
    this.checkouts = checkouts
    this.lifecycle = lifecycle
    this.switcher = switcher
    this.operations = operations
    this.restorePatches = installRegistryBridge(this.host.ctx, {
      resume: async options => await lifecycle.resumeFromRegistry(options),
      createFromData: async (data, options) => await lifecycle.createFromData(data, options),
      isHubSession: sessionId => {
        const record = relations.sessionRecord(sessionId)
        return record !== undefined && record.adapter_id !== null
      },
    })
    this.host.ctx.effect(() => () => { this.restorePatches?.() }, 'agentHub.registryPatches')
    const emitStateChanged = (): void => { this.host.ctx.emit('agent-hub/state-changed') }
    this.host.ctx.on('agent-hub/adapters-changed', emitStateChanged)
    this.host.ctx.on('agent-hub/agents-changed', emitStateChanged)
    this.host.ctx.on('workspace/session-archived', ({ sessionId }) => {
      checkouts.clearPendingCheckout(String(sessionId))
      emitStateChanged()
    })
    this.host.ctx.on('workspace/session-unarchiving', emitStateChanged)
    this.host.ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/start') checkouts.handleTurnStart(session)
    })
    this.host.ctx.inject(['sessionController'], (sessionCtx) => {
      sessionCtx.effect(() => installSessionForkBridge(sessionCtx, {
        forkHubSession: request => lifecycle.forkFromNativeSession(request),
        bindForkedSession: (sourceSessionId, childSessionId) => checkouts.bindForkedSession(sourceSessionId, childSessionId),
      }), 'agentHub.sessionControllerForkBridge')
    })
    this.host.ctx.inject(['workspaceRegistry'], (scope) => {
      scope.effect(() => {
        const registry = scope.get('workspaceRegistry')
        if (registry === undefined) return () => undefined
        const bridge = installWorkspaceArchiveBridge(registry, {
          firstSessionCheckout: sessionId => checkouts.firstSessionCheckout(sessionId),
          archiveFirstSession: async (sessionId, options) => {
            await checkouts.archiveFirstSessionForRegistry(sessionId, options)
          },
        })
        this.workspaceArchiveBridge = bridge
        return () => {
          bridge.restore()
          if (this.workspaceArchiveBridge === bridge) this.workspaceArchiveBridge = undefined
        }
      }, 'agentHub.workspaceArchiveBridge')
    })
    this.host.ctx.effect(() => async () => { await publisher.disposeAll() }, 'agentHub.lifecycle')
    await checkouts.bootstrapCheckoutBindings()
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

  private requireSwitcher(): BlankRuntimeSwitcher {
    if (this.switcher === undefined) throw new Error('agent hub is not initialized')
    return this.switcher
  }

  async registerAdapter(adapter: HarnessAdapter): Promise<() => Promise<void>> {
    const unregister = await this.adapters.register(adapter)
    let released: Promise<void> | undefined
    return () => released ??= (async () => {
      unregister()
      await this.publisher?.releaseAdapter(adapter)
    })()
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

  listAgents(): HubAgentSummary[] {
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

  replaceBlankRuntime(
    options: ReplaceBlankRuntimeOptions,
  ): Promise<{ readonly sessionId: string }> {
    return this.requireSwitcher().replaceBlankRuntime(options)
  }

  configureAgent(sessionId: string, changes: HarnessConfigChanges): Promise<HarnessConfigState> {
    return this.requireOperations().configureAgent(sessionId, changes)
  }

  /** HTTP configure action 使用的完整响应状态，复用刚返回的最新 Session 信息。 */
  configureAgentState(sessionId: string, changes: HarnessConfigChanges): Promise<HubSessionState> {
    return this.requireOperations().configureAgentState(sessionId, changes)
  }

  selectModel(sessionId: string, selection: { model: string; reasoningEffort?: string }): Promise<HubSessionState> {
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

  revertAgent(sessionId: string, options: RevertHubAgentOptions = {}): Promise<HubAgentSummary> {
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
      births: relations?.listBirths().map(({ childSessionId, record }) => ({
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

  registerCheckout(options: RegisterCheckoutOptions): Promise<CheckoutRecord> {
    return this.requireCheckouts().registerCheckout(options)
  }

  listCheckouts(): readonly CheckoutRecord[] {
    return this.checkouts?.listCheckouts() ?? []
  }

  queryCheckouts(options: CheckoutListFilter = {}): Promise<readonly CheckoutRecord[]> {
    return this.requireCheckouts().queryCheckouts(options)
  }

  createCheckoutSession(checkoutId: string): Promise<{ readonly sessionId: string }> {
    return this.requireCheckouts().createCheckoutSession(checkoutId)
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

  beginPendingCheckout(workspaceId: string): Promise<{ readonly sessionId: string }> {
    return this.requireCheckouts().beginPendingCheckout(workspaceId)
  }

  finalizePendingCheckout(sessionId: string, title: string | null): Promise<HubActionOk> {
    return this.requireCheckouts().finalizePendingCheckout(sessionId, title)
  }

  async describe(): Promise<HubStateView> {
    const relations = this.requireRelations()
    const sessionAdapters = new Map<string, import('../shared/schema/hub.ts').HubSessionAdapter>()
    for (const entry of relations.listAdapterSessions()) sessionAdapters.set(entry.sessionId, entry)
    for (const entry of this.publisher?.listUnboundAdapterSessions() ?? []) sessionAdapters.set(entry.sessionId, entry)
    return {
      adapters: this.adapters.cachedViews(),
      agents: this.listAgents(),
      sessionAdapters: [...sessionAdapters.values()].toSorted((left, right) => left.sessionId.localeCompare(right.sessionId)),
      relations: this.listRelations(),
      checkouts: this.listCheckouts().map(record => ({
        ...record,
        sessionIds: relations.sessionIdsOfCheckout(record.id),
      })),
      workspaces: (this.workspaces()?.list() ?? []).map(workspace => ({
        id: workspace.id,
        path: workspace.path,
        title: workspace.title,
        sessionIds: workspace.sessionIds.map(String),
      })),
      pendingCheckouts: this.checkouts?.listPendingCheckouts() ?? [],
    }
  }

  private workspaces(): WorkspaceRegistryLike | undefined {
    return this.host.ctx.get('workspaceRegistry')
  }

  /** 只允许取消受 Hub 管理的 live HubAgent，避免越界中断普通原生会话。 */
  cancelAgent(sessionId: string): void {
    const id = brandString<SessionId>(sessionId)
    const agent = this.publisher?.hubAgent(id)
    if (agent === undefined) {
      if (this.host.ctx.agents.get(id) !== undefined) {
        throw new Error('session is not an Agent Hub agent: ' + sessionId)
      }
      throw new Error('agent is not running: ' + sessionId)
    }
    agent.cancel({ kind: 'user' })
  }
}

export default AgentHubService
