/** 旧版 agent_hub 存储结构，仅供 v9 一次性数据迁移读取；运行时代码不得引用 Checkout 类型。 */

import { z } from 'zod'
import { nonEmptyStringSchema, timestampSchema } from '../shared/schema/common.ts'
import { sessionOriginSchema } from '../shared/schema/storage.ts'

/** v7/v8 Checkout 记录；v7 可能没有 firstSessionId。 */
export const legacyCheckoutRecordSchema = z.strictObject({
  id: z.string(),
  workspaceId: nonEmptyStringSchema,
  path: z.string(),
  kind: z.enum(['local', 'worktree']),
  archived: z.boolean(),
  createdAt: z.number(),
  title: z.string().nullable(),
  firstSessionId: nonEmptyStringSchema.optional(),
})
export type LegacyCheckoutRecord = z.infer<typeof legacyCheckoutRecordSchema>

export const legacyCheckoutArchiveBatchSchema = z.strictObject({
  sessionIds: z.array(z.string()),
  archivedAt: z.number(),
})
export type LegacyCheckoutArchiveBatch = z.infer<typeof legacyCheckoutArchiveBatchSchema>

const legacyNativeSessionRecordSchema = z.strictObject({
  checkout_id: nonEmptyStringSchema,
  created_at: timestampSchema,
  adapter_type: z.null(),
  adapter_id: z.null(),
  origin: z.null(),
})

const legacyAdapterSessionRecordSchema = z.strictObject({
  checkout_id: nonEmptyStringSchema,
  created_at: timestampSchema,
  adapter_type: nonEmptyStringSchema,
  adapter_id: nonEmptyStringSchema,
  origin: sessionOriginSchema,
})

/** 旧 sessions 表同时保存原生占位与 adapter 行，均带 checkout_id。 */
export const legacyStoredSessionRecordSchema = z.union([
  legacyNativeSessionRecordSchema,
  legacyAdapterSessionRecordSchema,
])
export type LegacyStoredSessionRecord = z.infer<typeof legacyStoredSessionRecordSchema>
