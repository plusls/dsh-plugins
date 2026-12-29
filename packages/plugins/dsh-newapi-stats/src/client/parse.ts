/** 用共享 zod schema 校验 Host 返回的快照与访问令牌状态。 */

import {
  channelQuotasStateSchema,
  errorResponseSchema,
  newApiSnapshotSchema,
  parseSchema,
  patCheckResultSchema,
  patSaveResponseSchema,
  patStatusSchema,
  type ChannelQuotasState,
  type NewApiSnapshot,
  type PatCheckResult,
  type PatSaveResponse,
  type PatStatusView,
} from '../shared.ts'

/** 解析 Host 快照；格式不符时抛出带字段位置的错误。 */
export function parseSnapshot(value: unknown): NewApiSnapshot {
  return parseSchema(newApiSnapshotSchema, value, '快照')
}

/** 解析渠道订阅余量响应。 */
export function parseChannelQuotas(value: unknown): ChannelQuotasState {
  return parseSchema(channelQuotasStateSchema, value, '渠道订阅余量')
}

/** 解析访问令牌状态。 */
export function parsePatStatus(value: unknown): PatStatusView {
  return parseSchema(patStatusSchema, value, '访问令牌状态')
}

/** 解析保存访问令牌的响应。 */
export function parsePatSaveResponse(value: unknown): PatSaveResponse {
  return parseSchema(patSaveResponseSchema, value, '访问令牌保存响应')
}

/** 解析访问令牌权限检查结果。 */
export function parsePatCheckResult(value: unknown): PatCheckResult {
  return parseSchema(patCheckResultSchema, value, '权限检查响应')
}

/** 从错误响应体里取出 error 字符串。 */
export function errorMessageOf(value: unknown): string | null {
  const parsed = errorResponseSchema.safeParse(value)
  return parsed.success ? parsed.data.error : null
}
