/** Host 与 Client 共用的 New API 快照协议、路由常量与 zod schema。 */

import { z } from 'zod'

/** Host 注册的精确 Fetch 路由。 */
export const SNAPSHOT_ROUTE = '/api/newapi-stats/snapshot'

// 浏览器按文档相对路径访问应用路由，Web 壳挂在子路径下时不会跳出挂载点。
export const SNAPSHOT_REQUEST_PATH = SNAPSHOT_ROUTE.slice(1)

/** 保存和查询访问令牌的路由。 */
export const PAT_ROUTE = '/api/newapi-stats/pat'
export const PAT_REQUEST_PATH = PAT_ROUTE.slice(1)
/** 检查访问令牌权限的路由。 */
export const PAT_CHECK_ROUTE = '/api/newapi-stats/pat/check'
export const PAT_CHECK_REQUEST_PATH = PAT_CHECK_ROUTE.slice(1)
/** 查询管理员视角渠道订阅余量的路由。 */
export const CHANNEL_QUOTAS_ROUTE = '/api/newapi-stats/channel-quotas'
export const CHANNEL_QUOTAS_REQUEST_PATH = CHANNEL_QUOTAS_ROUTE.slice(1)

/** 配置里允许的 http(s) 站点根地址；空字符串表示未配置。 */
export const URL_SETTING_PATTERN = /^(?:https?:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?)?$/u

/** 地址配置是否可保存：只接受 http(s)，不允许用户信息、查询参数或片段。 */
export function isBaseUrlSetting(value: string): boolean {
  if (value === '') return true
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  return url.username === '' && url.password === '' && url.search === '' && url.hash === ''
}

/**
 * 把站点地址归一成 New API 根地址：去掉查询参数与协议版本后缀。
 * @param baseUrl - 配置或用户输入的站点地址。
 * @returns 站点根地址，无法使用 http(s) 地址时为 null。
 */
export function newApiRootOf(baseUrl: string): string | null {
  let url: URL
  try {
    url = new URL(baseUrl.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  url.search = ''
  url.hash = ''
  const path = url.pathname.replace(/\/+$/, '').replace(/\/(?:v1|v1beta)$/, '')
  return url.origin + path
}

/** 时区名必须能被 Intl 接受，Host 用它把小时桶合并成浏览器本地日期。 */
export function isValidTimeZone(value: string): boolean {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: value })
    return formatter.resolvedOptions().timeZone !== ''
  } catch {
    return false
  }
}

/** 用 schema 解析外部输入；失败时报告字段路径和原因。 */
export function parseSchema<T>(schema: z.ZodType<T>, value: unknown, subject: string): T {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  const issue = result.error.issues[0]
  const path = issue === undefined ? '' : issue.path.map(String).join('.')
  const message = issue?.message ?? '格式不合法'
  throw new TypeError(subject + (path.length === 0 ? '' : '.' + path) + ': ' + message)
}

/** 配置页输入的站点地址；空字符串按协议表示未配置。 */
export const baseUrlSettingSchema = z
  .string()
  .trim()
  .refine(isBaseUrlSetting, '站点地址必须是 http 或 https 地址，且不能包含用户信息、查询参数或片段')

const finiteNumber = z.number().finite()
const nonNegativeNumber = finiteNumber.nonnegative()
const nonNegativeInteger = finiteNumber.int().nonnegative()
const positiveNumber = finiteNumber.positive()

/** 货币显示配置，来自 New API 的 /api/status。 */
export const currencyViewSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('currency'),
    /** 显示用货币符号。 */
    symbol: z.string().min(1),
    /** 从 USD 换算到显示货币的汇率；USD 为 1。 */
    exchangeRate: positiveNumber,
    /** 1 USD 对应的 quota 数量。 */
    quotaPerUnit: positiveNumber,
  }),
  z.object({
    kind: z.literal('custom'),
    symbol: z.string().min(1),
    exchangeRate: positiveNumber,
    quotaPerUnit: positiveNumber,
  }),
  z.object({
    kind: z.literal('tokens'),
    /** TOKENS 展示类型不使用货币符号。 */
    symbol: z.null(),
    exchangeRate: positiveNumber,
    quotaPerUnit: positiveNumber,
  }),
])
export type CurrencyView = z.infer<typeof currencyViewSchema>

export const DEFAULT_CURRENCY: CurrencyView = {
  kind: 'currency',
  symbol: '$',
  exchangeRate: 1,
  quotaPerUnit: 500_000,
}

/** 当前访问令牌对应的账户余额。 */
export const balanceViewSchema = z.object({
  username: z.string().min(1),
  /** 用户设置的显示名；未设置时为 null。 */
  displayName: z.string().nullable(),
  /** 用户所在分组；没有分组时为 null。 */
  group: z.string().nullable(),
  /** 余额可以为负，New API 会把欠费记为负数。 */
  remainingUsd: finiteNumber,
  usedUsd: nonNegativeNumber,
  requestCount: nonNegativeInteger,
})
export type BalanceView = z.infer<typeof balanceViewSchema>

/** 一天的用量，按浏览器时区把 New API 的小时桶合并而成。 */
export const usageDaySchema = z.object({
  /** 浏览器时区下的日期，形如 YYYY-MM-DD。 */
  time: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
  calls: nonNegativeInteger,
  /** 合计：未缓存的输入与输出加缓存读写，与 dsh-magpie-stats 的 token 口径一致。 */
  tokens: nonNegativeNumber,
  cacheRead: nonNegativeNumber,
  cacheWrite: nonNegativeNumber,
  /** 按 quota_per_unit 换算后的美元花费。 */
  cost: nonNegativeNumber,
})
export type UsageDay = z.infer<typeof usageDaySchema>

/** 一个模型的每日用量图表。 */
export const modelUsageSeriesSchema = z.object({
  model: z.string(),
  days: z.array(usageDaySchema),
})
export type ModelUsageSeries = z.infer<typeof modelUsageSeriesSchema>

export const usageViewSchema = z.object({
  days: z.array(usageDaySchema),
  /** 有 token 用量的全部模型，按 30 天合计从多到少排列。 */
  models: z.array(modelUsageSeriesSchema),
})
export type UsageView = z.infer<typeof usageViewSchema>

/** 一个渠道订阅窗口的展示数据。 */
export const channelQuotaWindowSchema = z.object({
  name: z.string().min(1),
  /** 已用百分比，0 到 100；没有比例时为 null。 */
  usedPercent: z.number().finite().min(0).max(100).nullable(),
  /** 已用数量；只有按数量计的窗口有值，其余为 null。 */
  used: z.number().finite().nonnegative().nullable(),
  /** 上限数量；只有按数量计的窗口有值，其余为 null。 */
  limit: z.number().finite().nonnegative().nullable(),
  /** 单位文本；上游未提供单位时为 null。 */
  unit: z.string().min(1).nullable(),
  /** 重置时间的 ISO 字符串；没有重置时间时为 null。 */
  resetsAt: z.iso.datetime().nullable(),
})
export type ChannelQuotaWindowView = z.infer<typeof channelQuotaWindowSchema>

/** 一个 New API 渠道的订阅余量卡片。 */
export const channelQuotaCardSchema = z.object({
  id: z.number().int().nonnegative(),
  name: z.string().min(1),
  /** New API 渠道类型编号。 */
  type: z.number().int(),
  /** 套餐或账号类型，例如 Codex 的 plan_type；上游未提供时为 null。 */
  plan: z.string().min(1).nullable(),
  windows: z.array(channelQuotaWindowSchema),
  /** 最近一次读取的错误；读取没有错误时为 null。 */
  error: z.string().min(1).nullable(),
  /** 读取时间；使用渠道缓存余额时是上次余额更新时间，尚无读取时间时为 null。 */
  readAt: z.iso.datetime().nullable(),
})
export type ChannelQuotaCardView = z.infer<typeof channelQuotaCardSchema>

/** /api/channel 中的渠道订阅窗口与 Codex 用量窗口。 */
export const channelQuotasViewSchema = z.object({
  cards: z.array(channelQuotaCardSchema),
})
export type ChannelQuotasView = z.infer<typeof channelQuotasViewSchema>

/** 一段快照数据的互斥状态：成功携带数据，失败携带错误信息。 */
const sectionSchema = <T extends z.ZodType>(valueSchema: T) =>
  z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), value: valueSchema }),
    z.object({ ok: z.literal(false), error: z.string().min(1) }),
  ])

export const balanceStateSchema = sectionSchema(balanceViewSchema)
export type BalanceState = z.infer<typeof balanceStateSchema>

export const usageStateSchema = sectionSchema(usageViewSchema)
export type UsageState = z.infer<typeof usageStateSchema>
export const channelQuotasStateSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value: channelQuotasViewSchema }),
  z.object({
    ok: z.literal(false),
    /** permission 表示缺少 channel:read 或当前用户不是管理员，界面不显示这一块。 */
    reason: z.enum(['permission', 'error']),
    error: z.string().min(1),
  }),
])
export type ChannelQuotasState = z.infer<typeof channelQuotasStateSchema>

/** Host 每次返回给浏览器的完整快照。 */
export const newApiSnapshotSchema = z.object({
  fetchedAt: z.string().min(1),
  currency: currencyViewSchema,
  balance: balanceStateSchema,
  usage: usageStateSchema,
})
export type NewApiSnapshot = z.infer<typeof newApiSnapshotSchema>

/** 访问令牌在 DSH 凭证服务里的状态，不含令牌明文。 */
export const patStatusSchema = z.object({
  configured: z.boolean(),
  /** DSH 凭证服务给出的脱敏预览；没有可预览值时为 null。 */
  masked: z.string().nullable(),
  writable: z.boolean(),
})
export type PatStatusView = z.infer<typeof patStatusSchema>

/** 单项权限检查结果。 */
export const permissionCheckSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), error: z.string().min(1) }),
])
export type PermissionCheck = z.infer<typeof permissionCheckSchema>

/** 单项访问令牌权限的检查结果。 */
export const patPermissionResultSchema = z.object({
  /** 权限名，例如 profile:read。 */
  scope: z.string().min(1),
  /** 缺少该权限时是否拒绝保存；可选权限只提示，不阻止保存。 */
  required: z.boolean(),
  result: permissionCheckSchema,
})
export type PatPermissionResult = z.infer<typeof patPermissionResultSchema>

/** 访问令牌各权限的检查结果。新增权限时只需在 Host 的权限表里登记。 */
export const patCheckResultSchema = z.array(patPermissionResultSchema)
export type PatCheckResult = z.infer<typeof patCheckResultSchema>

/** 保存访问令牌与站点地址成功的响应。 */
export const patSaveResponseSchema = z.object({
  pat: patStatusSchema,
  /** Host 归一后的站点根地址。 */
  baseUrl: z.string().min(1),
  /** 保存时使用同一令牌完成的权限检查结果。 */
  permissions: patCheckResultSchema,
})
export type PatSaveResponse = z.infer<typeof patSaveResponseSchema>

/** 错误响应。 */
export const errorResponseSchema = z.object({ error: z.string().min(1) })
export type ErrorResponse = z.infer<typeof errorResponseSchema>
