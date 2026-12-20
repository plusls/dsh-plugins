/** 从 Hub SQLite sessions 行推导会话运行时，避免各调用方重复判定 adapter 字段。 */

import type { SessionRuntime } from '../shared/schema/session-runtime.ts'
import type { StoredSessionRecord } from '../shared/schema/storage.ts'

export function sessionRuntimeOfRecord(record: StoredSessionRecord): SessionRuntime {
  if (record.adapter_type === null) return { kind: 'dsh' }
  return { kind: 'adapter', adapterType: record.adapter_type, adapterId: record.adapter_id }
}
