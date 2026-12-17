/** Checkout 目录解析、原生空白会话创建与工作区挂载。 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { HUB_SESSION_PREFIX } from '../shared/contract.ts'
import type { HubRelations } from './relations.ts'
import { isSessionControllerLike, type WorkspaceLike } from './ambient.ts'
import type { CheckoutRecord } from '../shared/schema/storage.ts'
import { sessionDirectoryFrom } from './session-directory.ts'
import {
  canonicalExistingDirectory,
  type SessionLifecycleDeps,
} from './session-lifecycle-support.ts'

export interface CheckoutSessionsDeps {
  readonly ctx: Context
  readonly relations: HubRelations
  readonly createCheckout: SessionLifecycleDeps['createCheckout']
}

export class CheckoutSessions {
  constructor(private readonly deps: CheckoutSessionsDeps) {}

  private get ctx(): Context {
    return this.deps.ctx
  }

  private get relations(): HubRelations {
    return this.deps.relations
  }

  /** 解析 Checkout 记录里的工作区；旧记录缺失归属时由调用方回退路径匹配。 */
  checkoutWorkspace(checkout: CheckoutRecord): WorkspaceLike | undefined {
    if (checkout.workspaceId === undefined) return undefined
    const registry = this.ctx.get('workspaceRegistry')
    return registry?.list().find(workspace => workspace.id === checkout.workspaceId)
  }

  /**
   * 让 Session 归属 Checkout 路径对应的 DSH Workspace。
   * DSH Workspace 只接受 cwd 精确等于 Workspace 路径的 Session，因此子目录 Checkout 会创建或复用该目录自己的
   * Workspace，而不是把 Session 塞进父 Workspace；Hub 的项目分组由 Checkout.workspaceId 单独维护。
   */
  private async attachSessionToCheckoutWorkspace(path: string, sessionId: SessionId): Promise<void> {
    const registry = this.ctx.get('workspaceRegistry')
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
      return {
        record: await this.deps.createCheckout({ path: canonical }),
        created: true,
      }
    }
    if (callerSessionId === undefined) {
      throw new TypeError('checkoutId or cwd is required when no Session is calling')
    }
    const bound = this.relations.checkoutOfSession(callerSessionId)
    if (bound === undefined) throw new TypeError('calling Session has no checkout; pass checkoutId or cwd')
    return { record: await this.requireUsableCheckout(bound.id), created: false }
  }

  async requireUsableCheckout(id: string): Promise<CheckoutRecord> {
    const record = this.relations.checkout(id)
    if (record === undefined) throw new Error('unknown checkout ' + id)
    if (record.archived) throw new Error('checkout is archived: ' + id)
    const canonical = await canonicalExistingDirectory(record.path)
    if (canonical !== record.path) throw new Error('checkout directory no longer matches its registered path: ' + id)
    return record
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
      await relations.bindSessionCheckout(String(actual), checkoutId)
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
    const archived = new Set((this.ctx.get('workspaceRegistry')?.archivedSessionIds ?? []).map(String))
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

  private async rollbackCheckout(target: { record: CheckoutRecord; created: boolean }): Promise<void> {
    if (target.created) await this.relations.removeCheckout(target.record.id)
  }

  async failCreation(
    target: { record: CheckoutRecord; created: boolean },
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
    try {
      await this.rollbackCheckout(target)
    } catch (cleanupError: unknown) {
      errors.push(cleanupError)
    }
    if (errors.length === 1) throw error
    throw new AggregateError(errors, 'Agent creation failed and cleanup also failed')
  }

  /** 失败创建留下的 Session 不供用户使用；DSH 只有归档语义，没有删除接口。 */
  async archiveFailedSession(sessionId: SessionId): Promise<void> {
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined) return
    if (await this.ctx.sessionPersistence.stat(sessionId) === undefined) return
    await registry.archiveSession(sessionId, { stopActivity: true })
  }
}
