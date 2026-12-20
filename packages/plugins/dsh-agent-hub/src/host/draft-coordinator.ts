/** 草稿状态与串行变更的唯一所有者：目标、运行时、配置、占位池、待建组目标与提交幂等记录。 */

import type { HarnessConfigState } from '../shared/schema/adapter.ts'
import type { HubDraftSessionTarget, HubDraftSessionView } from '../shared/schema/hub.ts'
import { sameRuntimeTarget, type SessionRuntimeTarget } from '../shared/schema/session-runtime.ts'

export interface DraftSessionRecord {
  readonly target: HubDraftSessionTarget
  readonly runtime: SessionRuntimeTarget
  readonly config: HarnessConfigState | null
}

export interface PendingDraftCheckout {
  readonly workspaceId: string
  readonly checkoutTitle: string | null
}

/** 判断两个草稿目标是否指向同一个提交目的地；新建 Checkout 的标题不参与目的地比较。 */
export function sameDraftDestination(
  left: HubDraftSessionTarget,
  right: HubDraftSessionTarget,
): boolean {
  if (left.kind !== right.kind) return false
  return left.kind === 'new-checkout' && right.kind === 'new-checkout'
    ? left.workspaceId === right.workspaceId
    : left.kind === 'existing-checkout' && right.kind === 'existing-checkout'
      ? left.checkoutId === right.checkoutId
      : false
}

function sameDraftRecord(left: DraftSessionRecord, right: DraftSessionRecord): boolean {
  if (!sameRuntimeTarget(left.runtime, right.runtime)) return false
  if (JSON.stringify(left.config) !== JSON.stringify(right.config)) return false
  if (left.target.kind !== right.target.kind) return false
  if (left.target.kind === 'new-checkout' && right.target.kind === 'new-checkout') {
    return (
      left.target.workspaceId === right.target.workspaceId &&
      left.target.checkoutTitle === right.target.checkoutTitle
    )
  }
  return (
    left.target.kind === 'existing-checkout' &&
    right.target.kind === 'existing-checkout' &&
    left.target.checkoutId === right.target.checkoutId
  )
}

export class DraftCoordinator {
  private readonly records = new Map<string, DraftSessionRecord>()
  private readonly reusablePlaceholders = new Map<string, Set<string>>()
  private readonly pendingDraftCheckouts = new Map<string, PendingDraftCheckout>()
  private readonly committedPrompts = new Map<string, string>()
  private readonly tails = new Map<string, Promise<unknown>>()

  /** 按目标 key 串行草稿操作；无关 Workspace 或 Session 之间互不阻塞。 */
  serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(task)
    const tracked = next.then(
      () => undefined,
      () => undefined,
    )
    this.tails.set(key, tracked)
    void tracked.finally(() => {
      if (this.tails.get(key) === tracked) this.tails.delete(key)
    })
    return next
  }

  get(sessionId: string): DraftSessionRecord | undefined {
    return this.records.get(sessionId)
  }

  set(sessionId: string, record: DraftSessionRecord): boolean {
    const previous = this.records.get(sessionId)
    if (previous !== undefined && sameDraftRecord(previous, record)) return false
    this.records.set(sessionId, {
      runtime: record.runtime,
      target: record.target,
      config: record.config,
    })
    return true
  }

  delete(sessionId: string): boolean {
    return this.records.delete(sessionId)
  }

  list(): HubDraftSessionView[] {
    return [...this.records.entries()].map(([sessionId, record]) => ({
      sessionId,
      runtime: record.runtime,
      target: record.target,
      config: record.config,
    }))
  }

  take(sessionId: string): HubDraftSessionView | undefined {
    const record = this.records.get(sessionId)
    if (record === undefined) return undefined
    this.records.delete(sessionId)
    return { sessionId, runtime: record.runtime, target: record.target, config: record.config }
  }

  placeholderIds(workspaceId: string): readonly string[] {
    return [...(this.reusablePlaceholders.get(workspaceId) ?? [])]
  }

  rememberPlaceholder(workspaceId: string, sessionId: string): void {
    const pool = this.reusablePlaceholders.get(workspaceId) ?? new Set<string>()
    pool.add(sessionId)
    this.reusablePlaceholders.set(workspaceId, pool)
  }

  removePlaceholder(workspaceId: string, sessionId: string): void {
    const pool = this.reusablePlaceholders.get(workspaceId)
    if (pool === undefined) return
    pool.delete(sessionId)
    if (pool.size === 0) this.reusablePlaceholders.delete(workspaceId)
  }

  pendingCheckout(sessionId: string): PendingDraftCheckout | undefined {
    return this.pendingDraftCheckouts.get(sessionId)
  }

  setPendingCheckout(sessionId: string, target: HubDraftSessionTarget): void {
    if (target.kind !== 'new-checkout') return
    this.pendingDraftCheckouts.set(sessionId, {
      workspaceId: target.workspaceId,
      checkoutTitle: target.checkoutTitle,
    })
  }

  clearPendingCheckout(sessionId: string): void {
    this.pendingDraftCheckouts.delete(sessionId)
  }

  committedPrompt(sessionId: string, requestId: string): string | undefined {
    return this.committedPrompts.get(sessionId + '\0' + requestId)
  }

  rememberCommittedPrompt(sessionId: string, requestId: string, targetSessionId: string): void {
    this.committedPrompts.set(sessionId + '\0' + requestId, targetSessionId)
    if (this.committedPrompts.size <= 512) return
    const oldest = this.committedPrompts.keys().next().value
    if (oldest !== undefined) this.committedPrompts.delete(oldest)
  }
}
