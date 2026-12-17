/** 仍留在 Session 日志中的 Hub plugin record schema。 */

import { z } from 'zod'
import { jsonValueSchema } from './common.ts'

export const checkpointRecordSchema = z.strictObject({
  token: jsonValueSchema,
  eventSeq: z.number().int().nonnegative(),
})
export type CheckpointRecord = z.infer<typeof checkpointRecordSchema>
