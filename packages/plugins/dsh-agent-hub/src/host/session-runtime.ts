/** 从 adapter_sessions 行读取会话运行时；原生 DSH 会话没有这张表的记录。 */

import type { SessionRuntime } from '../shared/schema/session-runtime.ts'
import type { AdapterSessionRecord } from '../shared/schema/storage.ts'

export function sessionRuntimeOfRecord(record: AdapterSessionRecord): SessionRuntime {
  return { kind: 'adapter', adapterType: record.adapterType, adapterId: record.adapterId }
}
