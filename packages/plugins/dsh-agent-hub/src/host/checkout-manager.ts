/** Checkout 全生命周期管理：建组、路径与工作区解析、草稿会话提交、归档与原生会话挂载。 */

import { randomUUID } from 'node:crypto'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceActiveSessionError, type SessionActivity } from '@deepseek-ai/dsh-workspace'
import type { CheckoutRecord } from '../shared/schema/storage.ts'
import type {
  BeginDraftSessionTarget,
  HubCheckoutActivity,
  HubCheckoutArchivePreview,
  HubDraftSessionTarget,
  HubDraftSessionView,
  HubTargetLocation,
} from '../shared/schema/hub.ts'
import type { HubAgent, HubCheckoutBinding } from './agent.ts'
import {
  isSessionControllerLike,
  type SessionControllerLike,
  type WorkspaceLike,
  type WorkspaceRegistryLike,
  workspaceDirectoryOf,
} from './ambient.ts'
import { composeNativeAgentSetup, nativeAgentOptionsOf } from './native-session.ts'
import { runCheckoutBootstrap } from './checkout-bootstrap.ts'
import { sessionWorktreeFacts } from './checkout-facts.ts'
import { inboxHasPendingInput, inboxMessagesHavePendingInput } from './inbox.ts'
import {
  sameDraftDestination,
  type DraftCoordinator,
  type DraftSessionRecord,
} from './draft-coordinator.ts'
import type { HubRelations } from './relations.ts'
import { sessionDirectoryFrom } from './session-directory.ts'
import { readHubSession } from './session-read.ts'
import { hasOpenForgeWorktreeRequest } from './records.ts'
import {
  canonicalArchivedDirectory,
  canonicalExistingDirectory,
  pathWithinWorkspace,
  sessionCreatedAt,
  type HubHandle,
} from './session-lifecycle-support.ts'
import {
  installWorkspaceArchiveBridge as installRegistryArchiveBridge,
  type ArchiveSessionOptionsLike,
  type WorkspaceArchiveBridge,
} from './dsh-compat/index.ts'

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

/** 尚未绑定首成员的 Checkout 草稿；只有在成员关系提交前才允许存在。 */
export type CheckoutDraft = Omit<CheckoutRecord, 'firstSessionId'>

export interface CheckoutManagerDeps {
  readonly ctx: Context
  readonly relations: HubRelations
  readonly drafts: DraftCoordinator
  readonly findLiveHubAgent: (sessionId: SessionId) => HubAgent | undefined
}

interface NativeSessionAllocationOptions {
  readonly targetDirectory?: string
  readonly agentPreset?: string
  readonly signal?: AbortSignal
}

interface NativeSessionAllocation {
  readonly sessionId: SessionId
  readonly handle: AgentHandle | undefined
  readonly projectWorkspace: WorkspaceLike | undefined
  readonly directory: string
  readonly useWorkspaceRequest: boolean
}

export interface StartNativeCheckoutSessionOptions {
  readonly checkoutCreated: boolean
  readonly agentPreset?: string | undefined
  readonly signal?: AbortSignal | undefined
  readonly prepare: (agent: Agent, sessionId: SessionId) => Promise<void>
  readonly start: (sessionId: SessionId) => Promise<void>
}

/** 成员记录已提交后发生的失败：保留现场，同时在错误中带上实际目标 ID。 */
export class CommittedCreationError extends Error {
  constructor(
    readonly sessionId: string,
    readonly checkoutId: string | undefined,
    cause: unknown,
  ) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    const target =
      checkoutId === undefined
        ? 'sessionId=' + sessionId
        : 'sessionId=' + sessionId + ', checkoutId=' + checkoutId
    super('creation committed (' + target + '): ' + detail, { cause })
    this.name = 'CommittedCreationError'
  }
}

/** Checkout 标题不允许空白字符串；空白输入统一视为未自定义标题。 */
function normalizeCheckoutTitle(title: string | null | undefined): string | null {
  if (title === null || title === undefined) return null
  return title.trim().length === 0 ? null : title
}

function activityView(activity: SessionActivity): HubCheckoutActivity {
  return {
    kind: activity.kind,
    items: (activity.items ?? []).map((item) => ({
      id: item.id,
      ...(item.label === undefined ? {} : { label: item.label }),
    })),
  }
}

export class CheckoutManager {
  private readonly checkoutCompletions = new Map<string, Promise<void>>()
  private archiveTail: Promise<unknown> = Promise.resolve()
  private archiveBridge: WorkspaceArchiveBridge | undefined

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
  private checkoutWorkspace(checkout: CheckoutDraft): WorkspaceLike | undefined {
    return this.workspaces()
      ?.list()
      .find((workspace) => workspace.id === checkout.workspaceId)
  }

  private draftTargetWorkspace(target: HubDraftSessionTarget): WorkspaceLike | undefined {
    if (target.kind === 'new-checkout') {
      return this.workspaces()
        ?.list()
        .find((workspace) => workspace.id === target.workspaceId)
    }
    const checkout = this.relations.checkout(target.checkoutId)
    return checkout === undefined
      ? undefined
      : this.workspaces()
          ?.list()
          .find((workspace) => workspace.id === checkout.workspaceId)
  }

  private draftTargetWorkspaceId(target: HubDraftSessionTarget): string | undefined {
    if (target.kind === 'new-checkout') return target.workspaceId
    return this.relations.checkout(target.checkoutId)?.workspaceId
  }

  /** 草稿所属 Workspace 缺失时，按 Checkout 路径恢复或创建，并更新 Checkout 归属。 */
  private async ensureDraftWorkspace(target: HubDraftSessionTarget): Promise<WorkspaceLike> {
    const known = this.draftTargetWorkspace(target)
    if (known !== undefined) return known
    if (target.kind !== 'existing-checkout')
      throw new TypeError('workspace is unavailable for draft session')
    const checkout = this.relations.checkout(target.checkoutId)
    if (checkout === undefined) throw new TypeError('checkout does not exist: ' + target.checkoutId)
    const registry = this.workspaces()
    if (registry === undefined)
      throw new TypeError('workspace registry is unavailable; cannot resolve draft workspace')
    const workspace =
      (await registry.resolveByPath(checkout.path)) ?? (await registry.create(checkout.path))
    await this.persistCheckout({ ...checkout, workspaceId: workspace.id })
    return workspace
  }

  private async draftHasPendingForgeRequest(sessionId: string): Promise<boolean> {
    const id = brandString<SessionId>(sessionId)
    const live = this.ctx.sessions.get(id)
    const events =
      live === undefined ? (await readHubSession(this.ctx, id)).events : live.snapshotEvents()
    return hasOpenForgeWorktreeRequest(events)
  }

  /**
   * 让 Session 归属 Checkout 路径对应的 DSH Workspace。
   * DSH Workspace 只接受 cwd 精确等于 Workspace 路径的 Session，因此子目录 Checkout 会创建或复用该目录自己的
   * Workspace，而不是把 Session 塞进父 Workspace；Hub 的项目分组由 Checkout.workspaceId 单独维护。
   */
  private async attachSessionToCheckoutWorkspace(
    path: string,
    sessionId: SessionId,
  ): Promise<void> {
    const registry = this.workspaces()
    if (registry === undefined) return
    try {
      const workspace = (await registry.resolveByPath(path)) ?? (await registry.create(path))
      await workspace.attachSession(sessionId)
    } catch (error: unknown) {
      this.ctx.logger.warn(
        'agentHub: failed to attach session ' +
          String(sessionId) +
          ' to workspace for ' +
          path +
          ': ' +
          (error instanceof Error ? error.message : String(error)),
      )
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
        this.ctx.logger.warn(
          'agentHub: failed to attach session ' +
            String(sessionId) +
            ' to workspace ' +
            workspace.id +
            ': ' +
            (error instanceof Error ? error.message : String(error)),
        )
      }
    }
    await this.attachSessionToCheckoutWorkspace(checkout.path, sessionId)
  }

  /** 新会话 header.cwd 落在项目 Workspace 路径以保持 DSH Workspace 归属，当前目录另行切到 Checkout 路径。 */
  sessionHeaderCwdForCheckout(checkout: CheckoutDraft): string {
    const workspace = this.checkoutWorkspace(checkout)
    const registry = this.workspaces()
    return workspace !== undefined && registry !== undefined
      ? workspaceDirectoryOf(registry, workspace)
      : checkout.path
  }

  /** 原生 fork 出来的普通 Session 继承源 Session 的 Checkout 归属。 */
  async bindForkedSession(sourceSessionId: string, childSessionId: string): Promise<void> {
    const checkout = this.relations.checkoutOfSession(sourceSessionId)
    if (checkout === undefined) return
    const childId = brandString<SessionId>(childSessionId)
    await this.relations.bindSessionCheckout(
      childSessionId,
      checkout.id,
      await sessionCreatedAt(this.ctx, childId),
    )
    await this.attachSessionToCheckout(checkout, childId)
    this.ctx.emit('agent-hub/state-changed')
  }

  /** 按目标定位解析新会话或 fork 的 Checkout；省略 target 使用调用方当前 Checkout。 */
  async resolveCheckout(
    target: HubTargetLocation | undefined,
    callerSessionId: string | undefined,
  ): Promise<{ record: CheckoutDraft; created: boolean }> {
    if (target === undefined) {
      if (callerSessionId === undefined) {
        throw new TypeError('target is required when no Session is calling')
      }
      const bound = this.relations.checkoutOfSession(callerSessionId)
      if (bound === undefined)
        throw new TypeError('calling Session has no checkout; pass target checkout or new-checkout')
      return { record: await this.requireUsableCheckout(bound.id), created: false }
    }
    switch (target.kind) {
      case 'checkout':
        return { record: await this.requireUsableCheckout(target.checkoutId), created: false }
      case 'new-checkout': {
        const canonical = await canonicalExistingDirectory(target.cwd)
        return { record: await this.buildCheckoutRecord({ path: canonical }), created: true }
      }
      default:
        throw new TypeError('unknown hub target location')
    }
  }

  /** 解析草稿的提交目标：已有 Checkout 重新校验可用，新建 Checkout 带入草稿标题与 Workspace。 */
  async resolveDraftCheckout(
    target: HubDraftSessionTarget,
  ): Promise<{ record: CheckoutDraft; created: boolean }> {
    if (target.kind === 'existing-checkout') {
      return { record: await this.requireUsableCheckout(target.checkoutId), created: false }
    }
    const registry = this.workspaces()
    const workspace = registry?.list().find((candidate) => candidate.id === target.workspaceId)
    if (registry === undefined || workspace === undefined)
      throw new TypeError('unknown workspace ' + target.workspaceId)
    const canonical = await canonicalExistingDirectory(workspaceDirectoryOf(registry, workspace))
    return {
      record: await this.buildCheckoutRecord({
        path: canonical,
        workspaceId: target.workspaceId,
        title: target.checkoutTitle,
      }),
      created: true,
    }
  }

  checkoutBinding(target: {
    readonly record: CheckoutDraft
    readonly created: boolean
  }): HubCheckoutBinding {
    return target.created ? { kind: 'draft' } : { kind: 'checkout', checkoutId: target.record.id }
  }

  /** 自动新建的 Checkout 只在外部会话启动成功后落盘，再绑定会话与 DSH Workspace。 */
  async activateCreatedCheckout(record: CheckoutDraft, handle: HubHandle): Promise<void> {
    const full: CheckoutRecord = { ...record, firstSessionId: String(handle.agent.id) }
    await this.persistCheckout(full)
    try {
      await handle.agent.bindCheckout(record.id)
    } catch (error: unknown) {
      try {
        if (this.relations.sessionIdsOfCheckout(record.id).length === 0) {
          await this.relations.deleteEmptyCheckout(record.id)
          this.ctx.emit('agent-hub/state-changed')
        }
      } catch (cleanupError: unknown) {
        this.ctx.logger.warn(
          'agentHub: failed to remove empty checkout ' +
            record.id +
            ': ' +
            (cleanupError instanceof Error ? cleanupError.message : String(cleanupError)),
        )
      }
      throw error
    }
    await this.attachSessionToCheckout(full, handle.agent.session.header.id)
    this.ctx.emit('agent-hub/state-changed')
    this.ctx.emit('agent-hub/agents-changed', String(handle.agent.id))
  }

  async requireUsableCheckout(id: string): Promise<CheckoutRecord> {
    const record = this.relations.checkout(id)
    if (record === undefined) throw new Error('unknown checkout ' + id)
    if (record.archived) throw new Error('checkout is archived: ' + id)
    if (!this.isCommittedCheckout(record)) throw new Error('checkout is not committed: ' + id)
    const canonical = await canonicalExistingDirectory(record.path)
    if (canonical !== record.path)
      throw new Error('checkout directory no longer matches its registered path: ' + id)
    return record
  }

  private async persistCheckout(record: CheckoutRecord): Promise<void> {
    await this.relations.putCheckout(record)
  }

  private async buildCheckoutRecord(options: RegisterCheckoutOptions): Promise<CheckoutDraft> {
    if (options.allowMissingDirectory === true && options.archived !== true) {
      throw new TypeError('allowMissingDirectory is only valid for archived checkouts')
    }
    const path =
      options.allowMissingDirectory === true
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
      title: normalizeCheckoutTitle(options.title),
      kind: options.kind ?? 'local',
      archived: options.archived ?? false,
      createdAt: Date.now(),
      workspaceId,
    }
  }

  /** 每个 Checkout 必须归属已存在的 Workspace；显式归属直接采用，只有按路径解析时才匹配主目录或新建。 */
  private async resolveCheckoutWorkspace(
    path: string,
    requested: string | undefined,
    allowMissingDirectory: boolean,
  ): Promise<string> {
    const registry = this.workspaces()
    if (registry === undefined)
      throw new TypeError('workspace registry is unavailable; cannot create checkout')
    if (requested !== undefined) {
      const workspace = registry.list().find((candidate) => candidate.id === requested)
      if (workspace === undefined) throw new TypeError('unknown workspace ' + requested)
      return workspace.id
    }
    // resolveByPath 会对路径做 realpath，已回收的 Checkout 目录只能按路径前缀匹配已有 Workspace。
    const ancestor = allowMissingDirectory ? undefined : await registry.resolveByPath(path)
    if (ancestor !== undefined) return ancestor.id
    const matched = registry
      .list()
      .map((workspace) => ({
        workspace,
        directory: workspaceDirectoryOf(registry, workspace),
      }))
      .filter((entry) => pathWithinWorkspace(entry.directory, path))
      .toSorted((left, right) => right.directory.length - left.directory.length)[0]
    if (matched !== undefined) return matched.workspace.id
    if (allowMissingDirectory) {
      throw new TypeError('no workspace contains missing checkout path ' + path)
    }
    return (await registry.create(path)).id
  }

  /** 供 hub_start_agent 使用：会话与配置就绪后才落盘新 Checkout、绑定并发出首条消息。 */
  async createStartedNativeSession(
    checkout: CheckoutDraft,
    options: StartNativeCheckoutSessionOptions,
  ): Promise<{ readonly sessionId: SessionId }> {
    const allocation = await this.allocateNativeSession(checkout, {
      ...(options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    const state = { bound: false, checkoutCommitted: false }
    try {
      const agent = this.ctx.agents.get(allocation.sessionId)
      if (agent === undefined)
        throw new TypeError('native Session agent is unavailable: ' + allocation.sessionId)
      await options.prepare(agent, allocation.sessionId)
      if (options.checkoutCreated) {
        await this.persistCheckout({ ...checkout, firstSessionId: String(allocation.sessionId) })
        state.checkoutCommitted = true
      }
      await this.bindNativeSession(checkout, allocation, state)
      await options.start(allocation.sessionId)
      return { sessionId: allocation.sessionId }
    } catch (error: unknown) {
      return await this.failNativeSession(
        checkout,
        allocation,
        state,
        error,
        'native Agent creation failed and cleanup also failed',
      )
    }
  }

  private async allocateNativeSession(
    checkout: CheckoutDraft,
    options: NativeSessionAllocationOptions,
  ): Promise<NativeSessionAllocation> {
    const { targetDirectory, agentPreset, signal } = options
    if (checkout.archived) throw new TypeError('checkout is archived: ' + checkout.id)
    const canonical = await canonicalExistingDirectory(checkout.path)
    if (canonical !== checkout.path) {
      throw new TypeError(
        'checkout directory no longer matches its registered path: ' + checkout.id,
      )
    }
    const controller: unknown = this.ctx.get('sessionController')
    let sessionController: SessionControllerLike | undefined
    if (controller !== undefined) {
      if (!isSessionControllerLike(controller)) {
        throw new TypeError('Host Session controller has an unsupported shape')
      }
      sessionController = controller
    }
    const projectWorkspace = this.checkoutWorkspace(checkout)
    const registry = this.workspaces()
    const projectWorkspaceDirectory =
      projectWorkspace !== undefined && registry !== undefined
        ? workspaceDirectoryOf(registry, projectWorkspace)
        : undefined
    const workingDirectory = this.ctx.get('workingDirectory')
    const useProjectWorkspace = projectWorkspace !== undefined
    const directory = targetDirectory ?? checkout.path
    const sessionId = brandString<SessionId>('session-' + randomUUID())
    let actual: SessionId | undefined
    let nativeHandle: AgentHandle | undefined
    try {
      if (sessionController !== undefined) {
        const created = useProjectWorkspace
          ? await sessionController.create({
              sessionId,
              workspaceId: projectWorkspace.id,
              ...(agentPreset === undefined ? {} : { agentPreset }),
            })
          : await sessionController.create({
              sessionId,
              cwd: directory,
              ...(agentPreset === undefined ? {} : { agentPreset }),
            })
        actual = brandString<SessionId>(String(created.sessionId))
      } else {
        const { setup, resolvedPresetId } = await composeNativeAgentSetup(this.ctx, agentPreset)
        const headerCwd = projectWorkspaceDirectory ?? directory
        nativeHandle = await this.ctx.agents.create({
          sessionId,
          meta: {
            cwd: headerCwd,
            ...(resolvedPresetId === undefined ? {} : { agentPreset: resolvedPresetId }),
          },
          agentOptions: nativeAgentOptionsOf(this.ctx),
          setup,
          ...(signal === undefined ? {} : { signal }),
        })
        actual = brandString<SessionId>(String(nativeHandle.agent.id))
      }
      if (actual === undefined) throw new TypeError('native Session was not created')
      if (projectWorkspaceDirectory !== undefined && directory !== projectWorkspaceDirectory) {
        const agent = this.ctx.agents.get(actual)
        if (agent === undefined)
          throw new TypeError('native Session agent is unavailable: ' + actual)
        if (workingDirectory !== undefined) {
          if (workingDirectory.get(agent.session) !== directory) {
            await workingDirectory.set(agent, directory)
          }
        } else {
          const current = sessionDirectoryFrom(
            this.ctx.get('workingDirectory'),
            agent.session.header,
            agent.session.snapshotEvents(),
            agent.session,
          )
          if (current !== directory) {
            agent.session.append('workspace-root/change', { cwd: directory })
          }
        }
      }
      return {
        sessionId: actual,
        handle: nativeHandle,
        projectWorkspace,
        directory,
        useWorkspaceRequest: useProjectWorkspace,
      }
    } catch (error: unknown) {
      const errors: unknown[] = [error]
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
      throw new AggregateError(
        errors,
        'native checkout session creation failed and cleanup also failed',
        { cause: error },
      )
    }
  }

  private async bindNativeSession(
    checkout: CheckoutDraft,
    allocation: NativeSessionAllocation,
    state: { bound: boolean; checkoutCommitted: boolean },
  ): Promise<void> {
    await this.relations.bindSessionCheckout(
      String(allocation.sessionId),
      checkout.id,
      await sessionCreatedAt(this.ctx, allocation.sessionId),
    )
    state.bound = true
    if (!allocation.useWorkspaceRequest) {
      await this.attachSessionToCheckoutWorkspace(allocation.directory, allocation.sessionId)
    } else if (allocation.handle !== undefined && allocation.projectWorkspace !== undefined) {
      await allocation.projectWorkspace.attachSession(allocation.sessionId)
    }
    this.ctx.emit('agent-hub/state-changed')
  }

  private async failNativeSession(
    checkout: CheckoutDraft,
    allocation: NativeSessionAllocation,
    state: { bound: boolean; checkoutCommitted: boolean },
    error: unknown,
    message: string,
  ): Promise<never> {
    const errors: unknown[] = [error]
    if (state.bound) {
      // 成员关系提交后保留会话和成员，只把本次错误返回给调用方。
      throw new CommittedCreationError(String(allocation.sessionId), checkout.id, error)
    }
    if (state.checkoutCommitted && this.relations.sessionIdsOfCheckout(checkout.id).length === 0) {
      try {
        await this.relations.deleteEmptyCheckout(checkout.id)
        this.ctx.emit('agent-hub/state-changed')
      } catch (cleanupError: unknown) {
        errors.push(cleanupError)
      }
    }
    try {
      await this.archiveFailedSession(allocation.sessionId)
    } catch (cleanupError: unknown) {
      errors.push(cleanupError)
    }
    if (allocation.handle !== undefined) {
      try {
        await allocation.handle.dispose()
      } catch (cleanupError: unknown) {
        errors.push(cleanupError)
      }
    }
    if (errors.length === 1) throw error
    throw new AggregateError(errors, message, { cause: error })
  }

  async failCreation(
    sessionId: SessionId,
    handle: AgentHandle | undefined,
    error: unknown,
    createdCheckoutId?: string,
  ): Promise<never> {
    const errors: unknown[] = [error]
    const committed = this.relations.sessionRecord(sessionId)
    if (committed !== undefined) {
      // 提交已经成功，保留成员、配置和会话供用户重试。
      throw new CommittedCreationError(String(sessionId), committed.checkout_id, error)
    }
    try {
      await this.relations.deleteUncommittedSessionArtifacts(String(sessionId))
    } catch (bindingError: unknown) {
      errors.push(bindingError)
    }
    // 未提交的 adapter 会话日志不再对外可见，归档它以免留下未登记的保留命名空间残留。
    try {
      await this.archiveFailedSession(sessionId)
    } catch (archiveError: unknown) {
      errors.push(archiveError)
    }
    if (
      createdCheckoutId !== undefined &&
      this.relations.checkout(createdCheckoutId) !== undefined &&
      this.relations.sessionIdsOfCheckout(createdCheckoutId).length === 0
    ) {
      try {
        await this.relations.deleteEmptyCheckout(createdCheckoutId)
        this.ctx.emit('agent-hub/state-changed')
      } catch (cleanupError: unknown) {
        errors.push(cleanupError)
      }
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

  /** 失败创建留下的 Session 不供用户使用；DSH 只有归档语义，没有删除接口。 */
  async archiveFailedSession(sessionId: SessionId): Promise<void> {
    const registry = this.workspaces()
    if (registry === undefined) return
    if ((await this.ctx.sessionPersistence.stat(sessionId)) === undefined) return
    await registry.archiveSession(sessionId, { stopActivity: true })
  }

  /** 在项目 Workspace 下创建尚未绑定 Checkout 的原生 blank Session。 */
  async createPendingNativeSession(workspaceId: string): Promise<SessionId> {
    const registry = this.workspaces()
    const workspace = registry?.list().find((candidate) => candidate.id === workspaceId)
    if (registry === undefined || workspace === undefined)
      throw new TypeError('unknown workspace ' + workspaceId)
    const requestedId = brandString<SessionId>('session-' + randomUUID())
    const controller: unknown = this.ctx.get('sessionController')
    if (controller !== undefined && !isSessionControllerLike(controller)) {
      throw new TypeError('Host Session controller has an unsupported shape')
    }
    if (controller !== undefined) {
      const created = await controller.create({ sessionId: requestedId, workspaceId })
      return brandString<SessionId>(String(created.sessionId))
    }
    const { setup, resolvedPresetId } = await composeNativeAgentSetup(this.ctx, undefined)
    const handle = await this.ctx.agents.create({
      sessionId: requestedId,
      meta: {
        cwd: workspaceDirectoryOf(registry, workspace),
        ...(resolvedPresetId === undefined ? {} : { agentPreset: resolvedPresetId }),
      },
      agentOptions: nativeAgentOptionsOf(this.ctx),
      setup,
    })
    try {
      await workspace.attachSession(handle.agent.session.header.id)
    } catch (error: unknown) {
      await handle.dispose().catch(() => undefined)
      await this.archiveFailedSession(requestedId).catch(() => undefined)
      throw error
    }
    return brandString<SessionId>(String(handle.agent.id))
  }

  /** 解析草稿目标：新建 Checkout 校验 Workspace，已有 Checkout 校验仍可用。 */
  private async resolveDraftTarget(
    target: BeginDraftSessionTarget,
  ): Promise<HubDraftSessionTarget> {
    if (target.kind === 'new-checkout') {
      const registry = this.workspaces()
      if (registry === undefined)
        throw new TypeError('workspace registry is unavailable; cannot begin draft session')
      if (!registry.list().some((workspace) => workspace.id === target.workspaceId)) {
        throw new TypeError('unknown workspace ' + target.workspaceId)
      }
      return { kind: 'new-checkout', workspaceId: target.workspaceId, checkoutTitle: null }
    }
    await this.requireUsableCheckout(target.checkoutId)
    return { kind: 'existing-checkout', checkoutId: target.checkoutId }
  }

  /** 为任意目标创建纯内存草稿会话；同目标草稿优先，同 Workspace 的空白占位可跨 Checkout 复用。 */
  async beginDraftSession(
    inputTarget: BeginDraftSessionTarget,
  ): Promise<{ readonly sessionId: string }> {
    const workspaceId =
      inputTarget.kind === 'new-checkout'
        ? inputTarget.workspaceId
        : this.relations.checkout(inputTarget.checkoutId)?.workspaceId
    const queueKey =
      inputTarget.kind === 'new-checkout'
        ? 'workspace:' + inputTarget.workspaceId
        : workspaceId === undefined
          ? 'existing-checkout:' + inputTarget.checkoutId
          : 'workspace:' + workspaceId
    return await this.deps.drafts.serialize(queueKey, async () => {
      const target = await this.resolveDraftTarget(inputTarget)
      const workspace = await this.ensureDraftWorkspace(target)
      const existing = this.deps.drafts
        .list()
        .filter((candidate) => sameDraftDestination(candidate.target, target))
      for (const entry of existing) {
        if (await this.draftSessionReusable(entry.sessionId)) {
          return { sessionId: entry.sessionId }
        }
      }
      const shared = await this.findReusableWorkspaceDraft(workspace.id, target)
      if (shared !== undefined) {
        this.deps.drafts.set(shared.sessionId, {
          target,
          runtime: shared.runtime,
          config: shared.config,
        })
        this.ctx.emit('agent-hub/state-changed')
        return { sessionId: shared.sessionId }
      }
      const candidates = this.deps.drafts.placeholderIds(workspace.id)
      for (const candidate of candidates) {
        if (this.deps.drafts.get(candidate) !== undefined) {
          this.deps.drafts.removePlaceholder(workspace.id, candidate)
          continue
        }
        if (!(await this.draftSessionReusable(candidate))) {
          this.deps.drafts.removePlaceholder(workspace.id, candidate)
          continue
        }
        if (
          target.kind === 'existing-checkout' &&
          (await this.draftHasPendingForgeRequest(candidate))
        )
          continue
        const sessionId = brandString<SessionId>(candidate)
        await this.registerDraftSession(sessionId, target)
        this.deps.drafts.removePlaceholder(workspace.id, candidate)
        this.ctx.emit('agent-hub/state-changed')
        return { sessionId: candidate }
      }
      let sessionId: SessionId | undefined
      try {
        sessionId = await this.createPendingNativeSession(workspace.id)
        await this.registerDraftSession(sessionId, target)
      } catch (error: unknown) {
        if (sessionId !== undefined) {
          let reusable = false
          try {
            reusable = await this.draftSessionReusable(sessionId)
          } catch {
            reusable = false
          }
          if (reusable) {
            this.deps.drafts.rememberPlaceholder(workspace.id, sessionId)
          } else {
            const cleanup = await this.archiveFailedSession(sessionId).catch(
              (caught: unknown) => caught,
            )
            if (cleanup !== undefined) {
              throw new AggregateError(
                [error, cleanup],
                'draft session creation failed and cleanup also failed',
                { cause: error },
              )
            }
          }
        }
        throw error
      }
      // 新目标创建并登记成功后再清理被取代的旧草稿，失败时保留原现场。
      for (const entry of existing) {
        if (entry.sessionId === String(sessionId)) continue
        try {
          await this.cleanupReplacedDraft(entry, workspace.id)
        } catch (error: unknown) {
          this.ctx.logger.warn(
            'agentHub: failed to clean replaced draft session ' +
              entry.sessionId +
              ': ' +
              (error instanceof Error ? error.message : String(error)),
          )
        }
      }
      this.ctx.emit('agent-hub/state-changed')
      return { sessionId: String(sessionId) }
    })
  }

  private async findReusableWorkspaceDraft(
    workspaceId: string,
    target: HubDraftSessionTarget,
  ): Promise<HubDraftSessionView | undefined> {
    for (const entry of this.deps.drafts.list()) {
      if (sameDraftDestination(entry.target, target)) continue
      if (entry.runtime.kind !== 'dsh' || entry.config !== null) continue
      if (this.draftTargetWorkspaceId(entry.target) !== workspaceId) continue
      if (!(await this.draftSessionReusable(entry.sessionId))) continue
      if (
        target.kind === 'existing-checkout' &&
        (await this.draftHasPendingForgeRequest(entry.sessionId))
      )
        continue
      return entry
    }
    return undefined
  }

  private async registerDraftSession(
    sessionId: SessionId,
    target: HubDraftSessionTarget,
  ): Promise<void> {
    const record: DraftSessionRecord = { target, runtime: { kind: 'dsh' }, config: null }
    if (target.kind !== 'existing-checkout') {
      this.deps.drafts.set(String(sessionId), record)
      return
    }
    await this.serializeCheckoutWrite(async () => {
      await this.requireUsableCheckout(target.checkoutId)
      this.deps.drafts.set(String(sessionId), record)
    })
  }

  /** 仅清理确认仍是纯空白且被新目标取代的旧草稿；非空白会话保留现场与消息。 */
  private async cleanupReplacedDraft(
    entry: HubDraftSessionView,
    workspaceId: string,
  ): Promise<void> {
    const sessionId = brandString<SessionId>(entry.sessionId)
    const reusable = await this.draftSessionReusable(entry.sessionId)
    if (!reusable) return
    this.deps.drafts.delete(entry.sessionId)
    this.deps.drafts.rememberPlaceholder(workspaceId, sessionId)
  }

  private async draftSessionReusable(sessionId: string): Promise<boolean> {
    const registry = this.workspaces()
    if (registry?.archivedSessionIds.map(String).includes(sessionId) === true) return false
    const id = brandString<SessionId>(sessionId)
    const options = { ignoreWorkingDirectoryNotices: true }
    try {
      const { events } = await readHubSession(this.ctx, id)
      if (events.some((event) => event.type === 'turn/start')) return false
      const live = this.ctx.sessions.get(id)
      if (live !== undefined) {
        const agent = this.ctx.agents.get(id)
        if (
          agent !== undefined &&
          (agent.status === 'running' ||
            inboxMessagesHavePendingInput(agent.inbox.nextTurn, options) ||
            inboxMessagesHavePendingInput(agent.inbox.nextStep, options))
        )
          return false
      }
      return !inboxHasPendingInput(events, options)
    } catch (error: unknown) {
      if (
        typeof error === 'object' &&
        error !== null &&
        (error as { code?: unknown }).code === 'SESSION_QUERY_SESSION_NOT_FOUND'
      ) {
        return false
      }
      throw error
    }
  }

  /** 取出并移除一个草稿记录。 */
  takeDraftSession(sessionId: string): HubDraftSessionView | undefined {
    return this.deps.drafts.take(sessionId)
  }

  draftSession(sessionId: string): DraftSessionRecord | undefined {
    return this.deps.drafts.get(sessionId)
  }

  /** 记住 adapter 提交后仍保持空白的 DSH 占位会话，供同 Workspace 的其他草稿复用。 */
  rememberReusablePlaceholder(sessionId: string, target: HubDraftSessionTarget): void {
    const workspace = this.draftTargetWorkspace(target)
    if (workspace === undefined) return
    this.deps.drafts.rememberPlaceholder(workspace.id, sessionId)
  }

  /** 新建 Checkout 的 adapter 会话在首轮才落盘 Checkout；先登记目标供首轮/pre-step 建组。 */
  registerPendingDraftCheckout(sessionId: string, target: HubDraftSessionTarget): void {
    this.deps.drafts.setPendingCheckout(sessionId, target)
  }

  clearPendingDraftCheckout(sessionId: string): void {
    this.deps.drafts.clearPendingCheckout(sessionId)
  }

  /** 保存新建 Checkout 草稿的标题；发送首条消息前只更新内存目标，新 Checkout 已创建时补齐标题。 */
  setDraftCheckoutTitle(sessionId: string, title: string | null): Promise<{ readonly ok: true }> {
    return this.deps.drafts.serialize('session:' + sessionId, async () => {
      const normalizedTitle = normalizeCheckoutTitle(title)
      const current = this.deps.drafts.get(sessionId)
      if (current !== undefined) {
        if (current.target.kind === 'new-checkout') {
          const next: DraftSessionRecord = {
            runtime: current.runtime,
            target: { ...current.target, checkoutTitle: normalizedTitle },
            config: current.config,
          }
          if (this.deps.drafts.set(sessionId, next)) this.ctx.emit('agent-hub/state-changed')
        }
        return { ok: true }
      }
      const checkout = this.relations.checkoutOfSession(sessionId)
      if (checkout !== undefined && checkout.title !== normalizedTitle) {
        await this.relations.putCheckout({ ...checkout, title: normalizedTitle })
        this.ctx.emit('agent-hub/state-changed')
      }
      return { ok: true }
    })
  }

  listDrafts(): HubDraftSessionView[] {
    return this.deps.drafts.list()
  }

  hasDraft(sessionId: string): boolean {
    return this.deps.drafts.get(sessionId) !== undefined
  }

  /** 首轮 turn/start 触发草稿会话提交；同会话并发事件共用一次单飞任务。 */
  handleTurnStart(session: Session): void {
    if (session.header.origin === 'subagent' || session.header.origin === 'side') return
    const sessionId = String(session.header.id)
    const draft = this.deps.drafts.get(sessionId)
    if (draft === undefined && this.relations.checkoutOfSession(sessionId) !== undefined) return
    void this.completeDraftOnTurnStart(sessionId, session).catch((error: unknown) => {
      this.ctx.logger.warn(
        'agentHub: failed to commit draft session ' +
          sessionId +
          ': ' +
          (error instanceof Error ? error.message : String(error)),
      )
    })
  }

  completeDraftOnTurnStart(sessionId: string, session: Session): Promise<void> {
    const existing = this.checkoutCompletions.get(sessionId)
    if (existing !== undefined) return existing
    const task = this.deps.drafts
      .serialize('session:' + sessionId, async () => {
        await this.finishDraftOnTurnStart(sessionId, session)
      })
      .finally(() => {
        if (this.checkoutCompletions.get(sessionId) === task)
          this.checkoutCompletions.delete(sessionId)
      })
    this.checkoutCompletions.set(sessionId, task)
    return task
  }

  /** 匹配路径所属 Workspace：同路径优先，其次路径包含关系中最长的祖先。 */
  private matchWorkspaceForPath(path: string): WorkspaceLike | undefined {
    const registry = this.workspaces()
    if (registry === undefined) return undefined
    return registry
      .list()
      .map((workspace) => ({
        workspace,
        directory: workspaceDirectoryOf(registry, workspace),
      }))
      .filter((entry) => pathWithinWorkspace(entry.directory, path))
      .toSorted((left, right) => right.directory.length - left.directory.length)[0]?.workspace
  }

  private async finishDraftOnTurnStart(sessionId: string, session: Session): Promise<void> {
    if (this.relations.checkoutOfSession(sessionId) !== undefined) {
      if (this.deps.drafts.delete(sessionId)) this.ctx.emit('agent-hub/state-changed')
      return
    }
    const registry = this.workspaces()
    if (registry?.archivedSessionIds.map(String).includes(sessionId) === true) {
      if (this.deps.drafts.delete(sessionId)) this.ctx.emit('agent-hub/state-changed')
      return
    }
    const draft = this.deps.drafts.get(sessionId)
    if (draft?.runtime.kind === 'adapter') {
      throw new Error(
        'adapter draft session must be submitted through draft prompt routing: ' + sessionId,
      )
    }
    if (draft?.target.kind === 'existing-checkout') {
      const hub = this.deps.findLiveHubAgent(brandString<SessionId>(sessionId))
      if (hub !== undefined) {
        if (!hub.isDraftSession())
          throw new Error('Hub Session already has checkout binding: ' + sessionId)
        const current = this.deps.drafts.get(sessionId)
        if (current?.target.kind !== 'existing-checkout') {
          throw new Error('draft session is no longer pending for checkout: ' + sessionId)
        }
        const checkout = await this.requireUsableCheckout(current.target.checkoutId)
        await this.moveNativeDraftToCheckout(sessionId, checkout.path)
        await hub.bindCheckout(checkout.id)
      } else {
        await this.serializeCheckoutWrite(async () => {
          const current = this.deps.drafts.get(sessionId)
          if (current?.target.kind !== 'existing-checkout') {
            throw new Error('draft session is no longer pending for checkout: ' + sessionId)
          }
          const checkout = await this.requireUsableCheckout(current.target.checkoutId)
          await this.moveNativeDraftToCheckout(sessionId, checkout.path)
          await this.relations.bindSessionCheckout(sessionId, checkout.id, session.header.createdAt)
        })
      }
      this.deps.drafts.delete(sessionId)
      this.ctx.emit('agent-hub/state-changed')
      return
    }
    const events = await session.readEvents()
    const cwd = sessionDirectoryFrom(
      this.ctx.get('workingDirectory'),
      session.header,
      events,
      session,
    )
    if (cwd === undefined || cwd.length === 0)
      throw new Error('session has no working directory: ' + sessionId)
    const nextCheckoutDraft =
      draft?.target.kind === 'new-checkout'
        ? draft.target
        : this.deps.drafts.pendingCheckout(sessionId)
    let workspace: WorkspaceLike | undefined
    let workspaceDirectory: string | undefined
    if (registry !== undefined) {
      if (nextCheckoutDraft !== undefined) {
        workspace = registry
          .list()
          .find((candidate) => candidate.id === nextCheckoutDraft.workspaceId)
      } else {
        const member = registry.resolveBySession(brandString<SessionId>(sessionId))
        workspace = member ?? this.matchWorkspaceForPath(cwd)
      }
      if (workspace !== undefined) {
        workspaceDirectory = workspaceDirectoryOf(registry, workspace)
      }
    }
    const workspaceId = nextCheckoutDraft?.workspaceId ?? workspace?.id
    const facts = sessionWorktreeFacts(events)
    const created = facts.created?.path === cwd ? facts.created : undefined
    const kind: 'local' | 'worktree' =
      created !== undefined || (workspaceDirectory !== undefined && cwd !== workspaceDirectory)
        ? 'worktree'
        : 'local'
    const record = await this.buildCheckoutRecord({
      path: cwd,
      ...(workspaceId === undefined ? {} : { workspaceId }),
      title: nextCheckoutDraft?.checkoutTitle ?? null,
      kind,
    })
    const full: CheckoutRecord = { ...record, firstSessionId: sessionId }
    await this.relations.putCheckout(full)
    const hub = this.deps.findLiveHubAgent(brandString<SessionId>(sessionId))
    try {
      if (hub !== undefined) {
        if (!hub.isDraftSession())
          throw new Error('Hub Session already has checkout binding: ' + sessionId)
        await hub.bindCheckout(full.id)
      } else {
        await this.relations.bindSessionCheckout(sessionId, full.id, session.header.createdAt)
      }
    } catch (error: unknown) {
      await this.relations.deleteEmptyCheckout(full.id).catch(() => undefined)
      throw error
    }
    this.deps.drafts.delete(sessionId)
    this.deps.drafts.clearPendingCheckout(sessionId)
    this.ctx.emit('agent-hub/state-changed')
  }

  private async moveNativeDraftToCheckout(sessionId: string, directory: string): Promise<void> {
    const agent = this.ctx.agents.get(brandString<SessionId>(sessionId))
    if (agent === undefined)
      throw new Error('native draft session agent is unavailable: ' + sessionId)
    const current = sessionDirectoryFrom(
      undefined,
      agent.session.header,
      agent.session.snapshotEvents(),
    )
    // 首轮 pre-step 已经认领输入，这里只写目录投影事件，避免 workingDirectory 通知进入下一步骤。
    if (current !== directory) agent.session.append('workspace-root/change', { cwd: directory })
  }

  listCheckouts(): readonly CheckoutRecord[] {
    return this.relations.listCheckouts().filter((record) => this.isCommittedCheckout(record))
  }

  /** 只有首成员主记录已经写入的 Checkout 才对外可见。 */
  private isCommittedCheckout(record: CheckoutRecord): boolean {
    return this.relations.sessionRecord(record.firstSessionId)?.checkout_id === record.id
  }

  /** 按目录、Workspace 与归档过滤 Checkout；分页与输出裁剪由工具层负责。 */
  async queryCheckouts(options: CheckoutListFilter = {}): Promise<readonly CheckoutRecord[]> {
    const includeArchived = options.includeArchived === true
    const cwd =
      options.cwd === undefined ? undefined : await canonicalExistingDirectory(options.cwd)
    let records = this.relations
      .listCheckouts()
      .filter((record) => this.isCommittedCheckout(record))
    if (!includeArchived) records = records.filter((record) => !record.archived)
    if (options.workspaceId !== undefined) {
      records = records.filter((record) => record.workspaceId === options.workspaceId)
    }
    if (cwd !== undefined)
      records = records.filter((record) => pathWithinWorkspace(record.path, cwd))
    return records
  }

  async renameCheckout(id: string, title: string | null): Promise<CheckoutRecord> {
    const current = this.relations.checkout(id)
    if (current === undefined) throw new Error('unknown checkout ' + id)
    const next: CheckoutRecord = { ...current, title: normalizeCheckoutTitle(title) }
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
            throw new Error(
              'checkout has active sessions: ' +
                active
                  .map(
                    (entry) =>
                      entry.sessionId +
                      ' (' +
                      entry.activities.map((activity) => activity.kind).join(', ') +
                      ')',
                  )
                  .join(', '),
            )
          }
        }
        return await this.archiveCheckoutLocked(
          current,
          ordered,
          registry,
          options.stopActivity === true,
        )
      }
      const batch = this.relations.archiveBatchOf(id)
      const registry = this.workspaces()
      if (batch !== undefined && batch.sessionIds.length > 0 && registry === undefined) {
        throw new Error('workspace registry is unavailable; cannot unarchive checkout sessions')
      }
      const next: CheckoutRecord = { ...current, archived: false }
      await this.relations.putCheckout(next)
      this.ctx.emit('agent-hub/state-changed')
      if (batch === undefined || batch.sessionIds.length === 0 || registry === undefined)
        return next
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
        throw new Error('failed to unarchive checkout sessions: ' + remaining.join(', '), {
          cause: firstFailure,
        })
      }
      await this.relations.clearArchiveBatch(id)
      this.ctx.emit('agent-hub/state-changed')
      return next
    })
  }

  private serializeCheckoutArchive<T>(task: () => Promise<T>): Promise<T> {
    return this.serializeCheckoutWrite(task)
  }

  /** 成员提交与整组归档共用同一临界区，避免在归档进行期间提交新成员。 */
  serializeCheckoutWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = this.archiveTail.then(task, task)
    this.archiveTail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /**
   * 安装 registry 归档桥；级联归档通过 CheckoutManager 持有的 bridge 直接调用底层 archiveSession，
   * 绕过首会话重定向，避免再次进入同一个序列化归档队列。
   */
  installArchiveBridge(registry: WorkspaceRegistryLike): () => void {
    const bridge = installRegistryArchiveBridge(registry, {
      firstSessionCheckout: (sessionId) => this.firstSessionCheckout(sessionId),
      archiveFirstSession: async (sessionId, options) => {
        await this.archiveFirstSessionForRegistry(sessionId, options)
      },
    })
    this.archiveBridge = bridge
    return () => {
      bridge.restore()
      if (this.archiveBridge === bridge) this.archiveBridge = undefined
    }
  }

  /** 首会话固定放到最后归档，保证 worktree 所有者归档时其他成员已经归档。 */
  private orderCheckoutArchiveSessions(
    checkoutId: string,
    candidates: readonly string[],
  ): string[] {
    const first = this.relations.checkout(checkoutId)?.firstSessionId
    if (first === undefined || !candidates.includes(first)) return [...candidates]
    return [...candidates.filter((sessionId) => sessionId !== first), first]
  }

  private async archiveSessionDirect(
    sessionId: SessionId,
    options?: ArchiveSessionOptionsLike,
  ): Promise<void> {
    const bridge = this.archiveBridge
    if (bridge !== undefined) {
      await bridge.archiveSessionDirect(sessionId, options)
      return
    }
    // 桥尚未安装或已恢复时，registry.archiveSession 仍是未包装的原生实现。
    const registry = this.workspaces()
    if (registry === undefined)
      throw new Error('workspace registry is unavailable; cannot archive session')
    await registry.archiveSession(sessionId, options)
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
        await this.relations.setArchiveBatch(current.id, {
          sessionIds: archivedIds,
          archivedAt: Date.now(),
        })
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
    return checkout.firstSessionId === sessionId ? checkout.id : undefined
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
      if (checkout.firstSessionId !== String(sessionId) || !ids.includes(String(sessionId))) {
        await this.archiveSessionDirect(sessionId, options)
        return
      }
      const candidates = (await this.checkoutCandidateSessions(checkout.id, registry)).filter(
        (id) => id !== String(sessionId),
      )
      const ordered = this.orderCheckoutArchiveSessions(checkout.id, candidates)
      if (options.stopActivity !== true) {
        const activities = await this.activeCheckoutSessionActivities([
          ...ordered,
          String(sessionId),
        ])
        if (activities.length > 0) throw new WorkspaceActiveSessionError(sessionId, activities)
      }
      // 最后归档首会话，这样 worktree 标签的归属会话归档时不再被其他成员引用。
      await this.archiveCheckoutLocked(
        checkout,
        [...ordered, String(sessionId)],
        registry,
        options.stopActivity === true,
      )
    })
  }

  private async activeCheckoutSessionActivities(
    sessionIds: readonly string[],
  ): Promise<SessionActivity[]> {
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
  private async checkoutCandidateSessions(
    checkoutId: string,
    registry: WorkspaceRegistryLike,
  ): Promise<string[]> {
    const archived = new Set(registry.archivedSessionIds.map(String))
    const candidates: string[] = []
    for (const sessionId of this.relations.sessionIdsOfCheckout(checkoutId)) {
      if (archived.has(sessionId)) continue
      if (!(await this.sessionExists(sessionId))) continue
      candidates.push(sessionId)
    }
    return candidates
  }

  private async sessionExists(sessionId: string): Promise<boolean> {
    const id = brandString<SessionId>(sessionId)
    if (this.ctx.sessions.get(id) !== undefined) return true
    return (await this.ctx.sessionPersistence.stat(id)) !== undefined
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
        this.ctx.logger.warn(
          'agentHub: failed to roll back archived checkout session ' +
            sessionId +
            ': ' +
            String(error),
        )
      }
    }
  }

  /**
   * 启动时独占清理：清掉孤立附属数据、空 Checkout 和孤立归档批次。
   */
  async cleanupStartupState(): Promise<void> {
    await this.relations.cleanupOrphanArtifacts()
    for (const [id] of this.relations.storedCheckouts()) {
      const members = this.relations.sessionIdsOfCheckout(id)
      if (members.length === 0) {
        await this.relations.deleteEmptyCheckout(id)
      }
    }
    this.ctx.emit('agent-hub/state-changed')
  }

  private async createCheckoutWithFirstSession(
    options: RegisterCheckoutOptions,
    firstSessionId: string,
  ): Promise<CheckoutRecord> {
    const draft = await this.buildCheckoutRecord(options)
    const record: CheckoutRecord = { ...draft, firstSessionId }
    await this.relations.putCheckout(record)
    return record
  }

  async bootstrapCheckoutBindings(): Promise<void> {
    await runCheckoutBootstrap({
      ctx: this.ctx,
      relations: this.relations,
      createCheckout: (options, firstSessionId) =>
        this.createCheckoutWithFirstSession(options, firstSessionId),
    })
  }
}
