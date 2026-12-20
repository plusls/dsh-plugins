/** 读取 Magpie 网关的额度与用量接口，裁剪成浏览器需要的形状。 */

import type { MagpieSnapshot, QuotaCardView, QuotaWindowView, UsageDay } from '../shared.ts'

/** 手动刷新时读取额度会给 magpie 留出逐个询问厂商的时间。 */
const QUOTA_FRESH_TIMEOUT_MS = 25_000
/** 自动轮询只读 magpie 缓存的额度读数。 */
const QUOTA_KEPT_TIMEOUT_MS = 8_000
const USAGE_TIMEOUT_MS = 12_000
/** 详情里最多展示的 provider 用量图表数量。 */
export const MAX_PROVIDER_CHARTS = 5

/** 读取凭证、执行请求都可以替换，测试不需要真实 magpie。 */
export interface SnapshotDeps {
  readonly resolveKey: () => Promise<string>
  readonly fetchImpl?: typeof fetch
  readonly now?: () => number
}

export interface CollectOptions {
  readonly baseUrl: string
  /** gateway key 的凭证引用名，仅用于错误提示。 */
  readonly keyRef: string
  /** 跳过 magpie 的 kept 读数，重新向厂商读取额度。 */
  readonly fresh: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function numberOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function booleanOf(value: unknown): boolean {
  return value === true
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 保留邮箱与长名字的可辨识部分，完整账号只用于本机展示以外的地方时会被丢弃。 */
export function maskAccount(raw: string): string {
  const value = raw.trim()
  const at = value.lastIndexOf('@')
  if (at > 0) {
    const local = value.slice(0, at)
    const masked = local.length <= 1 ? local + '***' : local[0] + '***'
    return masked + value.slice(at)
  }
  if (value.length <= 4) return '***'
  return value.slice(0, 2) + '***' + value.slice(-2)
}

function accountOf(row: Record<string, unknown>): string | null {
  const alias = stringOf(row.alias)
  if (alias !== null) return alias.includes('@') ? maskAccount(alias) : alias.slice(0, 60)
  const user = stringOf(row.user)
  return user === null ? null : maskAccount(user)
}

/** 从 magpie 的窗口对象里裁剪出一个展示窗口。 */
export function trimWindow(raw: unknown): QuotaWindowView | null {
  const row = recordOf(raw)
  if (row === null) return null
  const name = stringOf(row.name) ?? '额度'
  const usedRaw = numberOf(row.used)
  const remainingRaw = numberOf(row.remaining)
  let remaining: number | null
  if (remainingRaw !== null) remaining = Math.min(100, Math.max(0, remainingRaw))
  else if (usedRaw !== null) remaining = Math.min(100, Math.max(0, 100 - usedRaw))
  else remaining = null
  return {
    name,
    remaining,
    resetsAt: stringOf(row.resetsAt),
    display: stringOf(row.display),
    unlimited: booleanOf(row.unlimited),
    text: booleanOf(row.text),
  }
}

/** 提取额度响应里的卡片数组：网关返回 { data, object }，兼容直接数组。 */
function quotaRows(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw
  const root = recordOf(raw)
  if (root === null) throw new Error('magpie 额度响应不是对象')
  for (const key of ['data', 'object', 'quotas']) {
    if (Array.isArray(root[key])) return root[key] as unknown[]
  }
  throw new Error('magpie 额度响应缺少卡片数组')
}

/** 把 /v1/magpie/quotas 的响应裁剪成卡片列表。 */
export function trimQuotas(raw: unknown): QuotaCardView[] {
  const cards: QuotaCardView[] = []
  for (const value of quotaRows(raw)) {
    const row = recordOf(value)
    if (row === null) continue
    const provider = stringOf(row.provider) ?? ''
    const name = stringOf(row.name) ?? provider
    if (provider === '' && name === '') continue
    const windows = Array.isArray(row.windows)
      ? row.windows.flatMap((window) => {
          const trimmed = trimWindow(window)
          return trimmed === null ? [] : [trimmed]
        })
      : []
    const error = stringOf(row.error) ?? stringOf(row.readError)
    cards.push({
      provider,
      name,
      plan: stringOf(row.plan),
      account: accountOf(row),
      kind: stringOf(row.kind),
      windows,
      balance: stringOf(row.balance),
      error: error === null ? null : error.slice(0, 300),
      readAt: stringOf(row.readAt),
    })
  }
  return cards
}

/** 把 Magpie 用量响应（摘要或请求账本）的按日 series 裁剪成用量天列表。 */
export function trimUsage(raw: unknown): UsageDay[] {
  const root = recordOf(raw)
  if (root === null) throw new Error('magpie 用量响应不是对象')
  const series = root.series
  if (!Array.isArray(series)) throw new Error('magpie 用量响应缺少按日 series')
  const days: UsageDay[] = []
  for (const value of series) {
    const row = recordOf(value)
    if (row === null) continue
    const time = stringOf(row.time)
    if (time === null || Number.isNaN(Date.parse(time))) continue
    const num = (key: string): number => {
      if (row[key] === undefined) return 0
      const n = numberOf(row[key])
      if (n === null || n < 0) throw new Error(`magpie 用量响应字段 ${key} 不是非负数字`)
      return n
    }
    days.push({
      time,
      calls: num('calls'),
      input: num('input'),
      output: num('output'),
      cacheRead: num('cache_read'),
      cacheWrite: num('cache_write'),
      reasoning: num('reasoning'),
      cost: num('cost'),
    })
  }
  days.sort((a, b) => Date.parse(a.time) - Date.parse(b.time))
  return days
}

export interface ProviderChoice {
  readonly provider: string
  readonly name: string
  /** 30 天输入、输出与缓存读写 token 合计，用于排序。 */
  readonly tokens: number
}

/** 从用量请求汇总的 by.provider 分取出 provider，按 token 从多到少排列；调用方再过滤没有用量的项。 */
export function providerChoices(raw: unknown): ProviderChoice[] {
  const root = recordOf(raw)
  if (root === null) throw new Error('magpie 用量响应不是对象')
  const by = recordOf(root.by)
  if (by === null || !Array.isArray(by.provider)) throw new Error('magpie 用量响应缺少 by.provider')
  const names = new Map<string, string>()
  if (Array.isArray(root.providers)) {
    for (const value of root.providers) {
      const row = recordOf(value)
      if (row === null) continue
      const id = stringOf(row.id)
      const name = stringOf(row.name)
      if (id !== null && name !== null) names.set(id, name)
    }
  }
  const choices: ProviderChoice[] = []
  for (const value of by.provider) {
    const row = recordOf(value)
    if (row === null) throw new Error('magpie 用量响应里的 provider 不是对象')
    const provider = stringOf(row.id)
    if (provider === null) throw new Error('magpie 用量响应里的 provider 缺少 id')
    const name = stringOf(row.name) ?? names.get(provider) ?? provider
    const token = (key: string): number => {
      const n = numberOf(row[key])
      if (n === null || n < 0)
        throw new Error(`magpie 用量响应里 ${provider} 的 ${key} 不是非负数字`)
      return n
    }
    choices.push({
      provider,
      name,
      tokens: token('input') + token('output') + token('cache_read') + token('cache_write'),
    })
  }
  choices.sort((a, b) => b.tokens - a.tokens || a.provider.localeCompare(b.provider))
  return choices
}

async function collectUsage(
  fetchImpl: typeof fetch,
  base: string,
  key: string,
): Promise<NonNullable<MagpieSnapshot['usage']>> {
  const query = '?period=30d&limit=1'
  const raw = await readJson(
    fetchImpl,
    base + '/v1/magpie/usage/requests' + query,
    key,
    USAGE_TIMEOUT_MS,
    '用量',
  )
  const days = trimUsage(raw)
  let choices: ProviderChoice[]
  try {
    choices = providerChoices(raw)
      .filter((choice) => choice.tokens > 0)
      .slice(0, MAX_PROVIDER_CHARTS)
  } catch (error) {
    return { days, providers: [], providerError: messageOf(error) }
  }
  if (choices.length === 0) return { days, providers: [], providerError: null }
  const results = await Promise.allSettled(
    choices.map(async (choice) => {
      const ledgerQuery = `?period=30d&provider=${encodeURIComponent(choice.provider)}&limit=1`
      const ledger = await readJson(
        fetchImpl,
        base + '/v1/magpie/usage/requests' + ledgerQuery,
        key,
        USAGE_TIMEOUT_MS,
        `provider ${choice.name} 用量`,
      )
      return { provider: choice.provider, name: choice.name, days: trimUsage(ledger) }
    }),
  )
  const providers = []
  const errors: string[] = []
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') providers.push(result.value)
    else errors.push(`${choices[index]!.name}: ${messageOf(result.reason)}`)
  }
  return { days, providers, providerError: errors.length === 0 ? null : errors.join('；') }
}
function failureFromStatus(status: number, code: string | null): string {
  if (status === 401) return 'magpie 鉴权失败（401），检查 apiKeyRef 指向的 gateway key'
  if (status === 403)
    return `magpie 拒绝请求（403）${code === null ? '' : `：${code}`}，检查 gateway key 的权限`
  if (status === 404) return 'magpie 没有这个接口（404），可能需要升级 magpie'
  return `magpie 返回 HTTP ${status}${code === null ? '' : `（${code}）`}`
}

async function readJson(
  fetchImpl: typeof fetch,
  url: string,
  key: string,
  timeoutMs: number,
  label: string,
): Promise<unknown> {
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    const name =
      typeof error === 'object' && error !== null && 'name' in error
        ? (error as { name?: unknown }).name
        : undefined
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new Error(`读取 magpie ${label}超时（${timeoutMs / 1000} 秒）`, { cause: error })
    }
    throw new Error('连不上 magpie 网关', { cause: error })
  }
  if (!response.ok) {
    let code: string | null = null
    try {
      const body = recordOf(await response.json())
      const error = recordOf(body?.error)
      code = error === null ? null : stringOf(error.code)
    } catch {
      // 错误响应也可能是普通文本；只需要状态和错误码，不保留响应体。
    }
    throw new Error(failureFromStatus(response.status, code))
  }
  try {
    return await response.json()
  } catch {
    throw new Error(`magpie ${label}响应无法解析`)
  }
}

function normalizedBase(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '')
  if (base === '') throw new Error('magpie 地址为空')
  return base
}

/**
 * 一次读取额度与用量。额度读取和总用量读取独立失败；provider 图表失败只写入 providerError。
 * @param options - 网关地址、凭证引用名、浏览器时区与是否强制重新读取额度。
 * @param deps - 凭证读取与 fetch 实现，可按需注入。
 * @returns 浏览器展示用快照。
 */
export async function collectSnapshot(
  options: CollectOptions,
  deps: SnapshotDeps,
): Promise<MagpieSnapshot> {
  const now = deps.now ?? Date.now
  const fetchImpl = deps.fetchImpl ?? fetch
  const fetchedAt = new Date(now()).toISOString()
  let key: string
  try {
    key = (await deps.resolveKey()).trim()
    if (key === '') throw new Error(`凭证 ${options.keyRef} 为空`)
  } catch (error) {
    const message = messageOf(error)
    return { fetchedAt, quotas: null, quotaError: message, usage: null, usageError: message }
  }
  let base: string
  try {
    base = normalizedBase(options.baseUrl)
  } catch (error) {
    const message = messageOf(error)
    return { fetchedAt, quotas: null, quotaError: message, usage: null, usageError: message }
  }
  const quotaQuery = options.fresh ? '' : '?kept=1'
  const [quotaResult, usageResult] = await Promise.allSettled([
    readJson(
      fetchImpl,
      base + '/v1/magpie/quotas' + quotaQuery,
      key,
      options.fresh ? QUOTA_FRESH_TIMEOUT_MS : QUOTA_KEPT_TIMEOUT_MS,
      '额度',
    ),
    collectUsage(fetchImpl, base, key),
  ])
  let quotas: MagpieSnapshot['quotas'] = null
  let quotaError: string | null = null
  if (quotaResult.status === 'fulfilled') {
    try {
      quotas = { cards: trimQuotas(quotaResult.value) }
    } catch (error) {
      quotaError = messageOf(error)
    }
  } else {
    quotaError = messageOf(quotaResult.reason)
  }
  let usage: MagpieSnapshot['usage'] = null
  let usageError: string | null = null
  if (usageResult.status === 'fulfilled') usage = usageResult.value
  else usageError = messageOf(usageResult.reason)
  return {
    fetchedAt,
    quotas,
    quotaError,
    usage,
    usageError,
  }
}
