/**
 * Host 响应解析：网络返回的数据用共享 zod 协议校验，字段缺失或类型不符时直接抛错。
 *
 * @module client/stats-parse
 */

import { statsResponseSchema } from '../stats-contract.ts'
import type { StatsResponse } from '../stats-contract.ts'

/**
 * 解析 Host 返回的响应体。
 * @param value - 响应 JSON。
 * @returns 校验后的 StatsResponse。
 */
export function parseStatsResponse(value: unknown): StatsResponse {
  return statsResponseSchema.parse(value).stats
}
