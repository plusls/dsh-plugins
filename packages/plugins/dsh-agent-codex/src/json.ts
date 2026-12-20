/** JsonValue 序列化辅助；输入已由协议 schema 解析为 JsonValue。 */

import { z } from 'zod'
import type { JsonValue } from './protocol.ts'

export function jsonObject(value: Readonly<Record<string, unknown>>): JsonValue {
  const parsed = z.json().safeParse(value)
  if (!parsed.success) throw new TypeError('value is not a JSON object', { cause: parsed.error })
  return parsed.data
}

export function jsonText(value: JsonValue): string {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) {
    throw new TypeError('value is not JSON serializable')
  }
  return serialized
}
