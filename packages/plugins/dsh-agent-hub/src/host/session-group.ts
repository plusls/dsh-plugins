/** Session 归属树、Owner 解析、草稿提交与级联归档管理。 */

import { randomUUID } from 'node:crypto'
import { relative, sep, isAbsolute } from 'node:path'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import {
  WorkspaceActiveSessionError,
  WorkspaceActiveSessionsError,
  type SessionActivity,
  type WorkspaceId,
} from '@deepseek-ai/dsh-workspace'
import { z } from 'zod'
import type { SessionOwner } from '../shared/schema/hub.ts'
import { sameSessionOwner } from '../shared/session-owner.ts'
import {
  isSessionControllerLike,
  type SessionControllerLike,
  type WorkspaceLike,
  type WorkspaceRegistryLike,
  workspaceDirectoryOf,
} from './ambient.ts'
import { composeNativeAgentSetup, nativeAgentOptionsOf } from './native-session.ts'
import { type DraftCoordinator, type DraftSessionRecord } from './draft-coordinator.ts'
import { clearForgeWorktreeRequest, openForgeWorktreeRequestOf } from './records.ts'
import type { HubRelations } from './relations.ts'
import { sessionDirectoryFrom, liveSessionDirectory } from './session-directory.ts'
import { readHubSession } from './session-read.ts'
import { inboxHasPendingInput, inboxMessagesHavePendingInput } from './inbox.ts'
import {
  installWorkspaceArchiveBridge,
  type WorkspaceArchiveBridge,
} from './dsh-compat/workspace-archive-bridge.ts'

export interface CreationTarget {
  readonly owner: SessionOwner
  readonly workspace: WorkspaceLike
  readonly workspaceId: string
  readonly cwd: string
  readonly parentSessionId: string | null
}

export interface SessionGroupManagerDeps {
  readonly ctx: Context
  readonly relations: HubRelations
  readonly drafts: DraftCoordinator
}

export interface StartNativeGroupSessionOptions {
  readonly target: CreationTarget
  readonly sessionId?: SessionId
  readonly agentPreset?: string | undefined
  readonly signal?: AbortSignal | undefined
  readonly prepare: (agent: Agent, sessionId: SessionId) => Promise<void>
  readonly start: (sessionId: SessionId) => Promise<void>
}

export interface ArchiveSessionOptionsLike {
  readonly stopActivity?: boolean
}

/** 成员关系提交后发生的失败：保留现场，同时带上实际 Session ID。 */
export class CommittedCreationError extends Error {
  constructor(
    readonly sessionId: string,
    cause: unknown,
  ) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    super('creation committed (sessionId=' + sessionId + '): ' + detail, { cause })
    this.name = 'CommittedCreationError'
  }
}

const worktreeCreatedSchema = z.object({ path: z.string().min(1) })
const legacyWorktreeSchema = z.object({
  action: z.literal('created'),
  worktree: z.object({ path: z.string().min(1) }),
})

function pathWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

function worktreePathsFromEvents(events: readonly SessionEvent[]): string[] {
  const paths: string[] = []
  for (const event of events) {
    const record = pluginRecordOf(event)
    if (record === undefined) continue
    if (record.type === 'plugin:worktree/created' || record.type === 'plugin:worktree/entered') {
      const parsed = worktreeCreatedSchema.safeParse(record.data)
      if (parsed.success) paths.push(parsed.data.path)
      continue
    }
    if (record.type === 'plugin:client-ui-forge/worktree') {
      const parsed = legacyWorktreeSchema.safeParse(record.data)
      if (parsed.success) paths.push(parsed.data.worktree.path)
    }
  }
  return paths
}

function activityList(activities: readonly SessionActivity[]): SessionActivity[] {
  return activities.map((entry) => ({
    kind: entry.kind,
    ...(entry.items === undefined
      ? {}
      : {
          items: entry.items.map((item) => ({
            id: item.id,
            ...(item.label === undefined ? {} : { label: item.label }),
          })),
        }),
  }))
}

export class SessionGroupManager {
  private operationTail: Promise<unknown> = Promise.resolve()
  private archiveBridge: WorkspaceArchiveBridge | undefined
  private draftCompletions = new Map<string, Promise<void>>()

  constructor(private readonly deps: SessionGroupManagerDeps) {}

  private get ctx(): Context {
    return this.deps.ctx
  }

  private get relations(): HubRelations {
    return this.deps.relations
  }

  private registry(): WorkspaceRegistryLike | undefined {
    return this.ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.operationTail.then(task, task)
    this.operationTail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private async sessionExists(sessionId: string): Promise<boolean> {
    if (this.ctx.agents.get(brandString<SessionId>(sessionId)) !== undefined) return true
    return (await this.ctx.sessionPersistence.stat(brandString<SessionId>(sessionId))) !== undefined
  }

  /** 从 session 自身开始沿管辖父链向上，返回 [session, parent, ...] 并拒绝环。 */
  parentChain(sessionId: string): string[] {
    const chain: string[] = []
    const seen = new Set<string>()
    let current: string | undefined = sessionId
    while (current !== undefined) {
      if (seen.has(current)) throw new Error('session_group cycle detected at ' + current)
      seen.add(current)
      chain.push(current)
      current = this.relations.sessionGroupParentOf(current)
    }
    return chain
  }

  /** 草稿壳尚未提交，不能作为正式会话或另一张草稿的 owner。 */
  private assertOwnerNotDraft(sessionId: string): void {
    for (const id of this.parentChain(sessionId)) {
      if (this.deps.drafts.get(id) !== undefined) {
        throw new Error('uncommitted draft session cannot own another session: ' + id)
      }
    }
  }

  /** 仍拥有其他草稿或正式下级的空白会话不能借作草稿壳，避免归属成环和级联归档下级。 */
  private ownsOtherSessions(sessionId: string): boolean {
    if (this.relations.directChildrenOf(sessionId).length > 0) return true
    return this.deps.drafts
      .list()
      .some((draft) => draft.owner.kind === 'agent' && draft.owner.sessionId === sessionId)
  }

  /** 优先取会话自身 Workspace 成员关系，否则沿父链找到根 Workspace。 */
  inheritedWorkspaceOf(sessionId: string): WorkspaceLike | undefined {
    const registry = this.registry()
    if (registry === undefined) return undefined
    for (const id of this.parentChain(sessionId)) {
      const workspace = registry.resolveBySession(brandString<SessionId>(id))
      if (workspace !== undefined) return workspace
    }
    return undefined
  }

  inheritedWorkspaceIdOf(sessionId: string): string | null {
    return this.inheritedWorkspaceOf(sessionId)?.id ?? null
  }

  /** 源会话当前是否位于插件管理的 worktree 中；有则返回该 worktree 路径。 */
  async inheritedWorktreeCwdOf(sessionId: string): Promise<string | undefined> {
    return await this.worktreeCwdForOwner(sessionId)
  }

  ownerOfSession(sessionId: string): SessionOwner | undefined {
    const parent = this.relations.sessionGroupParentOf(sessionId)
    if (parent !== undefined) return { kind: 'agent', sessionId: parent }
    const workspace = this.registry()?.resolveBySession(brandString<SessionId>(sessionId))
    return workspace === undefined ? undefined : { kind: 'workspace', workspaceId: workspace.id }
  }

  private archivedSet(): Set<string> {
    return new Set((this.registry()?.archivedSessionIds ?? []).map(String))
  }

  private assertNotArchivedChain(sessionId: string, role: string): void {
    const archived = this.archivedSet()
    for (const id of this.parentChain(sessionId)) {
      if (archived.has(id)) {
        throw new Error(
          role === 'session' && id === sessionId
            ? 'session is archived: ' + sessionId
            : role + ' has an archived ancestor session: ' + id,
        )
      }
    }
  }

  /** 读取会话当前目录与日志中记录的 worktree 路径，供 owner 链上的 worktree 继承判断使用。 */
  private async sessionWorktreeInfo(
    sessionId: string,
  ): Promise<{ current: string | undefined; paths: string[] }> {
    const id = brandString<SessionId>(sessionId)
    const live = this.ctx.agents.get(id)
    const workingDirectory = this.ctx.get('workingDirectory')
    let events: readonly SessionEvent[]
    let current: string | undefined
    if (live !== undefined) {
      events = live.session.snapshotEvents()
      current =
        workingDirectory === undefined
          ? (liveSessionDirectory(undefined, live.session) ?? undefined)
          : workingDirectory.get(live.session)
    } else {
      const stored = await readHubSession(this.ctx, id)
      events = stored.events
      current = sessionDirectoryFrom(workingDirectory, stored.header, stored.events)
    }
    const paths = worktreePathsFromEvents(events)
    const service = this.ctx.get('worktrees')
    if (live !== undefined && service?.sessionState !== undefined) {
      try {
        const created = service.sessionState(live.session).created?.path
        if (created !== undefined) paths.push(created)
      } catch {
        // projection 尚未可用时继续按日志读取。
      }
    }
    return { current, paths }
  }

  /** 结合 worktree 插件状态计算 owner Agent 的初始 cwd；按 owner 链上包含当前目录的最长 worktree 路径决定。 */
  private async worktreeCwdForOwner(ownerSessionId: string): Promise<string | undefined> {
    if (this.ctx.get('worktrees') === undefined) return undefined
    const owner = await this.sessionWorktreeInfo(ownerSessionId)
    if (owner.current === undefined) return undefined
    const candidates = new Set(owner.paths)
    for (const ancestorId of this.parentChain(ownerSessionId).slice(1)) {
      const info = await this.sessionWorktreeInfo(ancestorId)
      for (const path of info.paths) candidates.add(path)
    }
    let matched: string | undefined
    for (const path of candidates) {
      if (!pathWithin(path, owner.current)) continue
      if (matched === undefined || path.length > matched.length) matched = path
    }
    return matched
  }

  async resolveCreationTarget(
    owner: SessionOwner | undefined,
    callerSessionId?: string,
  ): Promise<CreationTarget> {
    const registry = this.registry()
    if (registry === undefined) throw new TypeError('workspace registry is unavailable')
    const resolvedOwner: SessionOwner =
      owner ??
      (callerSessionId === undefined
        ? (() => {
            throw new TypeError('owner is required when no Session is calling')
          })()
        : { kind: 'agent', sessionId: callerSessionId })
    if (resolvedOwner.kind === 'workspace') {
      const workspace = registry
        .list()
        .find((candidate) => candidate.id === resolvedOwner.workspaceId)
      if (workspace === undefined)
        throw new TypeError('unknown workspace ' + resolvedOwner.workspaceId)
      return {
        owner: resolvedOwner,
        workspace,
        workspaceId: workspace.id,
        cwd: workspaceDirectoryOf(registry, workspace),
        parentSessionId: null,
      }
    }
    const parentId = resolvedOwner.sessionId
    this.assertOwnerNotDraft(parentId)
    if (!(await this.sessionExists(parentId))) {
      throw new Error('owner session does not exist: ' + parentId)
    }
    this.assertNotArchivedChain(parentId, 'owner')
    const chain = this.parentChain(parentId)
    let workspace: WorkspaceLike | undefined
    for (const id of chain) {
      workspace = registry.resolveBySession(brandString<SessionId>(id))
      if (workspace !== undefined) break
    }
    if (workspace === undefined) {
      throw new Error('owner session has no inherited workspace: ' + parentId)
    }
    let cwd = workspaceDirectoryOf(registry, workspace)
    const worktree = await this.worktreeCwdForOwner(parentId)
    if (worktree !== undefined) cwd = worktree
    return {
      owner: resolvedOwner,
      workspace,
      workspaceId: workspace.id,
      cwd,
      parentSessionId: parentId,
    }
  }

  /** 提交创建归属；返回失败时把本次归属变更恢复原状的清理函数。 */
  async bindCreatedSession(
    sessionId: string,
    target: CreationTarget,
  ): Promise<() => Promise<void>> {
    return await this.serialize(async () => {
      const registry = this.registry()
      if (registry === undefined) throw new TypeError('workspace registry is unavailable')
      const id = brandString<SessionId>(sessionId)
      if (target.owner.kind === 'agent') {
        if (target.owner.sessionId === sessionId) throw new Error('a session cannot own itself')
        if (!(await this.sessionExists(target.owner.sessionId))) {
          throw new Error('owner session does not exist: ' + target.owner.sessionId)
        }
        this.assertNotArchivedChain(target.owner.sessionId, 'owner')
        if (this.parentChain(target.owner.sessionId).includes(sessionId)) {
          throw new Error('a session cannot be owned by its descendant: ' + target.owner.sessionId)
        }
        const existing = registry.resolveBySession(id)
        const previousParent = this.relations.sessionGroupParentOf(sessionId)
        await this.relations.setSessionGroupParent(sessionId, target.owner.sessionId)
        if (existing !== undefined) {
          try {
            await existing.detachSession(id)
          } catch (error: unknown) {
            try {
              if (previousParent === undefined) {
                await this.relations.clearSessionGroupParent(sessionId)
              } else {
                await this.relations.setSessionGroupParent(sessionId, previousParent)
              }
            } catch (rollbackError: unknown) {
              throw new AggregateError(
                [error, rollbackError],
                'binding session failed and restoring its previous owner also failed',
                { cause: rollbackError },
              )
            }
            throw error
          }
        }
        this.ctx.emit('agent-hub/state-changed')
        return async () => {
          await this.relations.clearSessionGroupParent(sessionId)
          if (existing !== undefined) await existing.attachSession(id)
        }
      }
      const workspace = registry.list().find((candidate) => candidate.id === target.workspaceId)
      if (workspace === undefined) throw new TypeError('unknown workspace ' + target.workspaceId)
      const existing = registry.resolveBySession(id)
      if (existing?.id === workspace.id) return async () => {}
      if (existing !== undefined) {
        throw new Error('session already belongs to another workspace: ' + existing.id)
      }
      await workspace.attachSession(id)
      this.ctx.emit('agent-hub/state-changed')
      return async () => {
        await workspace.detachSession(id)
      }
    })
  }

  async changeOwner(
    sessionId: string,
    owner: SessionOwner,
  ): Promise<{ readonly sessionId: string; readonly owner: SessionOwner }> {
    return await this.serialize(async () => {
      const registry = this.registry()
      if (registry === undefined) throw new TypeError('workspace registry is unavailable')
      if (this.deps.drafts.get(sessionId) !== undefined) {
        throw new Error('cannot change owner of an uncommitted draft session: ' + sessionId)
      }
      if (!(await this.sessionExists(sessionId))) {
        throw new Error('session does not exist: ' + sessionId)
      }
      this.assertNotArchivedChain(sessionId, 'session')
      this.assertOwnerNotDraft(sessionId)
      const sourceWorkspace = this.inheritedWorkspaceOf(sessionId)
      if (sourceWorkspace === undefined) {
        throw new Error('session has no inherited workspace: ' + sessionId)
      }
      if (owner.kind === 'agent') {
        if (owner.sessionId === sessionId) throw new Error('a session cannot own itself')
        if (!(await this.sessionExists(owner.sessionId))) {
          throw new Error('target owner session does not exist: ' + owner.sessionId)
        }
        this.assertNotArchivedChain(owner.sessionId, 'target owner')
        this.assertOwnerNotDraft(owner.sessionId)
        const targetChain = this.parentChain(owner.sessionId)
        if (targetChain.includes(sessionId)) {
          throw new Error('cannot move a session under its own descendant: ' + owner.sessionId)
        }
        const targetWorkspace = this.inheritedWorkspaceOf(owner.sessionId)
        if (targetWorkspace === undefined) {
          throw new Error('target owner has no inherited workspace: ' + owner.sessionId)
        }
        if (targetWorkspace.id !== sourceWorkspace.id) {
          throw new Error('cross-workspace owner change is not supported')
        }
        const previousParent = this.relations.sessionGroupParentOf(sessionId)
        await this.relations.setSessionGroupParent(sessionId, owner.sessionId)
        const existingWorkspace = registry.resolveBySession(brandString<SessionId>(sessionId))
        if (existingWorkspace !== undefined) {
          try {
            await existingWorkspace.detachSession(brandString<SessionId>(sessionId))
          } catch (error: unknown) {
            try {
              if (previousParent === undefined) {
                await this.relations.clearSessionGroupParent(sessionId)
              } else {
                await this.relations.setSessionGroupParent(sessionId, previousParent)
              }
            } catch (rollbackError: unknown) {
              throw new AggregateError(
                [error, rollbackError],
                'changing owner failed and restoring the previous owner also failed',
                { cause: rollbackError },
              )
            }
            throw error
          }
        }
        this.ctx.emit('agent-hub/state-changed')
        return { sessionId, owner }
      }
      const targetWorkspace = registry
        .list()
        .find((candidate) => candidate.id === owner.workspaceId)
      if (targetWorkspace === undefined)
        throw new TypeError('unknown workspace ' + owner.workspaceId)
      if (targetWorkspace.id !== sourceWorkspace.id) {
        throw new Error('cross-workspace owner change is not supported')
      }
      const previousParent = this.relations.sessionGroupParentOf(sessionId)
      const existingWorkspace = registry.resolveBySession(brandString<SessionId>(sessionId))
      if (existingWorkspace?.id === targetWorkspace.id && previousParent === undefined) {
        return { sessionId, owner }
      }
      if (existingWorkspace !== undefined && existingWorkspace.id !== targetWorkspace.id) {
        throw new Error('cross-workspace owner change is not supported')
      }
      let attached = false
      if (existingWorkspace === undefined) {
        await targetWorkspace.attachSession(brandString<SessionId>(sessionId))
        attached = true
      }
      if (previousParent !== undefined) {
        try {
          await this.relations.clearSessionGroupParent(sessionId)
        } catch (error: unknown) {
          if (attached) {
            try {
              await targetWorkspace.detachSession(brandString<SessionId>(sessionId))
            } catch (rollbackError: unknown) {
              throw new AggregateError(
                [error, rollbackError],
                'changing owner failed and detaching the newly attached workspace also failed',
                { cause: rollbackError },
              )
            }
          }
          throw error
        }
      }
      this.ctx.emit('agent-hub/state-changed')
      return { sessionId, owner }
    })
  }

  async createStartedNativeSession(
    options: StartNativeGroupSessionOptions,
  ): Promise<{ readonly sessionId: SessionId }> {
    const { target } = options
    const requestedId = options.sessionId ?? brandString<SessionId>('session-' + randomUUID())
    let actual: SessionId | undefined
    let nativeHandle: AgentHandle | undefined
    let workspaceRollback: (() => Promise<void>) | undefined
    let committed = false
    try {
      const controller: unknown = this.ctx.get('sessionController')
      let sessionController: SessionControllerLike | undefined
      if (controller !== undefined) {
        if (!isSessionControllerLike(controller)) {
          throw new TypeError('Host Session controller has an unsupported shape')
        }
        sessionController = controller
      }
      if (sessionController !== undefined) {
        const created =
          target.owner.kind === 'workspace'
            ? await sessionController.create({
                sessionId: requestedId,
                workspaceId: target.workspaceId,
                ...(options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset }),
              })
            : await sessionController.create({
                sessionId: requestedId,
                cwd: target.cwd,
                ...(options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset }),
              })
        actual = brandString<SessionId>(String(created.sessionId))
        if (target.owner.kind === 'workspace') {
          const createdId = actual
          workspaceRollback = async () => {
            await target.workspace.detachSession(createdId)
          }
        }
      } else {
        const { setup, resolvedPresetId } = await composeNativeAgentSetup(
          this.ctx,
          options.agentPreset,
        )
        nativeHandle = await this.ctx.agents.create({
          sessionId: requestedId,
          meta: {
            cwd: target.cwd,
            ...(resolvedPresetId === undefined ? {} : { agentPreset: resolvedPresetId }),
          },
          agentOptions: nativeAgentOptionsOf(this.ctx),
          setup,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        })
        actual = brandString<SessionId>(String(nativeHandle.agent.id))
        if (target.owner.kind === 'workspace') {
          await target.workspace.attachSession(actual)
          const createdId = actual
          workspaceRollback = async () => {
            await target.workspace.detachSession(createdId)
          }
        }
      }
      if (actual === undefined) throw new TypeError('native Session was not created')
      const agent = this.ctx.agents.get(actual)
      if (agent === undefined) throw new TypeError('native Session agent is unavailable: ' + actual)
      await options.prepare(agent, actual)
      if (target.owner.kind === 'agent') {
        await this.bindCreatedSession(String(actual), target)
      }
      committed = true
      await options.start(actual)
      this.ctx.emit('agent-hub/state-changed')
      return { sessionId: actual }
    } catch (error: unknown) {
      const errors: unknown[] = [error]
      if (committed && actual !== undefined) {
        throw new CommittedCreationError(String(actual), error)
      }
      if (workspaceRollback !== undefined) {
        try {
          await workspaceRollback()
        } catch (cleanupError: unknown) {
          errors.push(cleanupError)
        }
      }
      if (actual !== undefined) {
        try {
          await this.archiveFailedSession(actual)
        } catch (cleanupError: unknown) {
          errors.push(cleanupError)
        }
      }
      if (nativeHandle !== undefined) {
        try {
          await nativeHandle.dispose()
        } catch (cleanupError: unknown) {
          errors.push(cleanupError)
        }
      }
      if (errors.length === 1) throw error
      throw new AggregateError(errors, 'native session creation failed and cleanup also failed', {
        cause: error,
      })
    }
  }

  async archiveFailedSession(sessionId: SessionId): Promise<void> {
    const registry = this.registry()
    if (registry === undefined) return
    if ((await this.ctx.sessionPersistence.stat(sessionId)) === undefined) return
    if (registry.archivedSessionIds.includes(sessionId)) return
    const direct = this.archiveBridge?.archiveSessionDirect
    if (direct !== undefined) await direct(sessionId, { stopActivity: true })
    else await registry.archiveSession(sessionId, { stopActivity: true })
  }

  async failCreation(
    sessionId: SessionId,
    handle: AgentHandle | undefined,
    error: unknown,
  ): Promise<never> {
    const errors: unknown[] = [error]
    const committed = this.relations.adapterSession(String(sessionId)) !== undefined
    if (committed) throw new CommittedCreationError(String(sessionId), error)
    try {
      await this.relations.deleteUncommittedSessionArtifacts(String(sessionId))
    } catch (cleanupError: unknown) {
      errors.push(cleanupError)
    }
    try {
      await this.archiveFailedSession(sessionId)
    } catch (archiveError: unknown) {
      errors.push(archiveError)
    }
    if (handle !== undefined) {
      try {
        await handle.dispose()
      } catch (disposeError: unknown) {
        errors.push(disposeError)
      }
    }
    if (errors.length === 1) throw error
    throw new AggregateError(errors, 'Agent creation failed and cleanup also failed')
  }

  private async createPlaceholderSession(target: CreationTarget): Promise<SessionId> {
    const requestedId = brandString<SessionId>('session-' + randomUUID())
    const controller = this.sessionController()
    if (controller !== undefined) {
      const created = await controller.create({
        sessionId: requestedId,
        workspaceId: target.workspaceId,
      })
      const actual = created.sessionId
      await this.attachWorkspaceIfNeeded(actual, target.workspace)
      return actual
    }
    const registry = this.registry()
    if (registry === undefined) throw new TypeError('workspace registry is unavailable')
    const { setup, resolvedPresetId } = await composeNativeAgentSetup(this.ctx, undefined)
    const handle = await this.ctx.agents.create({
      sessionId: requestedId,
      meta: {
        cwd: workspaceDirectoryOf(registry, target.workspace),
        ...(resolvedPresetId === undefined ? {} : { agentPreset: resolvedPresetId }),
      },
      agentOptions: nativeAgentOptionsOf(this.ctx),
      setup,
    })
    try {
      const sessionId = handle.agent.session.header.id
      await this.attachWorkspaceIfNeeded(sessionId, target.workspace)
      return sessionId
    } catch (error: unknown) {
      await handle.dispose().catch(() => undefined)
      await this.archiveFailedSession(requestedId).catch(() => undefined)
      throw error
    }
  }

  private sessionController(): SessionControllerLike | undefined {
    const controller: unknown = this.ctx.get('sessionController')
    if (controller === undefined) return undefined
    if (!isSessionControllerLike(controller)) {
      throw new TypeError('Host Session controller has an unsupported shape')
    }
    return controller
  }

  private async attachWorkspaceIfNeeded(
    sessionId: string,
    workspace: WorkspaceLike,
  ): Promise<void> {
    if (workspace.sessionIds.some((id) => id === sessionId)) return
    await workspace.attachSession(brandString<SessionId>(sessionId))
  }

  /**
   * 为草稿页准备一张目标 Workspace 主目录下的空白 DSH 壳会话。
   * 原生草稿的首条消息直接落在壳上并把壳提交为正式会话；adapter 草稿提交时新建 adapter 会话，壳保持空白继续复用。
   */
  async beginDraftSession(owner: SessionOwner): Promise<{ readonly sessionId: string }> {
    const target = await this.resolveCreationTarget(owner)
    return await this.deps.drafts.serialize('draft-shells:' + target.workspaceId, async () => {
      const excluded = new Set(owner.kind === 'agent' ? this.parentChain(owner.sessionId) : [])
      const archived = this.archivedSet()
      for (const entry of this.deps.drafts.list()) {
        const draftWorkspaceId =
          entry.owner.kind === 'workspace'
            ? entry.owner.workspaceId
            : this.inheritedWorkspaceIdOf(entry.owner.sessionId)
        if (draftWorkspaceId !== target.workspaceId) {
          await this.removeStaleDraft(entry.sessionId)
          continue
        }
        if (!sameSessionOwner(entry.owner, owner)) continue
        if (this.deps.drafts.isBusy('session:' + entry.sessionId)) continue
        const reused = await this.tryReuseDraftForOwner(entry.sessionId, target, archived)
        if (reused !== undefined) return reused
      }
      const headers = await this.draftSessionHeaders()
      for (const candidate of target.workspace.sessionIds) {
        if (archived.has(candidate)) continue
        if (excluded.has(candidate)) continue
        if (this.deps.drafts.get(candidate) !== undefined) continue
        if (this.relations.adapterSession(candidate) !== undefined) continue
        if (this.relations.sessionGroupParentOf(candidate) !== undefined) continue
        if (this.ownsOtherSessions(candidate)) continue
        const reused = await this.tryReuseBlankShell(
          candidate,
          owner,
          target,
          excluded,
          archived,
          headers,
        )
        if (reused !== undefined) return reused
      }
      const sessionId = await this.createPlaceholderSession(target)
      await this.enterShellDirectory(sessionId, target.cwd)
      return this.registerDraftSession(sessionId, owner)
    })
  }

  /** 清理已归档或会话已不存在的草稿记录；返回 true 表示本次已移除。调用方负责需要串行的场景持锁。 */
  private async removeStaleDraft(sessionId: string): Promise<boolean> {
    if (this.deps.drafts.get(sessionId) === undefined) return false
    if (!this.archivedSet().has(sessionId) && (await this.sessionExists(sessionId))) return false
    this.deps.drafts.delete(sessionId)
    this.ctx.emit('agent-hub/state-changed')
    return true
  }

  /** 读取所有会话头，供冷壳候选在读取日志前检查目录与 origin。 */
  private async draftSessionHeaders(): Promise<ReadonlyMap<string, SessionHeader>> {
    const headers = new Map<string, SessionHeader>()
    try {
      for (const record of await this.ctx.sessionQuery.listSessions()) {
        headers.set(String(record.header.id), record.header)
      }
    } catch (error: unknown) {
      this.ctx.logger.warn(
        'agentHub: failed to list sessions for draft reuse: ' +
          (error instanceof Error ? error.message : String(error)),
      )
    }
    return headers
  }

  /** 冷会话只有投影缓存明确标记空白时才读取日志并尝试唤醒。 */
  private cachedBlankMetadata(header: SessionHeader): boolean {
    const snapshot = this.ctx.sessionProjections.getProjectionsFromCache(header, [
      'sessionListMetadata',
    ])
    return snapshot?.values?.sessionListMetadata?.blank === true
  }

  /** 壳是否已有运行中的轮次、turn/start 或真实待处理输入；系统通知不算。 */
  private shellHasStartedWork(agent: Agent): boolean {
    if (agent.status === 'running') return true
    const events = agent.session.snapshotEvents()
    if (events.some((event) => event.type === 'turn/start')) return true
    const options = { ignoreSystemNotices: true }
    if (
      inboxMessagesHavePendingInput(agent.inbox.nextTurn, options) ||
      inboxMessagesHavePendingInput(agent.inbox.nextStep, options)
    ) {
      return true
    }
    return inboxHasPendingInput(events, options)
  }

  /** 已加载壳必须仍为空白且没有运行中的轮次或真实待处理输入；系统通知不阻止复用。 */
  private isLiveBlankAgent(agent: Agent, archived: ReadonlySet<string>): boolean {
    if (archived.has(agent.session.header.id)) return false
    if (agent.session.header.origin === 'subagent' || agent.session.header.origin === 'side') {
      return false
    }
    return !this.shellHasStartedWork(agent)
  }

  /** 未在草稿中的空白壳只接受创建期事件，交互写入过的脏壳留给 DSH 自己管理而不复用。 */
  private isCleanShellEvents(events: readonly SessionEvent[]): boolean {
    let permission = false
    let sandbox = false
    let approval = false
    for (const event of events) {
      switch (event.type) {
        case 'session/end-seed':
        case 'workspace-root/change':
        case 'agent/inbox/spliced':
          continue
        case 'permission/preset':
          if (permission) return false
          permission = true
          continue
        case 'sandbox/mode':
          if (sandbox) return false
          sandbox = true
          continue
        case 'approval/policy':
          if (approval) return false
          approval = true
          continue
        default: {
          const record = pluginRecordOf(event)
          if (record?.type === 'plugin:exec-host-policy/allowed-hosts') continue
          if (
            record?.type === 'plugin:worktree/request' ||
            record?.type === 'plugin:client-ui-forge/worktree'
          )
            continue
          return false
        }
      }
    }
    return (
      openForgeWorktreeRequestOf(events) === undefined &&
      !inboxHasPendingInput(events, { ignoreSystemNotices: true })
    )
  }

  /** 同一 owner 的现有草稿保持原壳与已有运行时配置。 */
  private async tryReuseDraftForOwner(
    sessionId: string,
    target: CreationTarget,
    archived: ReadonlySet<string>,
  ): Promise<{ readonly sessionId: string } | undefined> {
    return await this.deps.drafts.serialize('session:' + sessionId, async () => {
      if (this.deps.drafts.get(sessionId) === undefined) return undefined
      if (await this.removeStaleDraft(sessionId)) return undefined
      const agent = this.ctx.agents.get(brandString<SessionId>(sessionId))
      if (agent === undefined || !this.isLiveBlankAgent(agent, archived)) return undefined
      const registry = this.registry()
      if (registry === undefined) return undefined
      const shellWorkspace = registry.resolveBySession(brandString<SessionId>(sessionId))
      if (shellWorkspace?.id !== target.workspace.id) return undefined
      if (agent.session.header.cwd !== workspaceDirectoryOf(registry, target.workspace)) {
        return undefined
      }
      await this.enterShellDirectory(sessionId, target.cwd)
      return { sessionId }
    })
  }

  /** 尝试复用 Workspace 中未在草稿里的空白壳，包括冷会话；返回 undefined 表示跳过该候选。 */
  private async tryReuseBlankShell(
    sessionId: string,
    owner: SessionOwner,
    target: CreationTarget,
    excluded: ReadonlySet<string>,
    archived: ReadonlySet<string>,
    headers: ReadonlyMap<string, SessionHeader>,
  ): Promise<{ readonly sessionId: string } | undefined> {
    if (excluded.has(sessionId)) return undefined
    if (this.deps.drafts.isBusy('session:' + sessionId)) return undefined
    return await this.deps.drafts.serialize('session:' + sessionId, async () => {
      if (this.deps.drafts.get(sessionId) !== undefined) return undefined
      if (this.ownsOtherSessions(sessionId)) return undefined
      const registry = this.registry()
      if (registry === undefined) return undefined
      const workspaceDirectory = workspaceDirectoryOf(registry, target.workspace)
      const live = this.ctx.agents.get(brandString<SessionId>(sessionId))
      let actualId: string
      if (live !== undefined) {
        if (live.session.header.cwd !== workspaceDirectory) return undefined
        if (!this.isLiveBlankAgent(live, archived)) return undefined
        if (!this.isCleanShellEvents(live.session.snapshotEvents())) return undefined
        actualId = sessionId
      } else {
        const header = headers.get(sessionId)
        if (header === undefined) return undefined
        if (header.cwd !== workspaceDirectory) return undefined
        if (header.origin === 'subagent' || header.origin === 'side') return undefined
        if (!this.cachedBlankMetadata(header)) return undefined
        let events: readonly SessionEvent[]
        try {
          events = (await readHubSession(this.ctx, brandString<SessionId>(sessionId))).events
        } catch (error: unknown) {
          if (
            error instanceof SessionQueryError &&
            error.code === 'SESSION_QUERY_SESSION_NOT_FOUND'
          ) {
            return undefined
          }
          this.ctx.logger.warn(
            'agentHub: skipping draft shell candidate ' +
              sessionId +
              ': ' +
              (error instanceof Error ? error.message : String(error)),
          )
          return undefined
        }
        if (!this.isCleanShellEvents(events)) return undefined
        const controller = this.sessionController()
        if (controller === undefined) return undefined
        let createdId: SessionId
        try {
          const created = await controller.create({
            sessionId: brandString<SessionId>(sessionId),
            workspaceId: target.workspaceId,
          })
          createdId = created.sessionId
        } catch (error: unknown) {
          this.ctx.logger.warn(
            'agentHub: failed to wake draft shell ' +
              sessionId +
              ': ' +
              (error instanceof Error ? error.message : String(error)),
          )
          return undefined
        }
        const woken = this.ctx.agents.get(createdId)
        if (woken === undefined || !this.isLiveBlankAgent(woken, archived)) return undefined
        actualId = String(createdId)
      }
      await this.enterShellDirectory(actualId, target.cwd)
      this.deps.drafts.set(actualId, { owner, runtime: { kind: 'dsh' }, config: null })
      this.ctx.emit('agent-hub/state-changed')
      return { sessionId: actualId }
    })
  }

  /** 把壳会话当前目录切到 owner 解析出的目标目录；header.cwd 始终保留 Workspace 主目录。 */
  private async enterShellDirectory(sessionId: string, cwd: string): Promise<void> {
    const agent = this.ctx.agents.get(brandString<SessionId>(sessionId))
    if (agent === undefined) return
    const workingDirectory = this.ctx.get('workingDirectory')
    if (workingDirectory !== undefined) {
      if (workingDirectory.get(agent.session) !== cwd) await workingDirectory.set(agent, cwd)
    } else {
      const current = liveSessionDirectory(undefined, agent.session) ?? agent.session.header.cwd
      if (current !== cwd) agent.session.append('workspace-root/change', { cwd })
    }
  }

  /** 原生草稿首条消息进入 DSH prompt 前，确保壳当前目录属于 owner 解析出的目标目录。 */
  async prepareDraftPrompt(sessionId: string): Promise<void> {
    const draft = this.deps.drafts.get(sessionId)
    if (draft === undefined || draft.runtime.kind !== 'dsh') return
    const target = await this.resolveCreationTarget(draft.owner)
    await this.enterShellDirectory(sessionId, target.cwd)
  }

  /** 原生草稿已接受首条消息或开始轮次后，不能再切换运行时。 */
  assertDraftRuntimeMutable(sessionId: string): void {
    const agent = this.ctx.agents.get(brandString<SessionId>(sessionId))
    if (agent === undefined) return
    if (this.shellHasStartedWork(agent)) {
      throw new Error(
        'cannot change draft runtime after its first prompt was accepted: ' + sessionId,
      )
    }
  }

  /** adapter 提交后清理壳会话；清掉残留 Forge 请求，有交互写入的脏壳不再复用并归档。 */
  async releaseDraftShell(sessionId: string): Promise<void> {
    const agent = this.ctx.agents.get(brandString<SessionId>(sessionId))
    if (agent === undefined) return
    const events = agent.session.snapshotEvents()
    if (openForgeWorktreeRequestOf(events) !== undefined) clearForgeWorktreeRequest(agent.session)
    if (this.isCleanShellEvents(agent.session.snapshotEvents())) return
    const registry = this.registry()
    if (registry === undefined) return
    try {
      await registry.archiveSession(agent.session.header.id, { stopActivity: true })
    } catch (error: unknown) {
      this.ctx.logger.warn(
        'agentHub: failed to archive dirty draft shell ' +
          sessionId +
          ': ' +
          (error instanceof Error ? error.message : String(error)),
      )
    }
  }

  private registerDraftSession(
    sessionId: string,
    owner: SessionOwner,
  ): { readonly sessionId: string } {
    this.deps.drafts.set(sessionId, {
      owner,
      runtime: { kind: 'dsh' },
      config: null,
    })
    this.ctx.emit('agent-hub/state-changed')
    return { sessionId }
  }

  /** 原生 Workspace 新建复用了 Hub 草稿占位时，把草稿归属交回该 Workspace。 */
  async claimWorkspaceDraft(sessionId: string, workspaceId: string): Promise<void> {
    const target = await this.resolveCreationTarget({ kind: 'workspace', workspaceId })
    await this.deps.drafts.serialize('session:' + sessionId, async () => {
      const current = this.deps.drafts.get(sessionId)
      if (current === undefined) return
      const id = brandString<SessionId>(sessionId)
      const registry = this.registry()
      if (registry === undefined) throw new TypeError('workspace registry is unavailable')
      if (registry.resolveBySession(id)?.id !== target.workspace.id) {
        throw new Error('draft shell does not belong to target workspace: ' + sessionId)
      }
      const agent = this.ctx.agents.get(id)
      if (agent === undefined) throw new Error('draft shell session is unavailable: ' + sessionId)
      if (agent.session.header.cwd !== workspaceDirectoryOf(registry, target.workspace)) {
        throw new Error('draft shell cwd is not the workspace main directory: ' + sessionId)
      }
      await this.enterShellDirectory(sessionId, target.cwd)
      // 原生 Workspace 新建结果按原生运行时运行，原草稿的运行时与配置不再适用。
      if (
        current.owner.kind === 'workspace' &&
        current.owner.workspaceId === workspaceId &&
        current.runtime.kind === 'dsh' &&
        current.config === null
      ) {
        return
      }
      this.deps.drafts.set(sessionId, {
        owner: { kind: 'workspace', workspaceId },
        runtime: { kind: 'dsh' },
        config: null,
      })
      this.ctx.emit('agent-hub/state-changed')
    })
  }

  /** 原生草稿在首条消息开始轮次时把壳提交为正式会话并绑定到 owner。 */
  handleTurnStart(session: Session): void {
    if (session.header.origin === 'subagent' || session.header.origin === 'side') return
    const sessionId = String(session.header.id)
    if (this.deps.drafts.get(sessionId) === undefined) return
    void this.completeDraftOnTurnStart(sessionId).catch((error: unknown) => {
      this.ctx.logger.warn(
        'agentHub: failed to commit draft session ' +
          sessionId +
          ': ' +
          (error instanceof Error ? error.message : String(error)),
      )
    })
  }

  completeDraftOnTurnStart(sessionId: string): Promise<void> {
    const existing = this.draftCompletions.get(sessionId)
    if (existing !== undefined) return existing
    const task = this.deps.drafts
      .serialize('session:' + sessionId, async () => {
        await this.finishDraftOnTurnStart(sessionId)
      })
      .finally(() => {
        if (this.draftCompletions.get(sessionId) === task) this.draftCompletions.delete(sessionId)
      })
    this.draftCompletions.set(sessionId, task)
    return task
  }

  private async finishDraftOnTurnStart(sessionId: string): Promise<void> {
    const draft = this.deps.drafts.get(sessionId)
    if (draft === undefined) return
    if (draft.runtime.kind === 'adapter') {
      throw new Error(
        'adapter draft session must be submitted through draft prompt routing: ' + sessionId,
      )
    }
    if (this.archivedSet().has(sessionId)) {
      this.deps.drafts.delete(sessionId)
      this.ctx.emit('agent-hub/state-changed')
      return
    }
    const target = await this.resolveCreationTarget(draft.owner)
    await this.bindCreatedSession(sessionId, target)
    this.deps.drafts.delete(sessionId)
    this.ctx.emit('agent-hub/state-changed')
  }

  draftSession(sessionId: string): DraftSessionRecord | undefined {
    return this.deps.drafts.get(sessionId)
  }

  takeDraftSession(
    sessionId: string,
  ): import('../shared/schema/hub.ts').HubDraftSessionView | undefined {
    return this.deps.drafts.take(sessionId)
  }

  listDrafts(): import('../shared/schema/hub.ts').HubDraftSessionView[] {
    return this.deps.drafts.list()
  }

  async cleanupStartupState(): Promise<void> {
    await this.relations.cleanupOrphanArtifacts()
  }

  installArchiveBridge(registry: WorkspaceRegistryLike): () => void {
    const bridge = installWorkspaceArchiveBridge(registry, {
      archive: async (sessionId, options) => {
        await this.archiveWithCascade(sessionId, options)
      },
      unarchive: async (sessionId) => {
        await this.unarchiveWithCascade(sessionId)
      },
      archiveAll: async (workspaceId) => await this.archiveAllWithCascade(workspaceId),
    })
    this.archiveBridge = bridge
    return () => {
      bridge.restore()
      if (this.archiveBridge === bridge) this.archiveBridge = undefined
    }
  }

  /** 原生 fork 继承源会话 owner：有 Agent 父级时复制父级，否则保留/补齐 Workspace 成员关系。 */
  async bindForkedSession(sourceSessionId: string, childSessionId: string): Promise<void> {
    await this.serialize(async () => {
      const registry = this.registry()
      if (registry === undefined) return
      const parent = this.relations.sessionGroupParentOf(sourceSessionId)
      const child = brandString<SessionId>(childSessionId)
      if (parent !== undefined) {
        if (!(await this.sessionExists(parent))) {
          throw new Error('owner session does not exist: ' + parent)
        }
        this.assertNotArchivedChain(parent, 'owner')
        const previousParent = this.relations.sessionGroupParentOf(childSessionId)
        const existing = registry.resolveBySession(child)
        await this.relations.setSessionGroupParent(childSessionId, parent)
        if (existing !== undefined) {
          try {
            await existing.detachSession(child)
          } catch (error: unknown) {
            try {
              if (previousParent === undefined) {
                await this.relations.clearSessionGroupParent(childSessionId)
              } else {
                await this.relations.setSessionGroupParent(childSessionId, previousParent)
              }
            } catch (rollbackError: unknown) {
              throw new AggregateError(
                [error, rollbackError],
                'binding forked session failed and restoring its previous owner also failed',
                { cause: rollbackError },
              )
            }
            throw error
          }
        }
        this.ctx.emit('agent-hub/state-changed')
        return
      }
      const sourceWorkspace = registry.resolveBySession(brandString<SessionId>(sourceSessionId))
      if (sourceWorkspace === undefined) return
      if (registry.resolveBySession(child) !== undefined) return
      await sourceWorkspace.attachSession(child)
      this.ctx.emit('agent-hub/state-changed')
    })
  }

  private collectArchivePlan(
    sessionId: string,
    archived: ReadonlySet<string>,
    out: { id: string; newChildren: string[] }[] = [],
    seen = new Set<string>(),
  ): string[] {
    if (seen.has(sessionId)) throw new Error('session_group cycle detected at ' + sessionId)
    seen.add(sessionId)
    const newChildren: string[] = []
    for (const childId of this.relations.directChildrenOf(sessionId)) {
      if (archived.has(childId)) continue
      this.collectArchivePlan(childId, archived, out, seen)
      newChildren.push(childId)
    }
    out.push({ id: sessionId, newChildren })
    return newChildren
  }

  private async archiveRootsWithCascade(
    bridge: WorkspaceArchiveBridge,
    roots: readonly string[],
    options: ArchiveSessionOptionsLike,
    batchWorkspaceId?: string,
  ): Promise<void> {
    const archived = this.archivedSet()
    const plan: { id: string; newChildren: string[] }[] = []
    const planned = new Set<string>()
    for (const root of roots) {
      const rootPlan: { id: string; newChildren: string[] }[] = []
      this.collectArchivePlan(root, archived, rootPlan)
      for (const node of rootPlan) {
        if (planned.has(node.id)) continue
        planned.add(node.id)
        plan.push(node)
      }
    }
    if (options.stopActivity !== true) {
      const active: { readonly id: string; readonly activities: SessionActivity[] }[] = []
      for (const node of plan) {
        const found = await this.ctx.waterfall(
          'workspace/session-activity',
          { sessionId: brandString<SessionId>(node.id) },
          () => Promise.resolve([]),
        )
        const activities = activityList(found)
        if (activities.length > 0) active.push({ id: node.id, activities })
      }
      if (active.length > 0) {
        if (batchWorkspaceId !== undefined) {
          throw new WorkspaceActiveSessionsError(
            brandString<WorkspaceId>(batchWorkspaceId),
            active.map((entry) => ({
              sessionId: brandString<SessionId>(entry.id),
              activity: entry.activities,
            })),
          )
        }
        const rootId = roots[0] ?? plan[0]?.id ?? ''
        throw new WorkspaceActiveSessionError(
          brandString<SessionId>(rootId),
          active.flatMap((entry) => entry.activities),
        )
      }
    }
    const archivedNow: string[] = []
    const rows: string[] = []
    try {
      for (const node of plan) {
        await bridge.archiveSessionDirect(
          brandString<SessionId>(node.id),
          options.stopActivity === true ? { stopActivity: true } : undefined,
        )
        archivedNow.push(node.id)
        if (node.newChildren.length > 0) {
          await this.relations.setArchiveBatch(node.id, node.newChildren)
          rows.push(node.id)
        }
      }
    } catch (error: unknown) {
      const rollbackErrors: unknown[] = []
      const pendingRows = new Set(rows)
      for (const id of archivedNow.toReversed()) {
        try {
          await bridge.unarchiveSessionDirect(brandString<SessionId>(id))
        } catch (rollbackError: unknown) {
          rollbackErrors.push(rollbackError)
          continue
        }
        if (!pendingRows.has(id)) continue
        pendingRows.delete(id)
        try {
          await this.relations.clearArchiveBatch(id)
        } catch (clearError: unknown) {
          rollbackErrors.push(clearError)
        }
      }
      if (rollbackErrors.length > 0) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          'archiving sessions failed and rolling back archived sessions also failed',
          { cause: error },
        )
      }
      throw error
    }
  }

  private async archiveWithCascade(
    sessionId: SessionId,
    options: ArchiveSessionOptionsLike,
  ): Promise<void> {
    await this.serialize(async () => {
      const registry = this.registry()
      if (registry === undefined) throw new TypeError('workspace registry is unavailable')
      const bridge = this.archiveBridge
      if (bridge === undefined) throw new TypeError('workspace archive bridge is unavailable')
      const rootKey = String(sessionId)
      if (this.archivedSet().has(rootKey)) {
        throw new Error('session is already archived: ' + rootKey)
      }
      await this.archiveRootsWithCascade(bridge, [rootKey], options)
    })
  }

  private async archiveAllWithCascade(
    workspaceId: string,
  ): Promise<readonly SessionId[] | undefined> {
    return await this.serialize(async () => {
      const registry = this.registry()
      if (registry === undefined) throw new TypeError('workspace registry is unavailable')
      const bridge = this.archiveBridge
      if (bridge === undefined) throw new TypeError('workspace archive bridge is unavailable')
      const workspace = registry.list().find((candidate) => candidate.id === workspaceId)
      if (workspace === undefined) return undefined
      const archived = this.archivedSet()
      const roots = workspace.sessionIds.map(String).filter((id) => !archived.has(id))
      if (roots.length === 0) return []
      await this.archiveRootsWithCascade(bridge, roots, {}, workspaceId)
      return roots.map((id) => brandString<SessionId>(id))
    })
  }

  private collectRestorePlan(
    sessionId: string,
    archived: ReadonlySet<string>,
    out: { id: string; children: string[] }[] = [],
    seen = new Set<string>(),
  ): { id: string; children: string[] } {
    if (seen.has(sessionId))
      throw new Error('session_archive_batches cycle detected at ' + sessionId)
    seen.add(sessionId)
    if (!archived.has(sessionId)) {
      throw new Error('session archive batch contains an unarchived session: ' + sessionId)
    }
    const children = [...(this.relations.archiveBatchOf(sessionId)?.childSessionIds ?? [])]
    const node = { id: sessionId, children }
    for (const childId of children) {
      this.collectRestorePlan(childId, archived, out, seen)
    }
    out.push(node)
    return node
  }

  private async unarchiveWithCascade(sessionId: SessionId): Promise<void> {
    await this.serialize(async () => {
      const registry = this.registry()
      if (registry === undefined) throw new TypeError('workspace registry is unavailable')
      const bridge = this.archiveBridge
      if (bridge === undefined) throw new TypeError('workspace archive bridge is unavailable')
      const archived = this.archivedSet()
      const key = String(sessionId)
      if (!archived.has(key)) throw new Error('session is not archived: ' + key)
      const parentChain = this.parentChain(key).slice(1)
      for (const ancestor of parentChain) {
        if (archived.has(ancestor)) {
          throw new Error(
            'cannot restore session while an ancestor session is archived: ' + ancestor,
          )
        }
      }
      const plan: { id: string; children: string[] }[] = []
      this.collectRestorePlan(key, archived, plan)
      const restored: string[] = []
      try {
        for (const node of plan.toReversed()) {
          await bridge.unarchiveSessionDirect(brandString<SessionId>(node.id))
          restored.push(node.id)
        }
        await this.relations.clearArchiveBatches(plan.map((node) => node.id))
      } catch (error: unknown) {
        const rollbackErrors: unknown[] = []
        for (const id of restored.toReversed()) {
          try {
            await bridge.archiveSessionDirect(brandString<SessionId>(id), {
              stopActivity: true,
            })
          } catch (rollbackError: unknown) {
            rollbackErrors.push(rollbackError)
          }
        }
        if (rollbackErrors.length > 0) {
          throw new AggregateError(
            [error, ...rollbackErrors],
            'restoring archived sessions failed and re-archiving restored sessions also failed',
            { cause: error },
          )
        }
        throw error
      }
    })
  }
}
