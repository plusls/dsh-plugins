/** 统一 timeline 协议：工具调用、工具结果与 adapter 自定义事件共用 plugin:agent-hub/timeline record。 */

import { z } from 'zod'
import { TIMELINE_KIND_PATTERN } from '../contract.ts'
import { jsonValueSchema, nonEmptyStringSchema, positiveIntegerSchema, timestampSchema } from './common.ts'
import {
  externalToolCallTimelineRecordSchema,
  externalToolResultTimelineRecordSchema,
  type ExternalToolCall,
  type ExternalToolCallTimelineRecord,
  type ExternalToolResult,
  type ExternalToolResultTimelineRecord,
} from './external-tools.ts'

/** adapter 自己的非工具事件；渲染器按 session 的 adapterType + kind + kindVersion 匹配。 */
export const adapterCustomTimelineEntrySchema = z.strictObject({
  type: z.literal('adapter_custom'),
  id: nonEmptyStringSchema,
  kind: z.string().regex(TIMELINE_KIND_PATTERN, 'invalid timeline kind'),
  kindVersion: positiveIntegerSchema,
  data: jsonValueSchema,
})
export type AdapterCustomTimelineEntry = z.infer<typeof adapterCustomTimelineEntrySchema>

export const adapterCustomTimelineRecordSchema = adapterCustomTimelineEntrySchema.extend({
  timelineVersion: z.literal(1),
})
export type AdapterCustomTimelineRecord = z.infer<typeof adapterCustomTimelineRecordSchema>

export const timelineRecordSchema = z.union([
  externalToolCallTimelineRecordSchema,
  externalToolResultTimelineRecordSchema,
  adapterCustomTimelineRecordSchema,
])
export type TimelineRecord = z.infer<typeof timelineRecordSchema>
export type {
  ExternalToolCallTimelineRecord,
  ExternalToolResultTimelineRecord,
}

export const timelineViewEntrySchema = z.strictObject({
  seq: z.number().int().nonnegative(),
  time: timestampSchema,
  record: timelineRecordSchema,
})
export type TimelineViewEntry = z.infer<typeof timelineViewEntrySchema>

export const timelineViewSchema = z.array(timelineViewEntrySchema)

/** 工具调用与结果共享身份；adapter 非工具事件按自身 id 合并。 */
export function timelineRecordKey(record: TimelineRecord): string {
  return record.type === 'adapter_custom' ? 'adapter:\u0000' + record.id : 'tool:\u0000' + record.id
}

export function externalToolCallOfTimelineRecord(record: ExternalToolCallTimelineRecord): ExternalToolCall {
  const { timelineVersion, type, ...call } = record
  if (timelineVersion !== 1 || type !== 'external-tool-call') {
    throw new TypeError('invalid external tool call timeline record')
  }
  return call
}

export function externalToolResultOfTimelineRecord(record: ExternalToolResultTimelineRecord): ExternalToolResult {
  const { timelineVersion, type, ...result } = record
  if (timelineVersion !== 1 || type !== 'external-tool-result') {
    throw new TypeError('invalid external tool result timeline record')
  }
  return result
}
