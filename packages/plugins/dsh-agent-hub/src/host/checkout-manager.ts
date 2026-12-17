/** Checkout 全生命周期管理：建组、路径与工作区解析、待建会话升级、归档与原生会话挂载。 */

import { randomUUID } from 'node:crypto'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceActiveSessionError, type SessionActivity } from '@deepseek-ai/dsh-workspace'
import type { CheckoutRecord } from '../shared/schema/storage.ts'
import type { HubCheckoutActivity, HubCheckoutArchivePreview, HubPendingCheckoutView } from '../shared/schema/hub.ts'
import { HUB_SESSION_PREFIX } from '../shared/contract.ts'
import type { HubAgent, HubCheckoutBinding } from './agent.ts'
import { isSessionControllerLike, type WorkspaceLike, type WorkspaceRegistryLike } from './ambient.ts'
import { runCheckoutBootstrap } from './checkout-bootstrap.ts'
import { sessionWorktreeFacts } from './checkout-facts.ts'
import type { PendingCheckoutRecord, PendingCheckouts } from './pending-checkouts.ts'
import type { HubRelations } from './relations.ts'
import { sessionDirectoryFrom } from './session-directory.ts'
import { readStoredSession } from './session-snapshot.ts'
import {
  canonicalArchivedDirectory,
  canonicalExistingDirectory,
  pathWithinWorkspace,
  sessionCreatedAt,
  type HubHandle,
} from './session-lifecycle-support.ts'
import {
  archiveSessionDirect as archiveRegistrySessionDirect,
  type ArchiveSessionOptionsLike,
} from './workspace-archive-bridge.ts'

export interface RegisterCheckoutOptions {
  readonly path: string
  readonly title?: string | null
  readonly workspaceId?: string
  readonly archived?: boolean
  readonly kind?: 'local' | 'worktree'
  /** 仅供启动扫描补建已归档会话：允许会话目录已被 DSH 回收。 */
  readonly allowMissingDirectory?: boolean
}

export interface CheckoutListFilter {
  readonly cwd?: string
  readonly workspaceId?: string
  readonly includeArchived?: boolean
}

export interface CheckoutManagerDeps {
  readonly ctx: Context
  readonly relations: HubRelations
  readonly pendingCheckouts: PendingCheckouts
  readonly findLiveHubAgent: (sessionId: SessionId) => HubAgent | undefined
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

export class CheckoutManager {
  private readonly checkoutCompletions = new Map<string, Promise<void>>()
  private archiveTail: Promise<unknown> = Promise.resolve()

  constructor(private readonly deps: CheckoutManagerDeps) {}

  private get ctx(): Context {
    return this.deps.ctx
  }

  private get relations(): HubRelations {
    return this.deps.relations
  }

  private workspaces(): WorkspaceRegistryLike | undefined {
    return this.ctx.get('workspaceRegistry')
  }

  /** 解析 Checkout 记录里的工作区；注册表中找不到时回退路径匹配。 */
  private checkoutWorkspace(checkout: CheckoutRecord): WorkspaceLike | undefined {
    return this.workspaces()?.list().find(workspace => workspace.id === checkout.workspaceId)
  }

  /**
   * 让 Session 归属 Checkout 路径对应的 DSH Workspace。
   * DSH Workspace 只接受 cwd 精确等于 Workspace 路径的 Session，因此子目录 Checkout 会创建或复用该目录自己的
   * Workspace，而不是把 Session 塞进父 Workspace；Hub 的项目分组由 Checkout.workspaceId 单独维护。
   */
  private async attachSessionToCheckoutWorkspace(path: string, sessionId: SessionId): Promise<void> {
    const registry = this.workspaces()
    if (registry === undefined) return
    try {
      const workspace = await registry.resolveByPath(path) ?? await registry.create(path)
      await workspace.attachSession(sessionId)
    } catch (error: unknown) {
      this.ctx.logger.warn('agentHub: failed to attach session ' + String(sessionId)
        + ' to workspace for ' + path + ': ' + (error instanceof Error ? error.message : String(error)))
    }
  }

  /** 按 Checkout 记录的工作区归属挂载 Session，旧记录缺少 Workspace 时退回路径匹配。 */
  async attachSessionToCheckout(checkout: CheckoutRecord, sessionId: SessionId): Promise<void> {
    const workspace = this.checkoutWorkspace(checkout)
    if (workspace !== undefined) {
      try {
        await workspace.attachSession(sessionId)
        return
      } catch (error: unknown) {
        this.ctx.logger.warn('agentHub: failed to attach session ' + String(sessionId)
          + ' to workspace ' + workspace.id + ': ' + (error instanceof Error ? error.message : String(error)))
      }
    }
    await this.attachSessionToCheckoutWorkspace(checkout.path, sessionId)
  }

  /** 新会话 header.cwd 落在项目 Workspace 路径以保持 DSH Workspace 归属，当前目录另行切到 Checkout 路径。 */
  sessionHeaderCwdForCheckout(checkout: CheckoutRecord): string {
    return this.checkoutWorkspace(checkout)?.path ?? checkout.path
  }

  /** 原生 fork 出来的普通 Session 继承源 Session 的 Checkout 归属。 */
  async bindForkedSession(sourceSessionId: string, childSessionId: string): Promise<void> {
    const checkout = this.relations.checkoutOfSession(sourceSessionId)
    if (checkout === undefined) return
    const childId = brandString<SessionId>(childSessionId)
    await this.relations.bindSessionCheckout(childSessionId, checkout.id, await sessionCreatedAt(this.ctx, childId))
    await this.attachSessionToCheckout(checkout, childId)
    this.ctx.emit('agent-hub/state-changed')
  }

  /** Resolve the checkout of a new or forked agent from an explicit selection or the calling Hub Session. */
  async resolveCheckout(
    options: { readonly checkoutId?: string | undefined; readonly cwd?: string | undefined },
    callerSessionId: string | undefined,
  ): Promise<{ record: CheckoutRecord; created: boolean }> {
    if (options.checkoutId !== undefined && options.cwd !== undefined) {
      throw new TypeError('checkoutId and cwd cannot be used together')
    }
    if (options.checkoutId !== undefined) return { record: await this.requireUsableCheckout(options.checkoutId), created: false }
    if (options.cwd !== undefined) {
      const canonical = await canonicalExistingDirectory(options.cwd)
      return { record: await this.buildCheckoutRecord({ path: canonical }), created: true }
    }
    if (callerSessionId === undefined) {
      throw new TypeError('checkoutId or cwd is required when no Session is calling')
    }
    const bound = this.relations.checkoutOfSession(callerSessionId)
    if (bound === undefined) throw new TypeError('calling Session has no checkout; pass checkoutId or cwd')
    return { record: await this.requireUsableCheckout(bound.id), created: false }
  }

  checkoutBinding(target: { readonly record: CheckoutRecord; readonly created: boolean }): HubCheckoutBinding {
    return target.created
      ? { kind: 'pending' }
      : { kind: 'checkout', checkoutId: target.record.id }
  }

  /** 自动新建的 Checkout 只在外部会话启动成功后落盘，再绑定会话与 DSH Workspace。 */
  async activateCreatedCheckout(record: CheckoutRecord, handle: HubHandle): Promise<void> {
    await this.persistCheckout(record)
    try {
      await handle.agent.bindCheckout(record.id)
    } catch (error: unknown) {
      try {
        if (this.relations.sessionIdsOfCheckout(record.id).length === 0) {
          await this.relations.removeCheckout(record.id)
          this.ctx.emit('agent-hub/state-changed')
        }
      } catch (cleanupError: unknown) {
        this.ctx.logger.warn('agentHub: failed to remove empty checkout ' + record.id + ': '
          + (cleanupError instanceof Error ? cleanupError.message : String(cleanupError)))
      }
      throw error
    }
    await this.attachSessionToCheckout(record, handle.agent.session.header.id)
    this.ctx.emit('agent-hub/agents-changed', String(handle.agent.id))
  }

  async requireUsableCheckout(id: string): Promise<CheckoutRecord> {
    const record = this.relations.checkout(id)
    if (record === undefined) throw new Error('unknown checkout ' + id)
    if (record.archived) throw new Error('checkout is archived: ' + id)
    const canonical = await canonicalExistingDirectory(record.path)
    if (canonical !== record.path) throw new Error('checkout directory no longer matches its registered path: ' + id)
    return record
  }

  async registerCheckout(options: RegisterCheckoutOptions): Promise<CheckoutRecord> {
    const record = await this.buildCheckoutRecord(options)
    await this.persistCheckout(record)
    return record
  }

  private async persistCheckout(record: CheckoutRecord): Promise<void> {
    await this.relations.putCheckout(record)
    this.ctx.emit('agent-hub/state-changed')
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

  /** 在指定 Checkout 中复用 blank 普通 Session 或无 blank 时创建普通 DSH 主 Session。 */
  async createCheckoutSession(checkoutId: string): Promise<{ readonly sessionId: string }> {
    const result = await this.createNativeCheckoutSession(checkoutId, true)
    return { sessionId: String(result.sessionId) }
  }

  async createNativeCheckoutSession(
    checkoutId: string,
    reuseBlank: boolean,
    targetDirectory?: string,
  ): Promise<{ readonly sessionId: SessionId; readonly createdFresh: boolean }> {
    const relations = this.relations
    const checkout = relations.checkout(checkoutId)
    if (checkout === undefined) throw new TypeError('unknown checkout ' + checkoutId)
    if (checkout.archived) throw new TypeError('checkout is archived: ' + checkoutId)
    const canonical = await canonicalExistingDirectory(checkout.path)
    if (canonical !== checkout.path) {
      throw new TypeError('checkout directory no longer matches its registered path: ' + checkoutId)
    }
    const controller: unknown = this.ctx.get('sessionController')
    if (controller === undefined) throw new TypeError('Host Session controller is unavailable')
    if (!isSessionControllerLike(controller)) {
      throw new TypeError('Host Session controller has an unsupported shape')
    }
    const projectWorkspace = this.checkoutWorkspace(checkout)
    const workingDirectory = this.ctx.get('workingDirectory')
    const useProjectWorkspace = projectWorkspace !== undefined
    const directory = targetDirectory ?? checkout.path
    const reusable = reuseBlank ? await this.reusableCheckoutSession(checkoutId, directory) : undefined
    const sessionId = reusable?.sessionId ?? brandString<SessionId>('session-' + randomUUID())
    let createdFresh = reusable === undefined
    let actual: SessionId | undefined
    let bound = false
    try {
      const useWorkspaceRequest = useProjectWorkspace && (
        reusable === undefined || reusable.headerCwd === projectWorkspace.path
      )
      const created = useWorkspaceRequest
        ? await controller.create({ sessionId, workspaceId: projectWorkspace.id })
        : await controller.create({ sessionId, cwd: directory })
      actual = brandString<SessionId>(String(created.sessionId))
      createdFresh = createdFresh || String(actual) !== String(sessionId)
      if (useWorkspaceRequest && directory !== projectWorkspace.path) {
        const agent = this.ctx.agents.get(actual)
        if (agent === undefined) throw new TypeError('native Session agent is unavailable: ' + actual)
        if (workingDirectory !== undefined) {
          if (workingDirectory.get(agent.session) !== directory) {
            await workingDirectory.set(agent, directory)
          }
        } else {
          const current = sessionDirectoryFrom(this.ctx.get('workingDirectory'), agent.session.header, agent.session.snapshotEvents(), agent.session)
          if (current !== directory) {
            agent.session.append('workspace-root/change', { cwd: directory })
          }
        }
      }
      await relations.bindSessionCheckout(String(actual), checkoutId, await sessionCreatedAt(this.ctx, actual))
      bound = true
      if (!useWorkspaceRequest) await this.attachSessionToCheckoutWorkspace(directory, actual)
      this.ctx.emit('agent-hub/state-changed')
      return { sessionId: actual, createdFresh }
    } catch (error: unknown) {
      const errors: unknown[] = [error]
      if (bound && actual !== undefined) {
        try {
          await relations.unbindSessionCheckout(String(actual))
        } catch (cleanupError: unknown) {
          errors.push(cleanupError)
        }
      }
      if (createdFresh && actual !== undefined) {
        try {
          await this.archiveFailedSession(actual)
        } catch (cleanupError: unknown) {
          errors.push(cleanupError)
        }
      }
      if (errors.length === 1) throw error
      throw new AggregateError(errors, 'native checkout session creation failed and cleanup also failed', { cause: error })
    }
  }

  /** 查找 Checkout 内仍可复用的未启动普通 Session；Hub Session 只在启动成功时持有记录。 */
  private async reusableCheckoutSession(
    checkoutId: string,
    path: string,
  ): Promise<{ readonly sessionId: SessionId; readonly headerCwd: string | undefined } | undefined> {
    const archived = new Set((this.workspaces()?.archivedSessionIds ?? []).map(String))
    for (const sessionId of this.relations.sessionIdsOfCheckout(checkoutId)) {
      if (sessionId.startsWith(HUB_SESSION_PREFIX) || archived.has(sessionId)) continue
      const id = brandString<SessionId>(sessionId)
      try {
        const live = this.ctx.sessions.get(id)
        const data = live === undefined ? await this.ctx.sessionData.open(id, { mode: 'read' }) : undefined
        const header = live?.header ?? data!.header
        if (header.origin === 'subagent' || header.origin === 'side') continue
        const events = live === undefined ? await data!.readEvents() : await live.readEvents()
        const current = sessionDirectoryFrom(this.ctx.get('workingDirectory'), header, events, live)
        if (current !== path) continue
        if (!events.some(event => event.type === 'turn/start')) return { sessionId: id, headerCwd: header.cwd }
      } catch (error: unknown) {
        this.ctx.logger.warn('agentHub: cannot inspect reusable session ' + sessionId + ': '
          + (error instanceof Error ? error.message : String(error)))
      }
    }
    return undefined
  }

  async failCreation(
    sessionId: SessionId,
    handle: AgentHandle | undefined,
    error: unknown,
  ): Promise<never> {
    const errors: unknown[] = [error]
    if (handle !== undefined) {
      try {
        await this.relations.unbindSessionCheckout(String(handle.agent.id))
      } catch (bindingError: unknown) {
        errors.push(bindingError)
      }
      try {
        await handle.dispose()
      } catch (disposeError: unknown) {
        errors.push(disposeError)
      }
    }
    try {
      await this.archiveFailedSession(sessionId)
    } catch (archiveError: unknown) {
      errors.push(archiveError)
    }
    if (errors.length === 1) throw error
    throw new AggregateError(errors, 'Agent creation failed and cleanup also failed')
  }

  /** 失败创建留下的 Session 不供用户使用；DSH 只有归档语义，没有删除接口。 */
  async archiveFailedSession(sessionId: SessionId): Promise<void> {
    const registry = this.workspaces()
    if (registry === undefined) return
    if (await this.ctx.sessionPersistence.stat(sessionId) === undefined) return
    await registry.archiveSession(sessionId, { stopActivity: true })
  }

  /** 在项目 Workspace 下创建尚未绑定 Checkout 的原生 blank Session。 */
  async createPendingNativeSession(workspaceId: string): Promise<SessionId> {
    const controller: unknown = this.ctx.get('sessionController')
    if (!isSessionControllerLike(controller)) throw new TypeError('Host Session controller is unavailable')
    const requestedId = brandString<SessionId>('session-' + randomUUID())
    const created = await controller.create({ sessionId: requestedId, workspaceId })
    return brandString<SessionId>(String(created.sessionId))
  }

  /** 为新建 Checkout 流程创建一个项目 Workspace 下的 blank 原生会话并登记待创建状态。 */
  async beginPendingCheckout(workspaceId: string): Promise<{ readonly sessionId: string }> {
    const registry = this.workspaces()
    if (registry === undefined) throw new TypeError('workspace registry is unavailable; cannot begin checkout')
    if (!registry.list().some(workspace => workspace.id === workspaceId)) {
      throw new TypeError('unknown workspace ' + workspaceId)
    }
    let removedStale = false
    for (const entry of this.deps.pendingCheckouts.list().filter(candidate => candidate.workspaceId === workspaceId)) {
      if (await this.pendingSessionReusable(entry.sessionId)) return { sessionId: entry.sessionId }
      if (this.deps.pendingCheckouts.delete(entry.sessionId)) removedStale = true
    }
    if (removedStale) this.ctx.emit('agent-hub/state-changed')
    const sessionId = await this.createPendingNativeSession(workspaceId)
    const record = { workspaceId, title: null }
    this.deps.pendingCheckouts.set(String(sessionId), record)
    this.ctx.emit('agent-hub/state-changed')
    return { sessionId: String(sessionId) }
  }

  private async pendingSessionReusable(sessionId: string): Promise<boolean> {
    const registry = this.workspaces()
    if (registry?.archivedSessionIds.map(String).includes(sessionId) === true) return false
    const id = brandString<SessionId>(sessionId)
    if (this.ctx.sessions.get(id) === undefined
      && await this.ctx.sessionPersistence.stat(id) === undefined) return false
    try {
      const { events } = await readStoredSession(this.ctx, id)
      return !events.some(event => event.type === 'turn/start')
    } catch {
      return false
    }
  }

  /** 保存用户标题；发送首条消息前只更新待创建记录，Checkout 已创建时补齐标题。 */
  async finalizePendingCheckout(sessionId: string, title: string | null): Promise<{ readonly ok: true }> {
    const current = this.deps.pendingCheckouts.get(sessionId)
    if (current !== undefined) {
      const next: PendingCheckoutRecord = { workspaceId: current.workspaceId, title }
      this.deps.pendingCheckouts.set(sessionId, next)
      this.ctx.emit('agent-hub/state-changed')
      return { ok: true }
    }
    const checkout = this.relations.checkoutOfSession(sessionId)
    if (title !== null && checkout !== undefined && checkout.title === null) {
      await this.relations.putCheckout({ ...checkout, title })
      this.ctx.emit('agent-hub/state-changed')
    }
    return { ok: true }
  }

  listPendingCheckouts(): HubPendingCheckoutView[] {
    return this.deps.pendingCheckouts.list()
  }

  clearPendingCheckout(sessionId: string): void {
    this.deps.pendingCheckouts.delete(sessionId)
  }

  /** 首轮 turn/start 触发待建 Checkout 落盘；同会话并发事件共用一次单飞任务。 */
  handleTurnStart(session: Session): void {
    if (session.header.origin === 'subagent' || session.header.origin === 'side') return
    const sessionId = String(session.header.id)
    const pending = this.deps.pendingCheckouts.get(sessionId)
    if (pending === undefined && this.relations.checkoutOfSession(sessionId) !== undefined) return
    void this.completeCheckoutOnTurnStart(sessionId, session).catch((error: unknown) => {
      this.ctx.logger.warn('agentHub: failed to create checkout for session ' + sessionId + ': '
        + (error instanceof Error ? error.message : String(error)))
    })
  }

  completeCheckoutOnTurnStart(sessionId: string, session: Session): Promise<void> {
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

  private async finishCheckoutOnTurnStart(sessionId: string, session: Session): Promise<void> {
    if (this.relations.checkoutOfSession(sessionId) !== undefined) {
      if (this.deps.pendingCheckouts.delete(sessionId)) this.ctx.emit('agent-hub/state-changed')
      return
    }
    const registry = this.workspaces()
    if (registry?.archivedSessionIds.map(String).includes(sessionId) === true) {
      if (this.deps.pendingCheckouts.delete(sessionId)) this.ctx.emit('agent-hub/state-changed')
      return
    }
    const events = await session.readEvents()
    const cwd = sessionDirectoryFrom(this.ctx.get('workingDirectory'), session.header, events, session)
    if (cwd === undefined || cwd.length === 0) throw new Error('session has no working directory: ' + sessionId)
    const pending = this.deps.pendingCheckouts.get(sessionId)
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
    await this.relations.putCheckout(record)
    const hub = this.deps.findLiveHubAgent(brandString<SessionId>(sessionId))
    try {
      if (hub !== undefined) {
        if (!hub.isPendingCheckout()) throw new Error('Hub Session already has checkout binding: ' + sessionId)
        await hub.bindCheckout(record.id)
      } else {
        await this.relations.bindSessionCheckout(sessionId, record.id, session.header.createdAt)
      }
    } catch (error: unknown) {
      await this.relations.removeCheckout(record.id).catch(() => undefined)
      throw error
    }
    this.deps.pendingCheckouts.delete(sessionId)
    this.ctx.emit('agent-hub/state-changed')
  }

  listCheckouts(): readonly CheckoutRecord[] {
    return this.relations.listCheckouts()
  }

  /** 按目录、Workspace 与归档过滤 Checkout；分页与输出裁剪由工具层负责。 */
  async queryCheckouts(options: CheckoutListFilter = {}): Promise<readonly CheckoutRecord[]> {
    const includeArchived = options.includeArchived === true
    const cwd = options.cwd === undefined ? undefined : await canonicalExistingDirectory(options.cwd)
    let records = this.relations.listCheckouts()
    if (!includeArchived) records = records.filter(record => !record.archived)
    if (options.workspaceId !== undefined) {
      records = records.filter(record => record.workspaceId === options.workspaceId)
    }
    if (cwd !== undefined) records = records.filter(record => pathWithinWorkspace(record.path, cwd))
    return records
  }

  async renameCheckout(id: string, title: string | null): Promise<CheckoutRecord> {
    const current = this.relations.checkout(id)
    if (current === undefined) throw new Error('unknown checkout ' + id)
    const next: CheckoutRecord = { ...current, title }
    await this.relations.putCheckout(next)
    this.ctx.emit('agent-hub/state-changed')
    return next
  }

  async previewCheckoutArchive(id: string): Promise<HubCheckoutArchivePreview> {
    const current = this.relations.checkout(id)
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
      const current = this.relations.checkout(id)
      if (current === undefined) throw new Error('unknown checkout ' + id)
      if (archived) {
        if (current.archived) return current
        const registry = this.workspaces()
        if (registry === undefined) {
          const next: CheckoutRecord = { ...current, archived: true }
          await this.relations.putCheckout(next)
          this.ctx.emit('agent-hub/state-changed')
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
      await this.relations.putCheckout(next)
      this.ctx.emit('agent-hub/state-changed')
      const batch = this.relations.archiveBatchOf(id)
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
        await this.relations.setArchiveBatch(id, { ...batch, sessionIds: remaining })
        throw new Error('failed to unarchive checkout sessions: ' + remaining.join(', '), { cause: firstFailure })
      }
      await this.relations.clearArchiveBatch(id)
      this.ctx.emit('agent-hub/state-changed')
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
    const first = this.relations.sessionIdsOfCheckout(checkoutId)[0]
    if (first === undefined || !candidates.includes(first)) return [...candidates]
    return [...candidates.filter(sessionId => sessionId !== first), first]
  }

  private async archiveSessionDirect(sessionId: SessionId, options?: ArchiveSessionOptionsLike): Promise<void> {
    await archiveRegistrySessionDirect(this.workspaces(), sessionId, options)
  }

  /** 在已序列化的 Checkout 归档流程里归档成员并记录批次；失败回滚已归档成员。 */
  private async archiveCheckoutLocked(
    current: CheckoutRecord,
    ordered: readonly string[],
    registry: WorkspaceRegistryLike,
    stopActivity: boolean,
  ): Promise<CheckoutRecord> {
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
        await this.relations.setArchiveBatch(current.id, { sessionIds: archivedIds, archivedAt: Date.now() })
      } else {
        await this.relations.clearArchiveBatch(current.id)
      }
      const next: CheckoutRecord = { ...current, archived: true }
      await this.relations.putCheckout(next)
      this.ctx.emit('agent-hub/state-changed')
      return next
    } catch (error: unknown) {
      await this.rollbackCheckoutMembers(registry, current.id, archivedIds)
      this.ctx.emit('agent-hub/state-changed')
      throw error
    }
  }

  /** 判断归档请求是否来自某个未归档 Checkout 的首个绑定 Session。 */
  firstSessionCheckout(sessionId: string): string | undefined {
    const checkout = this.relations.checkoutOfSession(sessionId)
    if (checkout === undefined || checkout.archived) return undefined
    return this.relations.sessionIdsOfCheckout(checkout.id)[0] === sessionId ? checkout.id : undefined
  }

  /** 原生入口归档首会话时，按 Checkout 归档语义级联归档其余成员并最后归档首会话。 */
  async archiveFirstSessionForRegistry(
    sessionId: SessionId,
    options: ArchiveSessionOptionsLike,
  ): Promise<void> {
    await this.serializeCheckoutArchive(async () => {
      const checkout = this.relations.checkoutOfSession(String(sessionId))
      const registry = this.workspaces()
      if (checkout === undefined || checkout.archived || registry === undefined) {
        await this.archiveSessionDirect(sessionId, options)
        return
      }
      const ids = this.relations.sessionIdsOfCheckout(checkout.id)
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
      const found = await this.ctx.waterfall(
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
    const archived = new Set(registry.archivedSessionIds.map(String))
    const candidates: string[] = []
    for (const sessionId of this.relations.sessionIdsOfCheckout(checkoutId)) {
      if (archived.has(sessionId)) continue
      if (!await this.sessionExists(sessionId)) continue
      candidates.push(sessionId)
    }
    return candidates
  }

  private async sessionExists(sessionId: string): Promise<boolean> {
    const id = brandString<SessionId>(sessionId)
    if (this.ctx.sessions.get(id) !== undefined) return true
    return await this.ctx.sessionPersistence.stat(id) !== undefined
  }

  private async activeCheckoutSessions(
    sessionIds: readonly string[],
  ): Promise<{ sessionId: string; activities: HubCheckoutActivity[] }[]> {
    const active: { sessionId: string; activities: HubCheckoutActivity[] }[] = []
    for (const sessionId of sessionIds) {
      const activities = await this.ctx.waterfall(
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
    registry: WorkspaceRegistryLike,
    checkoutId: string,
    archivedIds: readonly string[],
  ): Promise<void> {
    await this.relations.clearArchiveBatch(checkoutId)
    for (const sessionId of archivedIds) {
      try {
        await registry.unarchiveSession(brandString<SessionId>(sessionId))
      } catch (error: unknown) {
        this.ctx.logger.warn('agentHub: failed to roll back archived checkout session ' + sessionId + ': ' + String(error))
      }
    }
  }

  /** 插件加载时扫描已存 Session，为未绑定主会话恢复 Checkout 归属。 */
  async bootstrapCheckoutBindings(): Promise<void> {
    await runCheckoutBootstrap({
      ctx: this.ctx,
      relations: this.relations,
      createCheckout: options => this.registerCheckout(options),
    })
  }
}
