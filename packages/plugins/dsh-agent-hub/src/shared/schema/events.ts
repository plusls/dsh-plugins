/** adapter 事件 schema：Hub 只接受通过校验的事件进入 session 投影。 */

import { z } from 'zod'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { contentBlocksSchema, nonEmptyStringSchema, nonNullJsonValueSchema } from './common.ts'
import { sessionInfoSchema } from './adapter.ts'
import { adapterCustomTimelineEntrySchema } from './timeline.ts'
import { externalToolCallSchema, externalToolResultSchema } from './external-tools.ts'

export const errorSchema = z.strictObject({
  message: nonEmptyStringSchema,
  /** code 为 null 表示外部未提供错误码。 */
  code: nonEmptyStringSchema.nullable(),
})

const tokenCountSchema = z.number().finite().nonnegative()

const tokenUsageSchema = z
  .strictObject({
    inputTokens: tokenCountSchema,
    outputTokens: tokenCountSchema,
    totalTokens: tokenCountSchema.optional(),
    cacheReadTokens: tokenCountSchema.optional(),
    cacheWriteTokens: tokenCountSchema.optional(),
    reasoningTokens: tokenCountSchema.optional(),
  })
  .transform((usage): TokenUsage => ({
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
    ...(usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens }),
    ...(usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens }),
    ...(usage.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens }),
  }))

const assistantEventSchema = z.strictObject({
  type: z.literal('assistant'),
  content: contentBlocksSchema(),
  interrupted: z.literal(true).optional(),
  usage: tokenUsageSchema.optional(),
  model: z.string().optional(),
  turnId: nonEmptyStringSchema,
  revertToken: nonNullJsonValueSchema.optional(),
})

const deltaEventSchema = z.strictObject({
  type: z.literal('assistant-delta'),
  turnId: nonEmptyStringSchema,
  block: z.enum(['text', 'reasoning']),
  index: z.number().int().nonnegative(),
  text: z.string(),
})

const timelineEventSchema = z.strictObject({
  type: z.literal('timeline'),
  entry: adapterCustomTimelineEntrySchema,
  turnId: nonEmptyStringSchema,
})

const externalToolCallEventSchema = z.strictObject({
  type: z.literal('external-tool-call'),
  turnId: nonEmptyStringSchema,
  call: externalToolCallSchema,
})

const externalToolResultEventSchema = z.strictObject({
  type: z.literal('external-tool-result'),
  turnId: nonEmptyStringSchema,
  result: externalToolResultSchema,
})

const catalogEventSchema = z.strictObject({ type: z.literal('catalog') })
const configEventSchema = sessionInfoSchema.extend({ type: z.literal('config') })
/** External harness 主动切换自己的工作目录后上报新目录；会话级事件，不带 turnId。 */
const cwdEventSchema = z.strictObject({ type: z.literal('cwd'), cwd: nonEmptyStringSchema })
export const turnEndReasonSchema = z.enum([
  'completed',
  'aborted',
  'error',
  'max-tokens',
  'refusal',
])
export type HarnessTurnEndReason = z.infer<typeof turnEndReasonSchema>

const turnEndFields = {
  type: z.literal('turn-end'),
  turnId: nonEmptyStringSchema,
} as const

const turnEndEventSchema = z.discriminatedUnion('reason', [
  z.strictObject({
    ...turnEndFields,
    reason: z.literal('error'),
    error: errorSchema,
  }),
  z.strictObject({
    ...turnEndFields,
    reason: z.literal('completed'),
  }),
  z.strictObject({
    ...turnEndFields,
    reason: z.literal('aborted'),
  }),
  z.strictObject({
    ...turnEndFields,
    reason: z.literal('max-tokens'),
  }),
  z.strictObject({
    ...turnEndFields,
    reason: z.literal('refusal'),
  }),
])

const fatalEventSchema = z.strictObject({
  type: z.literal('fatal'),
  error: errorSchema,
})

export const harnessEventSchema = z.discriminatedUnion('type', [
  assistantEventSchema,
  deltaEventSchema,
  timelineEventSchema,
  externalToolCallEventSchema,
  externalToolResultEventSchema,
  catalogEventSchema,
  configEventSchema,
  cwdEventSchema,
  turnEndEventSchema,
  fatalEventSchema,
])
export type HarnessEvent = z.infer<typeof harnessEventSchema>
