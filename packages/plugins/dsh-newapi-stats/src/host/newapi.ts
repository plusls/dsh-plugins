/** 读取 New API 站点状态、账户余额与按日用量，裁剪成浏览器需要的形状。 */

import { z } from 'zod'
import {
  DEFAULT_CURRENCY,
  parseSchema,
  type BalanceView,
  type ChannelQuotaCardView,
  type ChannelQuotasView,
  type ChannelQuotasState,
  type ChannelQuotaWindowView,
  type CurrencyView,
  type ModelUsageSeries,
  type NewApiSnapshot,
  type PatCheckResult,
  type PermissionCheck,
  type UsageDay,
  type UsageView,
} from '../shared.ts'

const STATUS_TIMEOUT_MS = 10_000
const SELF_TIMEOUT_MS = 12_000
const USAGE_TIMEOUT_MS = 20_000
const LOGS_TIMEOUT_MS = 8_000
const CHANNELS_TIMEOUT_MS = 12_000
const CODEX_USAGE_TIMEOUT_MS = 20_000
const CHANNEL_PAGE_SIZE = 100
const CODEX_QUERY_CONCURRENCY = 4
/** New API 的 ChatGPT Subscription (Codex) 渠道类型。 */
const CODEX_CHANNEL_TYPE = 57
/** 详情固定读取最近 30 天，7 天视图由 Client 从同一份数据裁剪。 */
export const USAGE_DAYS = 30
const DAY_SECONDS = 86_400
/** `/api/log/self` 只取最近一段日志用来判断模型的 token 口径，不参与聚合。 */
const SEMANTIC_LOG_SAMPLE = 100

/** 读取访问令牌、发起请求和当前时间都可以替换，测试不需要真实站点。 */
export interface SnapshotDeps {
  readonly resolvePat: () => Promise<string>
  readonly fetchImpl?: typeof fetch
  readonly now?: () => number
}

export interface CollectOptions {
  readonly baseUrl: string
  /** 浏览器 IANA 时区，用于把 New API 的小时桶合并成用户本地日期。 */
  readonly timeZone: string
}

/** /api/status 中与快照读取有关的配置。 */
export interface StatusView {
  readonly currency: CurrencyView
  readonly logMaxRangeDays: number
  readonly dataExportEnabled: boolean
}

const finiteNumber = z.number().finite()
const nonNegativeNumber = finiteNumber.nonnegative()
const nonNegativeInteger = finiteNumber.int().nonnegative()
const positiveNumber = finiteNumber.positive()

const errorBodySchema = z.object({
  message: z.string().optional(),
  code: z.string().optional(),
  error: z.union([z.string(), z.object({ message: z.string().optional() })]).optional(),
})

function errorCodeFromBody(body: unknown): string | undefined {
  const parsed = errorBodySchema.safeParse(body)
  if (!parsed.success) return undefined
  const code = parsed.data.code?.trim()
  return code === undefined || code === '' ? undefined : code
}

function messageFromErrorBody(body: unknown): string | undefined {
  const parsed = errorBodySchema.safeParse(body)
  if (!parsed.success) return undefined
  const direct = parsed.data.message?.trim()
  if (direct !== undefined && direct !== '') return direct
  const nested = parsed.data.error
  if (typeof nested === 'string') {
    const text = nested.trim()
    return text === '' ? undefined : text
  }
  const message = nested?.message?.trim()
  return message === undefined || message === '' ? undefined : message
}

function redactSecret(text: string, token: string | null): string {
  let result = token === null || token === '' ? text : text.split(token).join('***')
  result = result.replace(/Bearer\s+[^\s"']+/gu, 'Bearer ***')
  return result
}

/** 解析 New API 的统一响应包装，并处理 success=false 与缺失 data。 */
function parseEnvelope<T>(
  raw: unknown,
  dataSchema: z.ZodType<T>,
  what: string,
  sanitize: (message: string) => string = (message) => message,
): T {
  const envelope = parseSchema(
    z.object({
      success: z.boolean(),
      message: z.string().optional(),
      data: dataSchema.nullable().optional(),
    }),
    raw,
    what + '响应',
  )
  if (!envelope.success) {
    const rawMessage = envelope.message?.trim()
    const message =
      rawMessage === undefined || rawMessage === '' ? undefined : sanitize(rawMessage).slice(0, 300)
    throw new Error(message === undefined ? what + '请求失败' : what + '请求失败：' + message)
  }
  if (envelope.data === null || envelope.data === undefined) {
    throw new Error(what + '响应缺少 data')
  }
  return envelope.data
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

class NewApiHttpError extends Error {
  readonly status: number
  /** 上游错误码，例如 ACCESS_TOKEN_SCOPE_DENIED；响应没有错误码时为 null。 */
  readonly code: string | null

  constructor(message: string, status: number, code: string | null) {
    super(message)
    this.name = 'NewApiHttpError'
    this.status = status
    this.code = code
  }
}

function isAbortError(error: unknown, controller: AbortController): boolean {
  return controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')
}

async function getJson(
  fetchImpl: typeof fetch,
  url: string,
  token: string | null,
  timeoutMs: number,
  what: string,
): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers: Record<string, string> = { accept: 'application/json' }
    if (token !== null) headers.authorization = 'Bearer ' + token
    let response: Response
    try {
      response = await fetchImpl(url, { headers, signal: controller.signal })
    } catch (error) {
      const timedOut = isAbortError(error, controller)
      throw new Error(what + (timedOut ? '请求超时' : '请求失败：无法连接站点'), { cause: error })
    }
    if (!response.ok) {
      let detail: string | undefined
      let code: string | undefined
      try {
        const body: unknown = await response.json()
        const rawDetail = messageFromErrorBody(body)
        detail = rawDetail === undefined ? undefined : redactSecret(rawDetail, token).slice(0, 300)
        code = errorCodeFromBody(body)
      } catch (error) {
        if (isAbortError(error, controller)) {
          throw new Error(what + '请求超时', { cause: error })
        }
        detail = undefined
      }
      throw new NewApiHttpError(
        what + '返回 HTTP ' + String(response.status) + (detail === undefined ? '' : '：' + detail),
        response.status,
        code ?? null,
      )
    }
    try {
      return await response.json()
    } catch (error) {
      if (isAbortError(error, controller)) {
        throw new Error(what + '请求超时', { cause: error })
      }
      throw new Error(what + '响应不是 JSON', { cause: error })
    }
  } finally {
    clearTimeout(timer)
  }
}

const statusDataSchema = z.object({
  quota_per_unit: positiveNumber.default(500_000),
  quota_display_type: z
    .string()
    .default('USD')
    .transform((value) => value.toUpperCase())
    .pipe(z.enum(['USD', 'CNY', 'TOKENS', 'CUSTOM'])),
  usd_exchange_rate: finiteNumber.optional(),
  custom_currency_exchange_rate: finiteNumber.optional(),
  custom_currency_symbol: z.string().optional(),
  log_max_range_days: positiveNumber.int().default(365),
  enable_data_export: z.boolean().default(true),
})

/** 把 /api/status 裁剪成货币展示与用量读取配置。 */
export function trimStatus(raw: unknown): StatusView {
  const data = parseEnvelope(raw, statusDataSchema, '站点状态')
  const displayType = data.quota_display_type
  let currency: CurrencyView
  if (displayType === 'CNY') {
    const rate = data.usd_exchange_rate
    currency = {
      kind: 'currency',
      symbol: '¥',
      exchangeRate: rate !== undefined && rate > 0 ? rate : 1,
      quotaPerUnit: data.quota_per_unit,
    }
  } else if (displayType === 'TOKENS') {
    currency = {
      kind: 'tokens',
      symbol: null,
      exchangeRate: 1,
      quotaPerUnit: data.quota_per_unit,
    }
  } else if (displayType === 'CUSTOM') {
    const symbol = (data.custom_currency_symbol ?? '').trim()
    const rate = data.custom_currency_exchange_rate
    currency = {
      kind: 'custom',
      symbol: symbol === '' ? '¤' : symbol,
      exchangeRate: rate !== undefined && rate > 0 ? rate : 1,
      quotaPerUnit: data.quota_per_unit,
    }
  } else {
    currency = {
      kind: 'currency',
      symbol: '$',
      exchangeRate: 1,
      quotaPerUnit: data.quota_per_unit,
    }
  }
  return {
    currency,
    logMaxRangeDays: data.log_max_range_days,
    dataExportEnabled: data.enable_data_export,
  }
}

const optionalTextSchema = z
  .string()
  .nullable()
  .optional()
  .transform((value) => {
    const text = value?.trim() ?? ''
    return text === '' ? null : text
  })

const selfDataSchema = z.object({
  username: z.string().trim().min(1),
  display_name: optionalTextSchema,
  group: optionalTextSchema,
  quota: finiteNumber,
  used_quota: nonNegativeNumber,
  request_count: nonNegativeInteger,
})

/** 把 /api/user/self 的响应裁剪成账户余额。 */
export function trimSelf(
  raw: unknown,
  quotaPerUnit: number,
  sanitize?: (message: string) => string,
): BalanceView {
  const data = parseEnvelope(raw, selfDataSchema, '账户信息', sanitize)
  return {
    username: data.username,
    displayName: data.display_name,
    group: data.group,
    remainingUsd: data.quota / quotaPerUnit,
    usedUsd: data.used_quota / quotaPerUnit,
    requestCount: data.request_count,
  }
}

const quotaRowSchema = z
  .object({
    created_at: positiveNumber.int(),
    model_name: z.string().trim(),
    count: nonNegativeInteger,
    quota: nonNegativeInteger,
    token_used: nonNegativeInteger,
    cache_read_tokens: nonNegativeInteger,
    cache_creation_tokens: nonNegativeInteger,
  })
  .transform((row) => ({
    createdAt: row.created_at,
    model: row.model_name,
    calls: row.count,
    quota: row.quota,
    tokens: row.token_used,
    cacheRead: row.cache_read_tokens,
    cacheWrite: row.cache_creation_tokens,
  }))

/** /api/data/self 返回的一行小时用量。 */
export type QuotaDataRow = z.infer<typeof quotaRowSchema>

/** 把 /api/data/self 的 quota_data 行解析成小时桶。 */
export function parseQuotaData(
  raw: unknown,
  sanitize?: (message: string) => string,
): QuotaDataRow[] {
  return parseEnvelope(raw, z.array(quotaRowSchema), '用量', sanitize)
}

interface RunningUsage {
  calls: number
  tokens: number
  cacheRead: number
  cacheWrite: number
  cost: number
}

function emptyUsage(): RunningUsage {
  return { calls: 0, tokens: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }
}

/** New API 的 token_used 是否已包含缓存读写由记录它的上游格式决定。 */
export type CacheSemantics = 'included' | 'excluded'

function totalTokensOf(row: QuotaDataRow, semantics: CacheSemantics): number {
  if (semantics === 'excluded') return row.tokens + row.cacheRead + row.cacheWrite
  return Math.max(row.tokens, row.cacheRead + row.cacheWrite)
}

function addUsage(
  target: RunningUsage,
  row: QuotaDataRow,
  quotaPerUnit: number,
  semantics: CacheSemantics,
): void {
  target.calls += row.calls
  target.tokens += totalTokensOf(row, semantics)
  target.cacheRead += row.cacheRead
  target.cacheWrite += row.cacheWrite
  target.cost += row.quota / quotaPerUnit
}

interface DayParts {
  readonly year: number
  readonly month: number
  readonly day: number
}

function dayParts(date: Date, formatter: Intl.DateTimeFormat): DayParts {
  let year = 0
  let month = 0
  let day = 0
  for (const part of formatter.formatToParts(date)) {
    if (part.type === 'year') year = Number(part.value)
    else if (part.type === 'month') month = Number(part.value)
    else if (part.type === 'day') day = Number(part.value)
  }
  return { year, month, day }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function createDayFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
}

function formatDayKey(formatter: Intl.DateTimeFormat, date: Date): string {
  const parts = dayParts(date, formatter)
  return parts.year + '-' + pad2(parts.month) + '-' + pad2(parts.day)
}

function lastDayKeys(formatter: Intl.DateTimeFormat, nowMs: number, count: number): string[] {
  const today = dayParts(new Date(nowMs), formatter)
  const todayUtc = Date.UTC(today.year, today.month - 1, today.day)
  const keys: string[] = []
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    const date = new Date(todayUtc - offset * DAY_SECONDS * 1000)
    keys.push(
      date.getUTCFullYear() + '-' + pad2(date.getUTCMonth() + 1) + '-' + pad2(date.getUTCDate()),
    )
  }
  return keys
}

export interface AggregateOptions {
  readonly timeZone: string
  readonly nowMs: number
  readonly quotaPerUnit: number
  /** 生成连续多少天的日期桶，默认 30 天。 */
  readonly days?: number
  /** 各模型 token_used 的缓存口径；缺失时按行数据推断或按已包含处理。 */
  readonly semantics?: ReadonlyMap<string, CacheSemantics>
}

function dayView(time: string, usage: RunningUsage): UsageDay {
  return {
    time,
    calls: usage.calls,
    tokens: usage.tokens,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    cost: usage.cost,
  }
}

function fallbackSemantics(rows: readonly QuotaDataRow[]): CacheSemantics {
  // OpenAI 口径的 prompt_tokens 包含 cache_read_tokens，token_used 不会小于它；
  // 反过来把 token_used 当作不含缓存时才能解释的数据按 anthropic 口径处理。
  return rows.some((row) => row.tokens < row.cacheRead) ? 'excluded' : 'included'
}

/** 把小时用量聚合到指定时区的连续日期桶，并按包含缓存的 token 合计排序模型。 */
export function aggregateUsage(
  rows: readonly QuotaDataRow[],
  options: AggregateOptions,
): UsageView {
  const count = options.days ?? USAGE_DAYS
  const formatter = createDayFormatter(options.timeZone)
  const keys = lastDayKeys(formatter, options.nowMs, count)
  const totalByDay = new Map<string, RunningUsage>(keys.map((key) => [key, emptyUsage()]))
  const byModel = new Map<string, Map<string, RunningUsage>>()
  const rowsByModel = new Map<string, QuotaDataRow[]>()
  for (const row of rows) {
    const modelRows = rowsByModel.get(row.model)
    if (modelRows === undefined) rowsByModel.set(row.model, [row])
    else modelRows.push(row)
  }
  const semanticsByModel = new Map<string, CacheSemantics>()
  for (const [model, modelRows] of rowsByModel) {
    semanticsByModel.set(model, options.semantics?.get(model) ?? fallbackSemantics(modelRows))
  }
  for (const row of rows) {
    const key = formatDayKey(formatter, new Date(row.createdAt * 1000))
    const total = totalByDay.get(key)
    if (total === undefined) continue
    const semantics = semanticsByModel.get(row.model) ?? 'included'
    addUsage(total, row, options.quotaPerUnit, semantics)
    let modelDays = byModel.get(row.model)
    if (modelDays === undefined) {
      modelDays = new Map<string, RunningUsage>(keys.map((dayKey) => [dayKey, emptyUsage()]))
      byModel.set(row.model, modelDays)
    }
    const modelDay = modelDays.get(key)
    if (modelDay !== undefined) addUsage(modelDay, row, options.quotaPerUnit, semantics)
  }
  const days = keys.map((key) => dayView(key, totalByDay.get(key) ?? emptyUsage()))
  const ranked = [...byModel.entries()]
    .map(([model, modelDays]) => {
      let tokens = 0
      for (const key of keys) tokens += modelDays.get(key)?.tokens ?? 0
      return { model, modelDays, tokens }
    })
    .filter((entry) => entry.tokens > 0)
    .toSorted((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model))
  const models: ModelUsageSeries[] = ranked.map((entry) => ({
    model: entry.model,
    days: keys.map((key) => dayView(key, entry.modelDays.get(key) ?? emptyUsage())),
  }))
  return { days, models }
}

const logOtherSchema = z
  .object({
    claude: z.boolean().optional(),
    usage_semantic: z.string().optional(),
  })
  .passthrough()

const logOtherTextSchema = z.string().transform((raw, context) => {
  if (raw.trim() === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    context.addIssue({ code: 'custom', message: 'other 不是合法 JSON' })
    return null
  }
  const result = logOtherSchema.safeParse(parsed)
  if (!result.success) {
    context.addIssue({ code: 'custom', message: 'other 不是对象' })
    return null
  }
  return result.data
})

const logItemSchema = z.object({
  model_name: z.string().trim().optional(),
  other: logOtherTextSchema.optional(),
})

const logsDataSchema = z.object({ items: z.array(logItemSchema) })

/** 从 /api/log/self 的日志样本里取模型最新的 token 口径。 */
export function parseLogSemantics(
  raw: unknown,
  sanitize?: (message: string) => string,
): Map<string, CacheSemantics> {
  const data = parseEnvelope(raw, logsDataSchema, '用量日志', sanitize)
  const semantics = new Map<string, CacheSemantics>()
  for (const item of data.items) {
    const model = item.model_name
    if (model === undefined || model === '' || semantics.has(model)) continue
    const excluded = item.other?.claude === true || item.other?.usage_semantic === 'anthropic'
    semantics.set(model, excluded ? 'excluded' : 'included')
  }
  return semantics
}

async function readLogSemantics(
  fetchImpl: typeof fetch,
  baseUrl: string,
  pat: string,
  from: number,
  to: number,
): Promise<Map<string, CacheSemantics>> {
  const url =
    baseUrl +
    '/api/log/self?p=1&page_size=' +
    String(SEMANTIC_LOG_SAMPLE) +
    '&type=2&start_timestamp=' +
    String(from) +
    '&end_timestamp=' +
    String(to)
  const body = await getJson(fetchImpl, url, pat, LOGS_TIMEOUT_MS, '用量日志')
  return parseLogSemantics(body, (message) => redactSecret(message, pat))
}

async function readBalance(
  fetchImpl: typeof fetch,
  baseUrl: string,
  pat: string,
  quotaPerUnit: number,
): Promise<BalanceView> {
  const body = await getJson(
    fetchImpl,
    baseUrl + '/api/user/self',
    pat,
    SELF_TIMEOUT_MS,
    '账户信息',
  )
  return trimSelf(body, quotaPerUnit, (message) => redactSecret(message, pat))
}

async function readUsage(
  fetchImpl: typeof fetch,
  baseUrl: string,
  pat: string,
  quotaPerUnit: number,
  timeZone: string,
  nowMs: number,
  logMaxRangeDays: number,
  dataExportEnabled: boolean,
): Promise<UsageView> {
  if (!dataExportEnabled) {
    throw new Error('New API 已关闭数据导出（enable_data_export=false），无法继续记录用量')
  }
  const fetchDays = Math.max(1, Math.min(USAGE_DAYS + 2, logMaxRangeDays))
  const to = Math.floor(nowMs / 1000)
  const from = to - fetchDays * DAY_SECONDS
  const url =
    baseUrl + '/api/data/self?start_timestamp=' + String(from) + '&end_timestamp=' + String(to)
  const [body, semantics] = await Promise.all([
    getJson(fetchImpl, url, pat, USAGE_TIMEOUT_MS, '用量'),
    // 日志只用于判断 token_used 是否包含缓存；读取失败时退回数据启发式，不影响用量展示。
    readLogSemantics(fetchImpl, baseUrl, pat, from, to).catch(
      () => new Map<string, CacheSemantics>(),
    ),
  ])
  const rows = parseQuotaData(body, (message) => redactSecret(message, pat))
  return aggregateUsage(rows, {
    timeZone,
    nowMs,
    quotaPerUnit,
    days: USAGE_DAYS,
    semantics,
  })
}

const localizedTextSchema = z.union([z.string(), z.record(z.string(), z.string())])

const channelBalanceWindowSchema = z.object({
  name: localizedTextSchema,
  used: nonNegativeNumber,
  limit: nonNegativeNumber,
  /** 单位文本；缺省或 null 表示上游未提供。 */
  unit: z.string().nullable().optional(),
  /** 重置 Unix 秒；缺省或 null 表示没有重置时间。 */
  resetAt: finiteNumber.nullable().optional(),
})

const channelBalanceResultSchema = z.object({
  /** 订阅窗口；缺省或 null 表示没有窗口。 */
  windows: z.array(channelBalanceWindowSchema).nullable().optional(),
  /** 最近一次余额查询错误；缺省或 null 表示没有错误。 */
  error: z.string().nullable().optional(),
})

const channelItemSchema = z.object({
  id: finiteNumber.int().nonnegative(),
  type: finiteNumber.int(),
  name: z.string(),
  /** 上次余额更新时间 Unix 秒；缺省或 null 表示尚未查询过。 */
  balance_updated_time: finiteNumber.nullable().optional(),
  /** 最近一次余额查询详情；缺省或 null 表示没有。 */
  balance_detail: channelBalanceResultSchema.nullable().optional(),
})
type ChannelItem = z.infer<typeof channelItemSchema>

const channelListSchema = z.object({
  items: z.array(channelItemSchema),
  total: finiteNumber.int().nonnegative(),
})

const codexWindowSchema = z.object({
  /** 已用百分比；缺省或 null 表示上游未提供。 */
  used_percent: finiteNumber.nullable().optional(),
  /** 重置 Unix 秒；缺省或 null 时改用 reset_after_seconds 或没有重置时间。 */
  reset_at: finiteNumber.nullable().optional(),
  /** 距重置秒数；缺省或 null 表示上游未提供。 */
  reset_after_seconds: finiteNumber.nullable().optional(),
  /** 窗口时长秒数；缺省或 null 时使用 primary/secondary 作为名称。 */
  limit_window_seconds: finiteNumber.nullable().optional(),
})
type CodexWindow = z.infer<typeof codexWindowSchema>

const codexRateLimitSchema = z.object({
  /** 套餐类型；缺省或 null 表示上游未提供。 */
  plan_type: z.string().nullable().optional(),
  /** 主窗口；缺省或 null 表示没有该窗口。 */
  primary_window: codexWindowSchema.nullable().optional(),
  /** 次窗口；缺省或 null 表示没有该窗口。 */
  secondary_window: codexWindowSchema.nullable().optional(),
})
type CodexRateLimit = z.infer<typeof codexRateLimitSchema>

const codexAdditionalRateLimitSchema = z.object({
  /** 额外限额名称；缺省或 null 时使用 metered_feature。 */
  limit_name: z.string().nullable().optional(),
  /** 计费功能名；缺省或 null 时使用默认名称。 */
  metered_feature: z.string().nullable().optional(),
  /** 额外限额的套餐类型；缺省或 null 表示上游未提供。 */
  plan_type: z.string().nullable().optional(),
  /** 额外限额的窗口定义；缺省或 null 时读取同级的 primary/secondary_window。 */
  rate_limit: codexRateLimitSchema.nullable().optional(),
  /** 额外限额主窗口；缺省或 null 表示没有该窗口。 */
  primary_window: codexWindowSchema.nullable().optional(),
  /** 额外限额次窗口；缺省或 null 表示没有该窗口。 */
  secondary_window: codexWindowSchema.nullable().optional(),
})

const codexUsageDataSchema = z.object({
  /** 账号套餐类型；缺省或 null 表示上游未提供。 */
  plan_type: z.string().nullable().optional(),
  /** 主限额；缺省或 null 表示没有限额数据。 */
  rate_limit: codexRateLimitSchema.nullable().optional(),
  /** 额外限额列表；缺省或 null 表示没有。 */
  additional_rate_limits: z.array(codexAdditionalRateLimitSchema).nullable().optional(),
})

function nonEmptyText(value: string | null | undefined): string | undefined {
  if (value === undefined || value === null) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function channelNameOf(channel: ChannelItem): string {
  return nonEmptyText(channel.name) ?? '渠道 #' + String(channel.id)
}

function localizedTextOf(
  value: string | Record<string, string>,
  language: string | undefined,
): string {
  if (typeof value === 'string') return nonEmptyText(value) ?? '窗口'
  const keys: string[] = []
  const preferred = nonEmptyText(language)
  if (preferred !== undefined) {
    keys.push(preferred)
    const base = preferred.split('-')[0]
    if (base !== undefined && base !== preferred) keys.push(base)
  }
  keys.push('en', 'zh')
  for (const key of keys) {
    const text = nonEmptyText(value[key])
    if (text !== undefined) return text
  }
  const first = Object.values(value)
    .map((item) => item.trim())
    .find((item) => item !== '')
  return first ?? '窗口'
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value))
}

function isoAt(ms: number): string | null {
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function codexWindowName(window: CodexWindow, fallback: string): string {
  const seconds = window.limit_window_seconds
  if (seconds === undefined || seconds === null || seconds <= 0) return fallback
  if (seconds % 86_400 === 0) return String(seconds / 86_400) + 'd'
  if (seconds % 3_600 === 0) return String(seconds / 3_600) + 'h'
  if (seconds % 60 === 0) return String(seconds / 60) + 'm'
  return String(seconds) + 's'
}

function codexResetAt(window: CodexWindow, nowMs: number): string | null {
  const resetAt = window.reset_at
  if (resetAt !== undefined && resetAt !== null && resetAt > 0) {
    return isoAt(resetAt * 1000)
  }
  const after = window.reset_after_seconds
  if (after !== undefined && after !== null && after > 0) {
    return isoAt(nowMs + after * 1000)
  }
  return null
}

function codexRateLimitWindows(
  rateLimit: CodexRateLimit | null | undefined,
  prefix: string | null,
  nowMs: number,
): ChannelQuotaWindowView[] {
  if (rateLimit === null || rateLimit === undefined) return []
  const entries: Array<readonly [string, CodexWindow | null | undefined]> = [
    ['primary', rateLimit.primary_window],
    ['secondary', rateLimit.secondary_window],
  ]
  const windows: ChannelQuotaWindowView[] = []
  for (const [fallback, window] of entries) {
    if (window === null || window === undefined) continue
    const duration = codexWindowName(window, fallback)
    const name = prefix === null ? duration : prefix + ' ' + duration
    const used = window.used_percent
    windows.push({
      name,
      usedPercent: used === undefined || used === null ? null : clampPercent(used),
      used: null,
      limit: null,
      unit: null,
      resetsAt: codexResetAt(window, nowMs),
    })
  }
  return windows
}

function cachedQuotaCard(
  channel: ChannelItem,
  pat: string,
  language: string | undefined,
): ChannelQuotaCardView | null {
  const detail = channel.balance_detail
  if (detail === null || detail === undefined) return null
  const rawWindows = detail.windows ?? []
  if (rawWindows.length === 0) return null
  const windows: ChannelQuotaWindowView[] = rawWindows.map((window) => {
    const unit = nonEmptyText(window.unit)
    const resetAt = window.resetAt
    return {
      name: localizedTextOf(window.name, language),
      usedPercent: window.limit > 0 ? clampPercent((window.used / window.limit) * 100) : null,
      used: window.used,
      limit: window.limit,
      unit: unit ?? null,
      resetsAt:
        resetAt !== undefined && resetAt !== null && resetAt > 0 ? isoAt(resetAt * 1000) : null,
    }
  })
  const updated = channel.balance_updated_time
  const readAt =
    updated !== undefined && updated !== null && updated > 0 ? isoAt(updated * 1000) : null
  const rawError = nonEmptyText(detail.error)
  return {
    id: channel.id,
    name: channelNameOf(channel),
    type: channel.type,
    plan: null,
    windows,
    error: rawError === undefined ? null : redactSecret(rawError, pat),
    readAt,
  }
}

async function readChannels(
  fetchImpl: typeof fetch,
  baseUrl: string,
  pat: string,
): Promise<ChannelItem[]> {
  const channels = new Map<number, ChannelItem>()
  let total = 0
  for (let page = 1; ; page += 1) {
    const url =
      baseUrl + '/api/channel/?p=' + String(page) + '&page_size=' + String(CHANNEL_PAGE_SIZE)
    const raw = await getJson(fetchImpl, url, pat, CHANNELS_TIMEOUT_MS, '渠道列表')
    const data = parseEnvelope(raw, channelListSchema, '渠道列表', (message) =>
      redactSecret(message, pat),
    )
    total = data.total
    let added = 0
    for (const item of data.items) {
      if (channels.has(item.id)) continue
      channels.set(item.id, item)
      added += 1
    }
    if (channels.size >= total) break
    if (data.items.length === 0 || added === 0) {
      throw new Error(
        '渠道列表读取不完整：期望 ' +
          String(total) +
          ' 个渠道，实际读到 ' +
          String(channels.size) +
          ' 个',
      )
    }
  }
  return [...channels.values()]
}

async function readCodexQuotaCard(
  fetchImpl: typeof fetch,
  baseUrl: string,
  pat: string,
  channel: ChannelItem,
  nowMs: number,
  fetchedAt: string,
): Promise<ChannelQuotaCardView> {
  const base = { id: channel.id, name: channelNameOf(channel), type: channel.type }
  try {
    const url = baseUrl + '/api/channel/' + String(channel.id) + '/codex/usage'
    const raw = await getJson(fetchImpl, url, pat, CODEX_USAGE_TIMEOUT_MS, 'Codex 订阅用量')
    const data = parseEnvelope(raw, codexUsageDataSchema, 'Codex 订阅用量', (message) =>
      redactSecret(message, pat),
    )
    const rateLimit = data.rate_limit ?? null
    const plan = nonEmptyText(data.plan_type) ?? nonEmptyText(rateLimit?.plan_type) ?? null
    const windows = codexRateLimitWindows(rateLimit, null, nowMs)
    for (const extra of data.additional_rate_limits ?? []) {
      const label =
        nonEmptyText(extra.limit_name) ?? nonEmptyText(extra.metered_feature) ?? '附加窗口'
      const extraRate: CodexRateLimit = extra.rate_limit ?? {
        plan_type: extra.plan_type,
        primary_window: extra.primary_window,
        secondary_window: extra.secondary_window,
      }
      windows.push(...codexRateLimitWindows(extraRate, label, nowMs))
    }
    return { ...base, plan, windows, error: null, readAt: fetchedAt }
  } catch (error) {
    return { ...base, plan: null, windows: [], error: messageOf(error), readAt: fetchedAt }
  }
}

async function readChannelQuotas(
  fetchImpl: typeof fetch,
  baseUrl: string,
  pat: string,
  language: string | undefined,
  nowMs: number,
  fetchedAt: string,
): Promise<ChannelQuotasState> {
  let channels: ChannelItem[]
  try {
    channels = await readChannels(fetchImpl, baseUrl, pat)
  } catch (error) {
    if (error instanceof NewApiHttpError && error.status === 403) {
      return {
        ok: false,
        reason: 'permission',
        error:
          error.code === 'ACCESS_TOKEN_SCOPE_DENIED'
            ? '访问令牌缺少“渠道 → 查看（channel:read）”权限'
            : messageOf(error),
      }
    }
    throw error
  }
  const cards: Array<ChannelQuotaCardView | null> = []
  for (let index = 0; index < channels.length; index += CODEX_QUERY_CONCURRENCY) {
    const batch = channels.slice(index, index + CODEX_QUERY_CONCURRENCY)
    const batchCards = await Promise.all(
      batch.map(async (channel) => {
        if (channel.type === CODEX_CHANNEL_TYPE) {
          return readCodexQuotaCard(fetchImpl, baseUrl, pat, channel, nowMs, fetchedAt)
        }
        return cachedQuotaCard(channel, pat, language)
      }),
    )
    cards.push(...batchCards)
  }
  const view: ChannelQuotasView = {
    cards: cards.filter((card): card is ChannelQuotaCardView => card !== null),
  }
  return { ok: true, value: view }
}

export interface ChannelQuotasOptions {
  readonly baseUrl: string
  /** 浏览器语言，用于选择渠道窗口的多语言名称。 */
  readonly language?: string | undefined
}

/** 读取管理员视角的全部渠道订阅余量；供弹层打开或手动刷新时按需调用。 */
export async function collectChannelQuotas(
  options: ChannelQuotasOptions,
  deps: SnapshotDeps,
): Promise<ChannelQuotasState> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const nowMs = (deps.now ?? Date.now)()
  const fetchedAt = new Date(nowMs).toISOString()
  let pat: string
  try {
    pat = await deps.resolvePat()
  } catch (error) {
    return { ok: false, reason: 'error', error: messageOf(error) }
  }
  try {
    return await readChannelQuotas(
      fetchImpl,
      options.baseUrl,
      pat,
      options.language,
      nowMs,
      fetchedAt,
    )
  } catch (error) {
    return { ok: false, reason: 'error', error: messageOf(error) }
  }
}

function failureSnapshot(fetchedAt: string, message: string): NewApiSnapshot {
  return {
    fetchedAt,
    currency: DEFAULT_CURRENCY,
    balance: { ok: false, error: message },
    usage: { ok: false, error: message },
  }
}

/** 读取一份完整快照；余额与用量分别记录错误，互不影响。 */
export async function collectSnapshot(
  options: CollectOptions,
  deps: SnapshotDeps,
): Promise<NewApiSnapshot> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const nowMs = (deps.now ?? Date.now)()
  const fetchedAt = new Date(nowMs).toISOString()
  let pat: string
  try {
    pat = await deps.resolvePat()
  } catch (error) {
    const message = messageOf(error)
    return failureSnapshot(fetchedAt, message)
  }
  let status: StatusView
  try {
    const rawStatus = await getJson(
      fetchImpl,
      options.baseUrl + '/api/status',
      null,
      STATUS_TIMEOUT_MS,
      '站点状态',
    )
    status = trimStatus(rawStatus)
  } catch (error) {
    const message = messageOf(error)
    return failureSnapshot(fetchedAt, message)
  }
  const [balanceResult, usageResult] = await Promise.allSettled([
    readBalance(fetchImpl, options.baseUrl, pat, status.currency.quotaPerUnit),
    readUsage(
      fetchImpl,
      options.baseUrl,
      pat,
      status.currency.quotaPerUnit,
      options.timeZone,
      nowMs,
      status.logMaxRangeDays,
      status.dataExportEnabled,
    ),
  ])
  return {
    fetchedAt,
    currency: status.currency,
    balance:
      balanceResult.status === 'fulfilled'
        ? { ok: true, value: balanceResult.value }
        : { ok: false, error: messageOf(balanceResult.reason) },
    usage:
      usageResult.status === 'fulfilled'
        ? { ok: true, value: usageResult.value }
        : { ok: false, error: messageOf(usageResult.reason) },
  }
}

const PROBE_USAGE_WINDOW_SECONDS = 3_600

interface PatPermissionProbe {
  readonly scope: string
  /** 权限的中文名称，用于缺少权限时的提示。 */
  readonly permission: string
  /** 请求说明，用于超时与 HTTP 错误信息。 */
  readonly what: string
  /** 缺少该权限时是否拒绝保存；可选权限只提示，不阻止保存。 */
  readonly required: boolean
  readonly url: (baseUrl: string, nowSeconds: number) => string
  readonly validate: (body: unknown, sanitize: (message: string) => string) => void
}

// 新增权限时在表里登记一项即可；Host 检查、保存策略与配置页展示都按这张表处理。
const PAT_PERMISSION_PROBES: readonly PatPermissionProbe[] = [
  {
    scope: 'profile:read',
    permission: '个人资料 → 查看（profile:read）',
    what: '个人资料权限校验',
    required: true,
    url: (baseUrl) => baseUrl + '/api/user/self',
    validate: (body, sanitize) => {
      trimSelf(body, DEFAULT_CURRENCY.quotaPerUnit, sanitize)
    },
  },
  {
    scope: 'usage:read',
    permission: '用量 → 查看（usage:read）',
    what: '用量权限校验',
    required: true,
    url: (baseUrl, nowSeconds) =>
      baseUrl +
      '/api/data/self?start_timestamp=' +
      String(nowSeconds - PROBE_USAGE_WINDOW_SECONDS) +
      '&end_timestamp=' +
      String(nowSeconds),
    validate: (body, sanitize) => {
      parseQuotaData(body, sanitize)
    },
  },
  {
    scope: 'channel:read',
    permission: '渠道 → 查看（channel:read）',
    what: '渠道权限校验',
    required: false,
    url: (baseUrl) => baseUrl + '/api/channel/?p=1&page_size=1',
    validate: (body, sanitize) => {
      parseEnvelope(body, channelListSchema, '渠道列表', sanitize)
    },
  },
]

function permissionFailureOf(error: unknown, permission: string): PermissionCheck {
  if (error instanceof NewApiHttpError) {
    if (error.status === 401) {
      return { ok: false, error: '访问令牌未通过认证：' + messageOf(error) }
    }
    if (error.status === 403) {
      if (error.code === 'ACCESS_TOKEN_SCOPE_DENIED') {
        return { ok: false, error: '访问令牌缺少“' + permission + '”权限' }
      }
      return { ok: false, error: messageOf(error) }
    }
  }
  return { ok: false, error: messageOf(error) }
}

async function probePermission(
  fetchImpl: typeof fetch,
  probe: PatPermissionProbe,
  url: string,
  token: string,
): Promise<PermissionCheck> {
  try {
    const body = await getJson(fetchImpl, url, token, SELF_TIMEOUT_MS, probe.what)
    probe.validate(body, (message) => redactSecret(message, token))
    return { ok: true }
  } catch (error) {
    return permissionFailureOf(error, probe.permission)
  }
}

/** 按权限表检查访问令牌，供配置页和保存流程使用。 */
export async function checkPatPermissions(
  baseUrl: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<PatCheckResult> {
  const nowSeconds = Math.floor(now() / 1000)
  return Promise.all(
    PAT_PERMISSION_PROBES.map(async (probe) => ({
      scope: probe.scope,
      required: probe.required,
      result: await probePermission(fetchImpl, probe, probe.url(baseUrl, nowSeconds), token),
    })),
  )
}
