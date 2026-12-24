/** Session 归属树、Owner 解析、草稿提交与级联归档管理。 */

import { randomUUID } from 'node:crypto'
import { relative, sep, isAbsolute } from 'node:path'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import {
  WorkspaceActiveSessionError,
  WorkspaceActiveSessionsError,
  type SessionActivity,
  type WorkspaceId,
} from '@deepseek-ai/dsh-workspace'
import { z } from 'zod'
import type { SessionOwner } from '../shared/schema/hub.ts'
import {
  isSessionControllerLike,
  type SessionControllerLike,
  type WorkspaceLike,
  type WorkspaceRegistryLike,
  workspaceDirectoryOf,
} from './ambient.ts'
import { composeNativeAgentSetup, nativeAgentOptionsOf } from './native-session.ts'
import {
  sameSessionOwner,
  type DraftCoordinator,
  type DraftSessionRecord,
} from './draft-coordinator.ts'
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

function draftOwnerKey(owner: SessionOwner): string {
  return owner.kind === 'agent' ? 'agent:' + owner.sessionId : 'workspace:' + owner.workspaceId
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
  private reusablePlaceholders = new Map<string, Set<string>>()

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
    const controller: unknown = this.ctx.get('sessionController')
    if (controller !== undefined) {
      if (!isSessionControllerLike(controller)) {
        throw new TypeError('Host Session controller has an unsupported shape')
      }
      const created =
        target.owner.kind === 'workspace'
          ? await controller.create({ sessionId: requestedId, workspaceId: target.workspaceId })
          : await controller.create({ sessionId: requestedId, cwd: target.cwd })
      return brandString<SessionId>(String(created.sessionId))
    }
    const { setup, resolvedPresetId } = await composeNativeAgentSetup(this.ctx, undefined)
    const handle = await this.ctx.agents.create({
      sessionId: requestedId,
      meta: {
        cwd: target.cwd,
        ...(resolvedPresetId === undefined ? {} : { agentPreset: resolvedPresetId }),
      },
      agentOptions: nativeAgentOptionsOf(this.ctx),
      setup,
    })
    try {
      if (target.owner.kind === 'workspace') {
        await target.workspace.attachSession(handle.agent.session.header.id)
      }
      return brandString<SessionId>(String(handle.agent.id))
    } catch (error: unknown) {
      await handle.dispose().catch(() => undefined)
      await this.archiveFailedSession(requestedId).catch(() => undefined)
      throw error
    }
  }

  async beginDraftSession(owner: SessionOwner): Promise<{ readonly sessionId: string }> {
    const ownerKey = draftOwnerKey(owner)
    return await this.deps.drafts.serialize('draft-owner:' + ownerKey, async () => {
      const target = await this.resolveCreationTarget(owner)
      const archived = this.archivedSet()
      for (const candidate of this.deps.drafts.list()) {
        if (!sameSessionOwner(candidate.owner, owner)) continue
        if (archived.has(candidate.sessionId) || !(await this.sessionExists(candidate.sessionId))) {
          this.deps.drafts.delete(candidate.sessionId)
          continue
        }
        return { sessionId: candidate.sessionId }
      }
      const remembered = this.reusablePlaceholders.get(ownerKey)
      if (remembered !== undefined) {
        for (const candidate of remembered) {
          if (!(await this.draftSessionReusable(candidate, owner))) {
            remembered.delete(candidate)
            continue
          }
          remembered.delete(candidate)
          if (remembered.size === 0) this.reusablePlaceholders.delete(ownerKey)
          this.deps.drafts.set(candidate, { owner, runtime: { kind: 'dsh' }, config: null })
          this.ctx.emit('agent-hub/state-changed')
          return { sessionId: candidate }
        }
        if (remembered.size === 0) this.reusablePlaceholders.delete(ownerKey)
      }
      const sessionId = await this.createPlaceholderSession(target)
      this.deps.drafts.set(String(sessionId), {
        owner,
        runtime: { kind: 'dsh' },
        config: null,
      })
      this.ctx.emit('agent-hub/state-changed')
      return { sessionId: String(sessionId) }
    })
  }

  /** 记住 adapter 提交后仍保持空白的 DSH 占位会话，供同 owner 的后续草稿复用。 */
  rememberReusablePlaceholder(sessionId: string, owner: SessionOwner): void {
    const key = draftOwnerKey(owner)
    const set = this.reusablePlaceholders.get(key) ?? new Set<string>()
    set.add(sessionId)
    this.reusablePlaceholders.set(key, set)
  }

  private async draftSessionReusable(sessionId: string, owner: SessionOwner): Promise<boolean> {
    if (this.archivedSet().has(sessionId)) return false
    const currentOwner = this.ownerOfSession(sessionId)
    if (currentOwner === undefined || !sameSessionOwner(currentOwner, owner)) return false
    const id = brandString<SessionId>(sessionId)
    let events: readonly SessionEvent[]
    try {
      events = (await readHubSession(this.ctx, id)).events
    } catch (error: unknown) {
      if (
        typeof error === 'object' &&
        error !== null &&
        Reflect.get(error, 'code') === 'SESSION_QUERY_SESSION_NOT_FOUND'
      ) {
        return false
      }
      throw error
    }
    if (events.some((event) => event.type === 'turn/start')) return false
    const live = this.ctx.sessions.get(id)
    if (live !== undefined) {
      const agent = this.ctx.agents.get(id)
      if (agent !== undefined) {
        if (agent.status === 'running') return false
        const options = { ignoreWorkingDirectoryNotices: true }
        if (
          inboxMessagesHavePendingInput(agent.inbox.nextTurn, options) ||
          inboxMessagesHavePendingInput(agent.inbox.nextStep, options)
        ) {
          return false
        }
      }
    }
    return !inboxHasPendingInput(events, { ignoreWorkingDirectoryNotices: true })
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
