/** Agent Hub 宿主服务：Cordis 门面，组合注册表、生命周期、关系存储、工具与 HTTP。 */

import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceActiveSessionError, type SessionActivity } from '@deepseek-ai/dsh-workspace'
import { HubRelations, hubDomainSpec, type CheckoutRecord, type HubDomain } from './relations.ts'
import { sessionWorktreeFacts } from './checkout-facts.ts'
import { sessionDirectoryFrom } from './session-directory.ts'
import { PendingCheckouts } from './pending-checkouts.ts'
import { installWorkspaceArchiveBridge, type ArchiveSessionOptionsLike, type WorkspaceArchiveBridge } from './workspace-archive-bridge.ts'
import { registerHubTools } from './tools.ts'
import { registerHubHttp } from './host-http.ts'
import type {
  AgentHubLike,
  HarnessAdapter,
  HarnessCatalogInfo,
  HarnessConfigChanges,
  HarnessConfigState,
  HarnessListSessionsRequest,
  HarnessSessionSummary,
  HarnessSharedSkill,
  HarnessStatus,
} from '../shared/contract.ts'
import { readSharedSkill } from './shared-skill.ts'
import type { WorkspaceLike, WorkspaceRegistryLike } from './ambient.ts'
import { installRegistryBridge } from './registry-bridge.ts'
import { AdapterRegistry } from './adapter-registry.ts'
import { SessionLifecycle } from './session-lifecycle.ts'
import { canonicalArchivedDirectory, canonicalExistingDirectory, pathWithinWorkspace } from './session-lifecycle-support.ts'
import { registerArchiveHooks } from './archive-hooks.ts'
import { installSessionForkBridge } from './session-fork-bridge.ts'
import type { RegisteredAdapterInfo } from './models.ts'
import type { HubActionOk, HubCheckoutActivity, HubCheckoutArchivePreview, HubState } from '../shared/schema/hub.ts'
import { isRecord } from '../shared/schema/common.ts'
import { readStoredSession } from './session-snapshot.ts'
import {
  DEFAULT_QUERY_LIMIT,
  MAX_QUERY_LIMIT,
  decodeCursorJson,
  encodeCursor,
  normalizeLimit,
} from './tool-views.ts'
import type { HubCheckoutToolView, HubSendMessageResult, HubSessionToolView } from './tool-views.ts'
export type {
  ActivityEntry,
  HubActiveTurnBehavior,
  HubAgentToolView,
  HubCheckoutToolView,
  HubSendDisposition,
  HubSendMessageResult,
  HubSessionToolView,
} from './tool-views.ts'

export type HubAgentSummary = import('../shared/schema/hub.ts').HubAgentSummary
export type HubSessionState = import('../shared/schema/hub.ts').HubSessionState
export type HubStateView = HubState
export type {
  ConfigureHubAgentOptions,
  StartHubAgentOptions,
  StartBlankHubAgentOptions,
  ReplaceBlankRuntimeOptions,
  DescribeHubCatalogOptions,
  ImportHubSessionOptions,
  ListHubAgentsOptions,
  ListHubAgentsResult,
  QueryHubActivityOptions,
  RevertHubAgentOptions,
  SendHubMessageOptions,
} from './session-lifecycle.ts'
export type { RegisteredAdapterInfo }

declare module '@deepseek-ai/cordis' {
  interface Context {
    agentHub: AgentHubService
  }
  interface Events {
    'agent-hub/adapters-changed': () => void
    'agent-hub/agents-changed': (sessionId: string) => void
    // 浏览器 SSE 在状态变化时通知所有页面重新拉取 HubState。
    'agent-hub/state-changed': () => void
    'agent-hub/timeline': (event: import('../shared/contract.ts').TimelineNotification) => void
  }
}

export interface RegisterCheckoutOptions {
  readonly path: string
  readonly title?: string | null
  readonly workspaceId?: string
    readonly archived?: boolean
    readonly kind?: 'local' | 'worktree'
    /** 仅供启动扫描补建已归档会话：允许会话目录已被 DSH 回收。 */
    readonly allowMissingDirectory?: boolean
}

export interface ListCheckoutOptions {
  readonly cwd?: string
  readonly workspaceId?: string
  readonly includeArchived?: boolean
  readonly limit?: number
  readonly cursor?: string
}

export interface ListCheckoutResult {
  readonly checkouts: readonly HubCheckoutToolView[]
  readonly nextCursor?: string
}

interface CheckoutSortKey {
  readonly archived: boolean
  readonly createdAt: number
  readonly checkoutId: string
}

function checkoutSortKey(view: HubCheckoutToolView): CheckoutSortKey {
  return { archived: view.archived, createdAt: view.createdAt, checkoutId: view.checkoutId }
}

function compareCheckoutSortKeys(left: CheckoutSortKey, right: CheckoutSortKey): number {
  if (left.archived !== right.archived) return left.archived ? 1 : -1
  if (left.createdAt !== right.createdAt) return right.createdAt - left.createdAt
  return left.checkoutId.localeCompare(right.checkoutId)
}

function encodeCheckoutCursor(view: HubCheckoutToolView): string {
  return encodeCursor({
    v: 1,
    archived: view.archived,
    createdAt: view.createdAt,
    checkoutId: view.checkoutId,
  })
}

function decodeCheckoutCursor(value: string): CheckoutSortKey {
  const parsed = decodeCursorJson(value)
  if (!isRecord(parsed)
    || parsed['v'] !== 1
    || typeof parsed['archived'] !== 'boolean'
    || typeof parsed['createdAt'] !== 'number'
    || typeof parsed['checkoutId'] !== 'string') {
    throw new TypeError('invalid cursor')
  }
  return { archived: parsed['archived'], createdAt: parsed['createdAt'], checkoutId: parsed['checkoutId'] }
}

function activityView(activity: SessionActivity): HubCheckoutActivity {
  return {
    kind: activity.kind,
    items: (activity.items ?? []).map(item => ({
      id: item.id,
      ...item.label === undefined ? {} : { label: item.label },
    })),
  }
}

export class AgentHubService extends Service implements AgentHubLike {
  static inject = ['agents', 'sessions', 'sessionData', 'sessionPersistence', 'workspaceRegistry', 'systemPrompt', 'tools', 'storageDomain', 'llm', 'attachments', 'commands', 'userQuestions', 'approval']

  private readonly host: { readonly ctx: Context }
  private readonly adapters: AdapterRegistry
  private restorePatches: (() => void) | undefined
  private relations: HubRelations | undefined
  private lifecycle: SessionLifecycle | undefined
  private readonly pending = new PendingCheckouts()
  private workspaceArchiveBridge: WorkspaceArchiveBridge | undefined
  private readonly checkoutCompletions = new Map<string, Promise<void>>()
  private archiveTail: Promise<unknown> = Promise.resolve()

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
    const lifecycle = new SessionLifecycle({
      ctx: this.host.ctx,
      adapters: this.adapters,
      relations,
      pendingCheckouts: this.pending,
      ensureCheckout: (sessionId, session) => this.completeCheckoutOnTurnStart(sessionId, session),
      createCheckout: options => this.registerCheckout(options),
      emitAgentsChanged: sessionId => { this.host.ctx.emit('agent-hub/agents-changed', sessionId) },
    })
    this.lifecycle = lifecycle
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
      this.pending.delete(String(sessionId))
      emitStateChanged()
    })
    this.host.ctx.on('workspace/session-unarchiving', emitStateChanged)
    this.host.ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/start') return
      if (session.header.origin === 'subagent' || session.header.origin === 'side') return
      const sessionId = String(session.header.id)
      const pending = this.pending.get(sessionId)
      if (pending === undefined && this.relations?.checkoutOfSession(sessionId) !== undefined) return
      void this.completeCheckoutOnTurnStart(sessionId, session).catch((error: unknown) => {
        this.host.ctx.logger.warn('agentHub: failed to create checkout for session ' + sessionId + ': '
          + (error instanceof Error ? error.message : String(error)))
      })
    })
    this.host.ctx.inject(['sessionController'], (sessionCtx) => {
      sessionCtx.effect(() => installSessionForkBridge(sessionCtx, {
        forkHubSession: request => lifecycle.forkFromNativeSession(request),
        bindForkedSession: (sourceSessionId, childSessionId) => lifecycle.bindForkedSession(sourceSessionId, childSessionId),
      }), 'agentHub.sessionControllerForkBridge')
    })
    this.host.ctx.inject(['workspaceRegistry'], (scope) => {
      scope.effect(() => {
        const registry = scope.get('workspaceRegistry')
        if (registry === undefined) return () => undefined
        const bridge = installWorkspaceArchiveBridge(registry, {
          firstSessionCheckout: sessionId => this.firstSessionCheckout(sessionId),
          archiveFirstSession: async (sessionId, options) => {
            await this.archiveFirstSessionForRegistry(sessionId, options)
          },
        })
        this.workspaceArchiveBridge = bridge
        return () => {
          bridge.restore()
          if (this.workspaceArchiveBridge === bridge) this.workspaceArchiveBridge = undefined
        }
      }, 'agentHub.workspaceArchiveBridge')
    })
    this.host.ctx.effect(() => async () => { await lifecycle.disposeAll() }, 'agentHub.lifecycle')
    await lifecycle.bootstrapCheckoutBindings()
    registerArchiveHooks({ ctx: this.host.ctx, adapters: this.adapters, lifecycle, relations })
    registerHubTools(this.host.ctx, this)
    registerHubHttp(this.host.ctx, this)
  }

  private requireLifecycle(): SessionLifecycle {
    if (this.lifecycle === undefined) throw new Error('agent hub is not initialized')
    return this.lifecycle
  }

  private requireRelations(): HubRelations {
    if (this.relations === undefined) throw new Error('agent hub storage is unavailable')
    return this.relations
  }

  async registerAdapter(adapter: HarnessAdapter): Promise<() => Promise<void>> {
    const unregister = await this.adapters.register(adapter)
    let released: Promise<void> | undefined
    return () => released ??= (async () => {
      unregister()
      await this.lifecycle?.releaseAdapter(adapter)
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

  async listAdapterToolViews(): Promise<{
    readonly adapters: readonly {
      readonly id: string
      readonly available: boolean
      readonly reason?: string
      readonly warnings?: readonly string[]
    }[]
  }> {
    const views = await this.adapters.views()
    return {
      adapters: views.map(view => ({
        id: view.id,
        available: view.status.available,
        ...view.status.available ? {} : { reason: view.status.diagnostic },
        ...view.status.warnings === undefined || view.status.warnings.length === 0
          ? {} : { warnings: view.status.warnings },
      })),
    }
  }

  listAgents(): HubAgentSummary[] {
    return this.requireLifecycle().listAgents()
  }

  listAgentToolViews(options: import('./session-lifecycle.ts').ListHubAgentsOptions = {}): Promise<import('./session-lifecycle.ts').ListHubAgentsResult> {
    return this.requireLifecycle().listAgentViews(options)
  }

  describeCatalog(options: import('./session-lifecycle.ts').DescribeHubCatalogOptions): Promise<HarnessCatalogInfo> {
    return this.requireLifecycle().describeCatalog(options)
  }

  startAgent(options: import('./session-lifecycle.ts').StartHubAgentOptions): Promise<HubAgentSummary> {
    return this.requireLifecycle().startAgent(options)
  }

  startBlankAgent(options: import('./session-lifecycle.ts').StartBlankHubAgentOptions): Promise<HubAgentSummary> {
    return this.requireLifecycle().startBlankAgent(options)
  }

  replaceBlankRuntime(
    options: import('./session-lifecycle.ts').ReplaceBlankRuntimeOptions,
  ): Promise<{ readonly sessionId: string }> {
    return this.requireLifecycle().replaceBlankRuntime(options)
  }

  configureAgent(sessionId: string, changes: HarnessConfigChanges): Promise<HarnessConfigState> {
    return this.requireLifecycle().configureAgent(sessionId, changes)
  }

  selectModel(sessionId: string, selection: { model: string; reasoningEffort?: string }): Promise<HubSessionState> {
    return this.requireLifecycle().selectModel(sessionId, selection)
  }

  getSessionState(sessionId: string): Promise<HubSessionState> {
    return this.requireLifecycle().getSessionState(sessionId)
  }

  getSessionToolView(sessionId: string): Promise<HubSessionToolView> {
    return this.requireLifecycle().getSessionToolView(sessionId)
  }

  getSessionActivity(
    sessionId: string,
    options: import('./session-lifecycle.ts').QueryHubActivityOptions = {},
  ): ReturnType<SessionLifecycle['getSessionActivity']> {
    return this.requireLifecycle().getSessionActivity(sessionId, options)
  }

  configureAgentTool(options: import('./session-lifecycle.ts').ConfigureHubAgentOptions): Promise<HubSessionToolView> {
    return this.requireLifecycle().configureAgentTool(options)
  }

  sendAgentMessage(options: import('./session-lifecycle.ts').SendHubMessageOptions): Promise<HubSendMessageResult> {
    return this.requireLifecycle().sendAgentMessage(options)
  }

  revertAgent(sessionId: string, options: import('./session-lifecycle.ts').RevertHubAgentOptions = {}): Promise<HubAgentSummary> {
    return this.requireLifecycle().revertAgent(sessionId, options)
  }

  listRemoteSessions(
    adapterId: string,
    request: HarnessListSessionsRequest,
  ): Promise<readonly HarnessSessionSummary[]> {
    return this.requireLifecycle().listRemoteSessions(adapterId, request)
  }

  importSession(options: import('./session-lifecycle.ts').ImportHubSessionOptions): Promise<HubAgentSummary> {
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

  async registerCheckout(options: RegisterCheckoutOptions): Promise<CheckoutRecord> {
    const relations = this.requireRelations()
    const record = await this.buildCheckoutRecord(options)
    await relations.putCheckout(record)
    this.host.ctx.emit('agent-hub/state-changed')
    return record
  }

  private async buildCheckoutRecord(options: RegisterCheckoutOptions): Promise<CheckoutRecord> {
    if (options.allowMissingDirectory === true && options.archived !== true) {
      throw new TypeError('allowMissingDirectory is only valid for archived checkouts')
    }
    const path = options.allowMissingDirectory === true
      ? await canonicalArchivedDirectory(options.path)
      : await canonicalExistingDirectory(options.path)
    const workspaceId = await this.resolveCheckoutWorkspace(
      path,
      options.workspaceId,
      options.allowMissingDirectory === true,
    )
    return {
      id: 'checkout-' + randomUUID(),
      path,
      title: options.title ?? null,
      kind: options.kind ?? 'local',
      archived: options.archived ?? false,
      createdAt: Date.now(),
      workspaceId,
    }
  }

  /** 每个 Checkout 必须归属已存在的 Workspace；路径匹配不到 Workspace 时按路径新建一个。 */
  private async resolveCheckoutWorkspace(
    path: string,
    requested: string | undefined,
    allowMissingDirectory: boolean,
  ): Promise<string> {
    const registry = this.workspaces()
    if (registry === undefined) throw new TypeError('workspace registry is unavailable; cannot create checkout')
    if (requested !== undefined) {
      const workspace = registry.list().find(candidate => candidate.id === requested)
      if (workspace === undefined) throw new TypeError('unknown workspace ' + requested)
      if (!pathWithinWorkspace(workspace.path, path)) {
        throw new TypeError('checkout path is outside workspace ' + requested + ': ' + path)
      }
      return workspace.id
    }
    // resolveByPath 会对路径做 realpath，已回收的 Checkout 目录只能按路径前缀匹配已有 Workspace。
    const ancestor = allowMissingDirectory
      ? undefined
      : await registry.resolveByPath(path)
    const matched = ancestor
      ?? registry.list()
        .filter(candidate => pathWithinWorkspace(candidate.path, path))
        .toSorted((left, right) => right.path.length - left.path.length)[0]
    if (matched !== undefined) return matched.id
    if (allowMissingDirectory) {
      throw new TypeError('no workspace contains missing checkout path ' + path)
    }
    return (await registry.create(path)).id
  }

  /** 为新建 Checkout 流程创建一个项目 Workspace 下的 blank 原生会话并登记待创建状态。 */
  async beginPendingCheckout(workspaceId: string): Promise<{ readonly sessionId: string }> {
    const registry = this.workspaces()
    if (registry === undefined) throw new TypeError('workspace registry is unavailable; cannot begin checkout')
    if (!registry.list().some(workspace => workspace.id === workspaceId)) {
      throw new TypeError('unknown workspace ' + workspaceId)
    }
    let removedStale = false
    for (const entry of this.pending.list().filter(candidate => candidate.workspaceId === workspaceId)) {
      if (await this.pendingSessionReusable(entry.sessionId)) return { sessionId: entry.sessionId }
      if (this.pending.delete(entry.sessionId)) removedStale = true
    }
    if (removedStale) this.host.ctx.emit('agent-hub/state-changed')
    const sessionId = await this.requireLifecycle().createPendingNativeSession(workspaceId)
    const record = { workspaceId, title: null }
    this.pending.set(String(sessionId), record)
    this.host.ctx.emit('agent-hub/state-changed')
    return { sessionId: String(sessionId) }
  }

  private async pendingSessionReusable(sessionId: string): Promise<boolean> {
    const registry = this.workspaces()
    if (registry?.archivedSessionIds.map(String).includes(sessionId) === true) return false
    const id = brandString<SessionId>(sessionId)
    if (this.host.ctx.sessions.get(id) === undefined
      && await this.host.ctx.sessionPersistence.stat(id) === undefined) return false
    try {
      const { events } = await readStoredSession(this.host.ctx, id)
      return !events.some(event => event.type === 'turn/start')
    } catch {
      return false
    }
  }

  /** 保存用户标题；发送首条消息前只更新待创建记录，Checkout 已创建时补齐标题。 */
  async finalizePendingCheckout(sessionId: string, title: string | null): Promise<HubActionOk> {
    const current = this.pending.get(sessionId)
    if (current !== undefined) {
      const next = { workspaceId: current.workspaceId, title }
      this.pending.set(sessionId, next)
      this.host.ctx.emit('agent-hub/state-changed')
      return { ok: true }
    }
    const relations = this.relations
    const checkout = relations?.checkoutOfSession(sessionId)
    if (title !== null && relations !== undefined && checkout !== undefined && checkout.title === null) {
      await relations.putCheckout({ ...checkout, title })
      this.host.ctx.emit('agent-hub/state-changed')
    }
    return { ok: true }
  }

  private completeCheckoutOnTurnStart(
    sessionId: string,
    session: Session,
  ): Promise<void> {
    const existing = this.checkoutCompletions.get(sessionId)
    if (existing !== undefined) return existing
    const task = this.finishCheckoutOnTurnStart(sessionId, session).finally(() => {
      if (this.checkoutCompletions.get(sessionId) === task) this.checkoutCompletions.delete(sessionId)
    })
    this.checkoutCompletions.set(sessionId, task)
    return task
  }

  /** 匹配路径所属 Workspace：同路径优先，其次路径包含关系中最长的祖先。 */
  private matchWorkspaceForPath(path: string): WorkspaceLike | undefined {
    return this.workspaces()?.list()
      .filter(candidate => pathWithinWorkspace(candidate.path, path))
      .toSorted((left, right) => right.path.length - left.path.length)[0]
  }

  private async finishCheckoutOnTurnStart(
    sessionId: string,
    session: Session,
  ): Promise<void> {
    const relations = this.requireRelations()
    if (relations.checkoutOfSession(sessionId) !== undefined) {
      if (this.pending.delete(sessionId)) this.host.ctx.emit('agent-hub/state-changed')
      return
    }
    const registry = this.workspaces()
    if (registry?.archivedSessionIds.map(String).includes(sessionId) === true) {
      if (this.pending.delete(sessionId)) this.host.ctx.emit('agent-hub/state-changed')
      return
    }
    const events = await session.readEvents()
    const cwd = sessionDirectoryFrom(this.host.ctx.get('workingDirectory'), session.header, events, session)
    if (cwd === undefined || cwd.length === 0) throw new Error('session has no working directory: ' + sessionId)
    const pending = this.pending.get(sessionId)
    let workspace: WorkspaceLike | undefined
    if (pending !== undefined) {
      workspace = registry?.list().find(candidate => candidate.id === pending.workspaceId)
    } else {
      const member = registry?.list().find(candidate => candidate.sessionIds.includes(sessionId))
      workspace = member !== undefined && pathWithinWorkspace(member.path, cwd)
        ? member
        : this.matchWorkspaceForPath(cwd)
    }
    const workspaceId = pending?.workspaceId ?? workspace?.id
    const facts = sessionWorktreeFacts(events)
    const created = facts.created?.path === cwd ? facts.created : undefined
    const kind: 'local' | 'worktree' = created !== undefined || (workspace !== undefined && cwd !== workspace.path)
      ? 'worktree'
      : 'local'
    const record = await this.buildCheckoutRecord({
      path: cwd,
      ...workspaceId === undefined ? {} : { workspaceId },
      title: pending?.title ?? null,
      kind,
    })
    await relations.putCheckout(record)
    const hub = this.lifecycle?.hubAgent(brandString<SessionId>(sessionId))
    try {
      if (hub !== undefined) {
        if (!hub.isPendingCheckout()) throw new Error('Hub Session already has checkout binding: ' + sessionId)
        await hub.bindCheckout(record.id)
      } else {
        await relations.bindSessionCheckout(sessionId, record.id, session.header.createdAt)
      }
    } catch (error: unknown) {
      await relations.removeCheckout(record.id).catch(() => undefined)
      throw error
    }
    this.pending.delete(sessionId)
    this.host.ctx.emit('agent-hub/state-changed')
  }

  listCheckouts(): readonly CheckoutRecord[] {
    return this.relations?.listCheckouts() ?? []
  }

  async listCheckoutToolViews(options: ListCheckoutOptions = {}): Promise<ListCheckoutResult> {
    const includeArchived = options.includeArchived === true
    const limit = normalizeLimit(options.limit, DEFAULT_QUERY_LIMIT, MAX_QUERY_LIMIT)
    const cwd = options.cwd === undefined ? undefined : await canonicalExistingDirectory(options.cwd)
    let records = this.requireRelations().listCheckouts()
    if (!includeArchived) records = records.filter(record => !record.archived)
    if (options.workspaceId !== undefined) {
      records = records.filter(record => record.workspaceId === options.workspaceId)
    }
    if (cwd !== undefined) records = records.filter(record => pathWithinWorkspace(record.path, cwd))
    const views = records.map((record): HubCheckoutToolView => ({
      checkoutId: record.id,
      ...record.title === null ? {} : { title: record.title },
      path: record.path,
      kind: record.kind,
      workspaceId: record.workspaceId,
      archived: record.archived,
      createdAt: record.createdAt,
    }))
    let filtered = views.toSorted((left, right) => compareCheckoutSortKeys(checkoutSortKey(left), checkoutSortKey(right)))
    if (options.cursor !== undefined) {
      const cursorKey = decodeCheckoutCursor(options.cursor)
      filtered = filtered.filter(view => compareCheckoutSortKeys(checkoutSortKey(view), cursorKey) > 0)
    }
    const page = filtered.slice(0, limit)
    const last = page.at(-1)
    const nextCursor = filtered.length > limit && last !== undefined ? encodeCheckoutCursor(last) : undefined
    return { checkouts: page, ...nextCursor === undefined ? {} : { nextCursor } }
  }

  /** 在指定 Checkout 中复用 blank Session 或无 blank 时创建普通 DSH 主 Session。 */
  createCheckoutSession(checkoutId: string): Promise<{ readonly sessionId: string }> {
    return this.requireLifecycle().createCheckoutSession(checkoutId)
  }

  async renameCheckout(id: string, title: string | null): Promise<CheckoutRecord> {
    const relations = this.requireRelations()
    const current = relations.checkout(id)
    if (current === undefined) throw new Error('unknown checkout ' + id)
    const next: CheckoutRecord = { ...current, title }
    await relations.putCheckout(next)
    this.host.ctx.emit('agent-hub/state-changed')
    return next
  }

  async previewCheckoutArchive(id: string): Promise<HubCheckoutArchivePreview> {
    const relations = this.requireRelations()
    const current = relations.checkout(id)
    if (current === undefined) throw new Error('unknown checkout ' + id)
    const registry = this.workspaces()
    if (registry === undefined) return { checkoutId: id, sessionIds: [], active: [] }
    const sessionIds = await this.checkoutCandidateSessions(id, registry)
    const active = await this.activeCheckoutSessions(sessionIds)
    return { checkoutId: id, sessionIds, active }
  }

  setCheckoutArchived(
    id: string,
    archived: boolean,
    options: { readonly stopActivity?: boolean } = {},
  ): Promise<CheckoutRecord> {
    return this.serializeCheckoutArchive(async () => {
      const relations = this.requireRelations()
      const current = relations.checkout(id)
      if (current === undefined) throw new Error('unknown checkout ' + id)
      if (archived) {
        if (current.archived) return current
        const registry = this.workspaces()
        if (registry === undefined) {
          const next: CheckoutRecord = { ...current, archived: true }
              await relations.putCheckout(next)
              this.host.ctx.emit('agent-hub/state-changed')
              return next
        }
        const sessionIds = await this.checkoutCandidateSessions(id, registry)
        const ordered = this.orderCheckoutArchiveSessions(id, sessionIds)
        if (options.stopActivity !== true) {
          const active = await this.activeCheckoutSessions(ordered)
          if (active.length > 0) {
            throw new Error('checkout has active sessions: '
              + active.map(entry => entry.sessionId + ' (' + entry.activities.map(activity => activity.kind).join(', ') + ')').join(', '))
          }
        }
        return await this.archiveCheckoutLocked(current, ordered, registry, options.stopActivity === true)
      }
      const next: CheckoutRecord = { ...current, archived: false }
      await relations.putCheckout(next)
      this.host.ctx.emit('agent-hub/state-changed')
      const batch = relations.archiveBatchOf(id)
      if (batch === undefined || batch.sessionIds.length === 0) return next
      const registry = this.workspaces()
      if (registry === undefined) {
        throw new Error('workspace registry is unavailable; cannot unarchive checkout sessions')
      }
      const archivedSet = new Set(registry.archivedSessionIds.map(String))
      const remaining: string[] = []
      let firstFailure: unknown
      for (const sessionId of batch.sessionIds) {
        if (!archivedSet.has(sessionId)) continue
        try {
          await registry.unarchiveSession(brandString<SessionId>(sessionId))
        } catch (error: unknown) {
          remaining.push(sessionId)
          firstFailure ??= error
        }
      }
      if (remaining.length > 0) {
        await relations.setArchiveBatch(id, { ...batch, sessionIds: remaining })
        throw new Error('failed to unarchive checkout sessions: ' + remaining.join(', '), { cause: firstFailure })
      }
      await relations.clearArchiveBatch(id)
      this.host.ctx.emit('agent-hub/state-changed')
      return next
    })
  }

  private serializeCheckoutArchive<T>(task: () => Promise<T>): Promise<T> {
    const next = this.archiveTail.then(task, task)
    this.archiveTail = next.then(() => undefined, () => undefined)
    return next
  }

  /** 首会话固定放到最后归档，保证 worktree 所有者归档时其他成员已经归档。 */
  private orderCheckoutArchiveSessions(checkoutId: string, candidates: readonly string[]): string[] {
    const first = this.requireRelations().sessionIdsOfCheckout(checkoutId)[0]
    if (first === undefined || !candidates.includes(first)) return [...candidates]
    return [...candidates.filter(sessionId => sessionId !== first), first]
  }

  private async archiveSessionDirect(sessionId: SessionId, options?: ArchiveSessionOptionsLike): Promise<void> {
    const bridge = this.workspaceArchiveBridge
    if (bridge !== undefined) return await bridge.archiveSessionDirect(sessionId, options)
    const registry = this.workspaces()
    if (registry === undefined) throw new Error('workspace registry is unavailable; cannot archive session')
    await registry.archiveSession(sessionId, options === undefined ? undefined : { ...options })
  }

  /** 在已序列化的 Checkout 归档流程里归档成员并记录批次；失败回滚已归档成员。 */
  private async archiveCheckoutLocked(
    current: CheckoutRecord,
    ordered: readonly string[],
    registry: WorkspaceRegistryLike,
    stopActivity: boolean,
  ): Promise<CheckoutRecord> {
    const relations = this.requireRelations()
    const archivedIds: string[] = []
    try {
      for (const sessionId of ordered) {
        // 首会话可能已经在本次调用之前被归档；归档是幂等的，跳过不会影响批次记录。
        if (new Set((registry.archivedSessionIds ?? []).map(String)).has(sessionId)) continue
        await this.archiveSessionDirect(
          brandString<SessionId>(sessionId),
          stopActivity ? { stopActivity: true } : {},
        )
        archivedIds.push(sessionId)
      }
      if (archivedIds.length > 0) {
        await relations.setArchiveBatch(current.id, { sessionIds: archivedIds, archivedAt: Date.now() })
      } else {
        await relations.clearArchiveBatch(current.id)
      }
      const next: CheckoutRecord = { ...current, archived: true }
      await relations.putCheckout(next)
      this.host.ctx.emit('agent-hub/state-changed')
      return next
    } catch (error: unknown) {
      await this.rollbackCheckoutMembers(relations, current.id, registry, archivedIds)
      this.host.ctx.emit('agent-hub/state-changed')
      throw error
    }
  }

  /** 判断归档请求是否来自某个未归档 Checkout 的首个绑定 Session。 */
  private firstSessionCheckout(sessionId: string): string | undefined {
    const relations = this.relations
    if (relations === undefined) return undefined
    const checkout = relations.checkoutOfSession(sessionId)
    if (checkout === undefined || checkout.archived) return undefined
    return relations.sessionIdsOfCheckout(checkout.id)[0] === sessionId ? checkout.id : undefined
  }

  /** 原生入口归档首会话时，按 Checkout 归档语义级联归档其余成员并最后归档首会话。 */
  private async archiveFirstSessionForRegistry(
    sessionId: SessionId,
    options: ArchiveSessionOptionsLike,
  ): Promise<void> {
    await this.serializeCheckoutArchive(async () => {
      const relations = this.requireRelations()
      const checkout = relations.checkoutOfSession(String(sessionId))
      const registry = this.workspaces()
      if (checkout === undefined || checkout.archived || registry === undefined) {
        await this.archiveSessionDirect(sessionId, options)
        return
      }
      const ids = relations.sessionIdsOfCheckout(checkout.id)
      if (ids[0] !== String(sessionId)) {
        await this.archiveSessionDirect(sessionId, options)
        return
      }
      const candidates = (await this.checkoutCandidateSessions(checkout.id, registry)).filter(id => id !== String(sessionId))
      const ordered = this.orderCheckoutArchiveSessions(checkout.id, candidates)
      if (options.stopActivity !== true) {
        const activities = await this.activeCheckoutSessionActivities([...ordered, String(sessionId)])
        if (activities.length > 0) throw new WorkspaceActiveSessionError(sessionId, activities)
      }
      // 最后归档首会话，这样 worktree 标签的归属会话归档时不再被其他成员引用。
      await this.archiveCheckoutLocked(checkout, [...ordered, String(sessionId)], registry, options.stopActivity === true)
    })
  }

  private async activeCheckoutSessionActivities(sessionIds: readonly string[]): Promise<SessionActivity[]> {
    const activities: SessionActivity[] = []
    for (const sessionId of sessionIds) {
      const found = await this.host.ctx.waterfall(
        'workspace/session-activity',
        { sessionId: brandString<SessionId>(sessionId) },
        () => Promise.resolve([]),
      )
      activities.push(...found)
    }
    return activities
  }

  /** 列出该 Checkout 中尚未归档且仍存在的成员 Session。 */
  private async checkoutCandidateSessions(checkoutId: string, registry: WorkspaceRegistryLike): Promise<string[]> {
    const relations = this.requireRelations()
    const archived = new Set(registry.archivedSessionIds.map(String))
    const candidates: string[] = []
    for (const sessionId of relations.sessionIdsOfCheckout(checkoutId)) {
      if (archived.has(sessionId)) continue
      if (!await this.sessionExists(sessionId)) continue
      candidates.push(sessionId)
    }
    return candidates
  }

  private async sessionExists(sessionId: string): Promise<boolean> {
    const id = brandString<SessionId>(sessionId)
    if (this.host.ctx.sessions.get(id) !== undefined) return true
    return await this.host.ctx.sessionPersistence.stat(id) !== undefined
  }

  private async activeCheckoutSessions(
    sessionIds: readonly string[],
  ): Promise<{ sessionId: string; activities: HubCheckoutActivity[] }[]> {
    const active: { sessionId: string; activities: HubCheckoutActivity[] }[] = []
    for (const sessionId of sessionIds) {
      const activities = await this.host.ctx.waterfall(
        'workspace/session-activity',
        { sessionId: brandString<SessionId>(sessionId) },
        () => Promise.resolve([]),
      )
      if (activities.length === 0) continue
      active.push({ sessionId, activities: activities.map(activityView) })
    }
    return active
  }

  private async rollbackCheckoutMembers(
    relations: HubRelations,
    checkoutId: string,
    registry: WorkspaceRegistryLike,
    archivedIds: readonly string[],
  ): Promise<void> {
    await relations.clearArchiveBatch(checkoutId)
    for (const sessionId of archivedIds) {
      try {
        await registry.unarchiveSession(brandString<SessionId>(sessionId))
      } catch (error: unknown) {
        this.host.ctx.logger.warn('agentHub: failed to roll back archived checkout session ' + sessionId + ': ' + String(error))
      }
    }
  }

  async describe(): Promise<HubStateView> {
    const relations = this.requireRelations()
    const sessionAdapters = new Map<string, import('../shared/schema/hub.ts').HubSessionAdapter>()
    for (const entry of relations.listAdapterSessions()) sessionAdapters.set(entry.sessionId, entry)
    for (const entry of this.lifecycle?.listUnboundAdapterSessions() ?? []) sessionAdapters.set(entry.sessionId, entry)
    return {
      adapters: await this.adapters.views(),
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
      pendingCheckouts: this.pending.list(),
    }
  }

  private workspaces(): WorkspaceRegistryLike | undefined {
    return this.host.ctx.get('workspaceRegistry')
  }

  cancelAgent(sessionId: string): void {
    const agent = this.host.ctx.agents.get(brandString<SessionId>(sessionId))
    if (agent === undefined) throw new Error('agent is not running: ' + sessionId)
    agent.cancel({ kind: 'user' })
  }
}

export default AgentHubService
