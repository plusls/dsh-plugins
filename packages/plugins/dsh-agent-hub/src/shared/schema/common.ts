/** 共享 schema 基础：JSON、内容块、基础标量和统一解析错误。 */

import { z } from 'zod'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

export type { JsonValue }

export const jsonValueSchema: z.ZodType<JsonValue> = z.json()

/** 非 null 的 JSON 值，用于不能用 null 表示缺失的恢复 token。 */
export const nonNullJsonValueSchema: z.ZodType<JsonValue> = z.custom<JsonValue>(
  value => value !== null && isJsonValue(value),
  { message: 'expected a non-null JSON value' },
)

export const nonEmptyStringSchema = z.string().min(1)
export const positiveIntegerSchema = z.number().int().positive()
export const timestampSchema = z.number().int().nonnegative()

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isJsonValue)
  if (typeof value !== 'object') return false
  return Object.values(value).every(isJsonValue)
}

function hasString(record: Readonly<Record<string, unknown>>, key: string, allowEmpty = false): boolean {
  const value = record[key]
  return typeof value === 'string' && (allowEmpty || value.length > 0)
}

function isAttachment(value: unknown): boolean {
  return isRecord(value) && hasString(value, 'attachmentId')
}

/** 校验 DSH ContentBlock 的结构；宿主只接受 DSH llm 已声明的块种类。 */
function isContentBlock(value: unknown): value is ContentBlock {
  if (!isRecord(value)) return false
  switch (value.type) {
    case 'text':
    case 'reasoning':
      return hasString(value, 'text', true)
    case 'image':
      return isAttachment(value.attachment)
    case 'file':
      return isAttachment(value.attachment)
    case 'tool-call':
      return hasString(value, 'id') && hasString(value, 'name') && typeof value.arguments === 'string'
    case 'tool-addition':
    case 'tool-removal':
      return hasString(value, 'toolName')
    default:
      return false
  }
}

export function contentBlocksSchema(allowed?: ReadonlySet<string>): z.ZodType<readonly ContentBlock[]> {
  return z.array(z.custom<ContentBlock>(value => {
    if (!isContentBlock(value)) return false
    return allowed === undefined || allowed.has(value.type)
  }, { message: 'invalid content block' })).readonly()
}

export const historyContentBlocksSchema = contentBlocksSchema(new Set(['text', 'image', 'file']))

export function parseSchema<T>(schema: z.ZodType<T>, value: unknown, subject: string): T {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  const issue = result.error.issues[0]
  const path = issue === undefined ? '' : issue.path.map(String).join('.')
  const message = issue?.message ?? 'invalid value'
  throw new TypeError(subject + (path.length === 0 ? '' : '.' + path) + ': ' + message)
}
