/** 空白会话运行时切换：在首条消息前切换原生与 Hub 运行时，并迁移待建状态与 Forge 工作树请求。 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { HUB_SESSION_PREFIX } from '../shared/contract.ts'
import type { CheckoutRecord } from '../shared/schema/storage.ts'
import type { AdapterRegistry } from './adapter-registry.ts'
import type { WorkspaceLike } from './ambient.ts'
import type { CheckoutManager } from './checkout-manager.ts'
import type { LiveAgentPublisher } from './live-agent-publisher.ts'
import { validateLaunchConfig } from './models.ts'
import type { PendingCheckoutRecord, PendingCheckouts } from './pending-checkouts.ts'
import { appendForgeWorktreeRequest, pendingForgeWorktreeRequestOf } from './records.ts'
import type { HubRelations } from './relations.ts'
import { readStoredSession } from './session-snapshot.ts'
import { sessionDirectoryFrom } from './session-directory.ts'
import type { SessionLifecycle } from './session-lifecycle.ts'
import {
  canonicalExistingDirectory,
  newSessionId,
  requestedSelectionOf,
  resolvePresetId,
  type HubHandle,
  type ReplaceBlankRuntimeOptions,
} from './session-lifecycle-support.ts'

type PendingReplacementTarget =
  | { readonly kind: 'hub'; readonly sessionId: SessionId; readonly handle: HubHandle }
  | { readonly kind: 'native'; readonly sessionId: SessionId }

export interface BlankRuntimeSwitcherDeps {
  readonly ctx: Context
  readonly adapters: AdapterRegistry
  readonly relations: HubRelations
  readonly publisher: LiveAgentPublisher
  readonly checkouts: CheckoutManager
  readonly lifecycle: SessionLifecycle
  readonly pendingCheckouts: PendingCheckouts
}

export class BlankRuntimeSwitcher {
  constructor(private readonly deps: BlankRuntimeSwitcherDeps) {}

  private get ctx(): Context {
    return this.deps.ctx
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
    const currentAdapterId = oldIsHub ? this.deps.publisher.hubAgent(oldId)?.adapterId : undefined
    if (oldIsHub && currentAdapterId === undefined) throw new Error('pending Hub Session is not live: ' + String(oldId))
    if (!oldIsHub && options.runtime.kind === 'native') return { sessionId: options.sessionId }
    if (oldIsHub && options.runtime.kind === 'hub' && options.runtime.adapterId === currentAdapterId) {
      return { sessionId: options.sessionId }
    }
    const target: PendingReplacementTarget = options.runtime.kind === 'hub'
      ? { kind: 'hub', ...(await this.createPendingBlankHubSession(workspace, options.runtime, options.signal)) }
      : { kind: 'native', sessionId: await this.deps.checkouts.createPendingNativeSession(workspace.id) }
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
      const presetId = await resolvePresetId(this.ctx, runtime.agentPreset)
      handle = await this.deps.publisher.publishCreated({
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
        await this.deps.checkouts.archiveFailedSession(sessionId)
      } catch (cleanupError: unknown) {
        errors.push(cleanupError)
      }
      if (errors.length === 1) throw error
      throw new AggregateError(errors, 'pending Hub Session creation failed and cleanup also failed', { cause: error })
    }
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
    const currentAdapterId = currentRecord?.adapter_id ?? this.deps.publisher.hubAgent(oldId)?.adapterId
    if (currentAdapterId === undefined || currentAdapterId === null) throw new Error('Hub Session has no adapter record: ' + String(oldId))
    if (runtime.kind === 'native') {
      const created = await this.deps.checkouts.createNativeCheckoutSession(checkout.id, true, currentDirectory)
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
    const created = await this.deps.lifecycle.startBlankAgent({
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
    const handle = this.deps.publisher.handleOf(sessionId)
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
    const handle = this.deps.publisher.handleOf(sessionId)
    if (handle === undefined) return
    try {
      await handle.dispose()
    } catch (error: unknown) {
      this.ctx.logger.warn('agentHub: failed to dispose replaced Hub Session ' + String(sessionId) + ': '
        + (error instanceof Error ? error.message : String(error)))
    }
  }
}
