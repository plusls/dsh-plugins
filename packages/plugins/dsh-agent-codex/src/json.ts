/** JsonValue 序列化辅助；输入已由协议 schema 解析为 JsonValue。 */

import type { JsonValue } from './protocol.ts'

/** 内部已构造的 JSON 对象直接作为 JsonValue 使用，不在内部重复校验。 */
export function jsonObject(value: Readonly<Record<string, JsonValue>>): JsonValue {
  return value
}

export function jsonText(value: JsonValue): string {
  const serialized = JSON.stringify(value)
  // JSON.stringify 的 TS 签名包含 undefined；JsonValue 不会触发该分支，这里维护非空返回契约。
  if (serialized === undefined) {
    throw new TypeError('value is not JSON serializable')
  }
  return serialized
}
