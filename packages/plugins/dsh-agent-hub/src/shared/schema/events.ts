/** adapter 事件 schema：Hub 只接受通过校验的事件进入 session 投影。 */

import { z } from 'zod'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { contentBlocksSchema, isRecord, jsonValueSchema, nonEmptyStringSchema } from './common.ts'
import { sessionInfoSchema } from './adapter.ts'
import { adapterCustomTimelineEntrySchema } from './timeline.ts'
import { externalToolCallSchema, externalToolResultSchema } from './external-tools.ts'

const errorSchema = z.strictObject({
  message: z.string(),
  code: z.string().optional(),
})

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isTokenUsage(value: unknown): value is TokenUsage {
  if (!isRecord(value)) return false
  if (!isCount(value.inputTokens) || !isCount(value.outputTokens)) return false
  for (const key of ['totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    const field = value[key]
    if (field !== undefined && !isCount(field)) return false
  }
  return true
}

const tokenUsageSchema = z.custom<TokenUsage>(isTokenUsage, { message: 'invalid token usage' })

const identityShape = {
  turnId: nonEmptyStringSchema,
  revertToken: jsonValueSchema.optional(),
}

const assistantEventSchema = z.strictObject({
  type: z.literal('assistant'),
  content: contentBlocksSchema(),
  interrupted: z.literal(true).optional(),
  usage: tokenUsageSchema.optional(),
  model: z.string().optional(),
  ...identityShape,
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
  ...identityShape,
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
export const turnEndReasonSchema = z.enum(['completed', 'aborted', 'error', 'max-tokens', 'refusal'])
export type HarnessTurnEndReason = z.infer<typeof turnEndReasonSchema>

const turnEndEventSchema = z.strictObject({
  type: z.literal('turn-end'),
  turnId: nonEmptyStringSchema,
  reason: turnEndReasonSchema,
  error: errorSchema.optional(),
})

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
