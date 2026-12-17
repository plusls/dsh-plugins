/** 待创建 Checkout 的纯内存状态；首条消息创建 Checkout 前不回写会话日志或 SQLite。 */

import type { HubPendingCheckoutView } from '../shared/schema/hub.ts'

export interface PendingCheckoutRecord {
  readonly workspaceId: string
  readonly title: string | null
}

export class PendingCheckouts {
  private readonly records = new Map<string, PendingCheckoutRecord>()

  set(sessionId: string, record: PendingCheckoutRecord): boolean {
    const previous = this.records.get(sessionId)
    if (previous !== undefined && previous.workspaceId === record.workspaceId && previous.title === record.title) return false
    this.records.set(sessionId, { ...record })
    return true
  }

  get(sessionId: string): PendingCheckoutRecord | undefined {
    return this.records.get(sessionId)
  }

  delete(sessionId: string): boolean {
    return this.records.delete(sessionId)
  }

  list(): HubPendingCheckoutView[] {
    return [...this.records.entries()].map(([sessionId, record]) => ({
      sessionId,
      workspaceId: record.workspaceId,
      title: record.title,
    }))
  }
}
