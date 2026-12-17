/** 仍留在 Session 日志中的 Hub plugin record schema。 */

import { z } from 'zod'
import { jsonValueSchema, nonEmptyStringSchema } from './common.ts'

export const checkpointRecordSchema = z.strictObject({
  token: jsonValueSchema,
  eventSeq: z.number().int().nonnegative(),
})
export type CheckpointRecord = z.infer<typeof checkpointRecordSchema>

/** 原生新会话上等待首条消息创建 Checkout 的记录；最新一条记录覆盖之前的值。 */
export const pendingCheckoutRecordSchema = z.strictObject({
  workspaceId: nonEmptyStringSchema,
  title: z.string().nullable(),
})
export type PendingCheckoutRecord = z.infer<typeof pendingCheckoutRecordSchema>
