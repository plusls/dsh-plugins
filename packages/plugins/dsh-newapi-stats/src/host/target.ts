/** Host 对站点地址、访问令牌、凭据引用名与保存请求做 zod 边界校验。 */

import { createHash } from 'node:crypto'
import { z } from 'zod'
import { baseUrlSettingSchema, newApiRootOf, parseSchema } from '../shared.ts'

export interface SiteTarget {
  readonly baseUrl: string
}

/**
 * 按归一后的站点根地址派生访问令牌的 DSH 凭证引用名。
 * @param baseUrl - 已归一的站点根地址。
 * @returns 以站点地址哈希结尾的 POSIX 标识符。
 */
export function patCredentialRef(baseUrl: string): string {
  const digest = createHash('sha256').update(baseUrl).digest('hex').slice(0, 16)
  return 'NEWAPI_ACCESS_TOKEN_' + digest
}

/** 解析并归一站点地址；未配置或格式不对时抛出带字段位置的错误。 */
export function resolveSiteUrl(rawBaseUrl: string): SiteTarget {
  const rawBase = parseSchema(baseUrlSettingSchema, rawBaseUrl, 'baseUrl')
  if (rawBase === '') {
    throw new Error('未配置 New API 站点地址：在插件配置页填写站点地址与访问令牌')
  }
  const baseUrl = newApiRootOf(rawBase)
  if (baseUrl === null) throw new Error('baseUrl 不是有效的 http(s) 地址')
  return { baseUrl }
}

const rawPatTokenSchema = z
  .string()
  .trim()
  .min(1, '访问令牌不能为空')
  .regex(/^[\u0021-\u007E]+$/u, '访问令牌包含空白或控制字符')

/** 访问令牌只能放在 HTTP Authorization 头里，拒绝空白与控制字符。 */
export function normalizePat(rawToken: string): string {
  return parseSchema(rawPatTokenSchema, rawToken, '访问令牌')
}

export const patQuerySchema = z.object({ baseUrl: z.string().min(1) })
export type PatQuery = z.infer<typeof patQuerySchema>

export const patSaveBodySchema = z.object({
  baseUrl: z.string(),
  /** 不提供或为空时复用该站点已经保存的访问令牌。 */
  token: z.string().optional(),
})
export type PatSaveBody = z.infer<typeof patSaveBodySchema>

/** 解析配置页提交的保存请求。 */
export function parsePatSaveBody(raw: unknown): PatSaveBody {
  return parseSchema(patSaveBodySchema, raw, '保存请求')
}
