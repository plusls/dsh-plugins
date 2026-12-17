/** Hub 时间线条目：Hub 标准条目与 adapter 私有条目共用外层 envelope。 */

import { z } from 'zod'
import { TIMELINE_KIND_PATTERN } from '../contract.ts'
import { jsonValueSchema, nonEmptyStringSchema, positiveIntegerSchema, timestampSchema } from './common.ts'

const externalHarnessToolCallSchema = z.strictObject({
  owner: z.literal('hub'),
  kind: z.literal('external-harness-tool-call'),
  version: z.literal(1),
  data: z.strictObject({
    callId: nonEmptyStringSchema,
    name: nonEmptyStringSchema,
    status: z.enum(['running', 'completed', 'failed', 'cancelled']),
    summary: z.string().optional(),
  }),
}).superRefine((entry, context) => {
  if (entry.data.status !== 'running' && entry.data.summary === undefined) {
    context.addIssue({ code: 'custom', path: ['data', 'summary'], message: 'finished external tool call needs a result summary' })
  }
})

const pluginTimelineEntrySchema = z.strictObject({
  owner: z.literal('plugin'),
  /** 稳定身份；同一身份的新记录在投影中覆盖旧条目。 */
  id: nonEmptyStringSchema,
  kind: z.string().regex(TIMELINE_KIND_PATTERN, 'invalid timeline kind'),
  version: positiveIntegerSchema,
  data: jsonValueSchema,
})

export const timelineEntrySchema = z.discriminatedUnion('owner', [
  externalHarnessToolCallSchema,
  pluginTimelineEntrySchema,
])
export type HubTimelineEntry = z.infer<typeof externalHarnessToolCallSchema>
export type PluginTimelineEntry = z.infer<typeof pluginTimelineEntrySchema>
export type TimelineEntry = z.infer<typeof timelineEntrySchema>

export const timelineRecordSchema = z.strictObject({
  entry: timelineEntrySchema,
})
export type TimelineRecord = z.infer<typeof timelineRecordSchema>

export const timelineViewEntrySchema = z.strictObject({
  seq: z.number().int().nonnegative(),
  time: timestampSchema,
  entry: timelineEntrySchema,
})
export type TimelineViewEntry = z.infer<typeof timelineViewEntrySchema>

export const timelineViewSchema = z.array(timelineViewEntrySchema)
