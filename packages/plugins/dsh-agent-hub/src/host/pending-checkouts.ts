/** 原生 blank Session 的待创建 Checkout 状态；持久值同时写在会话日志的 plugin record 里。 */

import type { PendingCheckoutRecord } from '../shared/schema/records.ts'
import type { HubPendingCheckoutView } from '../shared/schema/hub.ts'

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
