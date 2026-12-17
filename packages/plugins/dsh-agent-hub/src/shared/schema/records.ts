/** Session plugin record 与存储记录 schema。 */

import { z } from 'zod'
import { ADAPTER_ID_PATTERN, HARNESS_PROTOCOL_VERSION } from '../contract.ts'
import { jsonValueSchema, nonEmptyStringSchema } from './common.ts'
import { providerOptionsSchema } from './adapter.ts'

export const pendingLaunchSchema = z.union([
  z.strictObject({
    kind: z.literal('fork'),
    parentSessionId: nonEmptyStringSchema,
  }),
  z.strictObject({
    kind: z.literal('revert'),
    parentSessionId: nonEmptyStringSchema,
    token: jsonValueSchema,
  }),
  z.strictObject({ kind: z.literal('import') }),
])

export const sessionRecordSchema = z.strictObject({
  protocolVersion: z.literal(HARNESS_PROTOCOL_VERSION),
  adapterId: z.string().regex(ADAPTER_ID_PATTERN),
  sessionId: nonEmptyStringSchema,
  launch: pendingLaunchSchema.optional(),
})
export type SessionRecord = z.infer<typeof sessionRecordSchema>

export const configRecordSchema = z.strictObject({
  mode: nonEmptyStringSchema.optional(),
  providerOptions: providerOptionsSchema,
})
export type ConfigRecord = z.infer<typeof configRecordSchema>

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
