/** 草稿状态与串行变更的唯一所有者：归属目标、运行时、配置与提交幂等记录。 */

import type { HarnessConfigState } from '../shared/schema/adapter.ts'
import type { HubDraftSessionView, SessionOwner } from '../shared/schema/hub.ts'
import { sameRuntimeTarget, type SessionRuntimeTarget } from '../shared/schema/session-runtime.ts'

export interface DraftSessionRecord {
  readonly owner: SessionOwner
  readonly runtime: SessionRuntimeTarget
  readonly config: HarnessConfigState | null
}

export function sameSessionOwner(left: SessionOwner, right: SessionOwner): boolean {
  if (left.kind !== right.kind) return false
  return left.kind === 'agent' && right.kind === 'agent'
    ? left.sessionId === right.sessionId
    : left.kind === 'workspace' && right.kind === 'workspace'
      ? left.workspaceId === right.workspaceId
      : false
}

function sameDraftRecord(left: DraftSessionRecord, right: DraftSessionRecord): boolean {
  if (!sameRuntimeTarget(left.runtime, right.runtime)) return false
  if (JSON.stringify(left.config) !== JSON.stringify(right.config)) return false
  return sameSessionOwner(left.owner, right.owner)
}

export class DraftCoordinator {
  private readonly records = new Map<string, DraftSessionRecord>()
  private readonly committedPrompts = new Map<string, string>()
  private readonly tails = new Map<string, Promise<unknown>>()

  /** 按目标 key 串行草稿操作；无关 Session 之间互不阻塞。 */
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
      owner: record.owner,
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
      owner: record.owner,
      config: record.config,
    }))
  }

  take(sessionId: string): HubDraftSessionView | undefined {
    const record = this.records.get(sessionId)
    if (record === undefined) return undefined
    this.records.delete(sessionId)
    return { sessionId, runtime: record.runtime, owner: record.owner, config: record.config }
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
