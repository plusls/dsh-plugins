/** 统一 timeline 记录的类型收窄与工具调用/结果合并辅助；不依赖 Zod 运行时。 */

import type { ExternalToolCall, ExternalToolResult } from './schema/external-tools.ts'
import type {
  ExternalToolCallTimelineRecord,
  ExternalToolResultTimelineRecord,
} from './schema/timeline.ts'

/** 结果必须和调用属于同一个 kind、同一版协议，才允许按 id 合并。 */
export function externalToolResultMatchesCall(
  call: ExternalToolCall,
  result: ExternalToolResult,
): boolean {
  if (call.kind === 'adapter_custom' || result.kind === 'adapter_custom') {
    return (
      call.kind === 'adapter_custom' &&
      result.kind === 'adapter_custom' &&
      call.adapterCustomKindVersion === result.adapterCustomKindVersion
    )
  }
  return call.kind === result.kind && call.kindVersion === result.kindVersion
}

export function externalToolCallOfTimelineRecord(
  record: ExternalToolCallTimelineRecord,
): ExternalToolCall {
  const { timelineVersion, type, ...call } = record
  if (timelineVersion !== 1 || type !== 'external-tool-call') {
    throw new TypeError('invalid external tool call timeline record')
  }
  return call
}

export function externalToolResultOfTimelineRecord(
  record: ExternalToolResultTimelineRecord,
): ExternalToolResult {
  const { timelineVersion, type, ...result } = record
  if (timelineVersion !== 1 || type !== 'external-tool-result') {
    throw new TypeError('invalid external tool result timeline record')
  }
  return result
}
