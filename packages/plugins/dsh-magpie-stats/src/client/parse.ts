/** 校验 Host 返回的快照；字段缺失时抛错，避免界面显示成 undefined。 */

import type { MagpieSnapshot, QuotaCardView, QuotaWindowView, UsageDay } from '../shared.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function recordOf(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`快照字段 ${what} 不是对象`)
  return value
}

function stringOf(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new Error(`快照字段 ${what} 不是字符串`)
  return value
}

function optionalString(value: unknown, what: string): string | null {
  if (value === null) return null
  return stringOf(value, what)
}

function numberOrNull(value: unknown, what: string): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new Error(`快照字段 ${what} 不是数字`)
  return value
}

function numberOf(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new Error(`快照字段 ${what} 不是数字`)
  return value
}

function booleanOf(value: unknown, what: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`快照字段 ${what} 不是布尔值`)
  return value
}

function parseWindow(value: unknown, index: number): QuotaWindowView {
  const row = recordOf(value, `quotas.windows[${index}]`)
  return {
    name: stringOf(row.name, `window[${index}].name`),
    remaining: numberOrNull(row.remaining, `window[${index}].remaining`),
    resetsAt: optionalString(row.resetsAt, `window[${index}].resetsAt`),
    display: optionalString(row.display, `window[${index}].display`),
    unlimited: booleanOf(row.unlimited, `window[${index}].unlimited`),
    text: booleanOf(row.text, `window[${index}].text`),
  }
}

function parseCard(value: unknown, index: number): QuotaCardView {
  const row = recordOf(value, `quotas.cards[${index}]`)
  const windows = row.windows
  if (!Array.isArray(windows)) throw new Error(`快照字段 cards[${index}].windows 不是数组`)
  return {
    provider: stringOf(row.provider, `card[${index}].provider`),
    name: stringOf(row.name, `card[${index}].name`),
    plan: optionalString(row.plan, `card[${index}].plan`),
    account: optionalString(row.account, `card[${index}].account`),
    kind: optionalString(row.kind, `card[${index}].kind`),
    windows: windows.map((window, windowIndex) => parseWindow(window, windowIndex)),
    balance: optionalString(row.balance, `card[${index}].balance`),
    error: optionalString(row.error, `card[${index}].error`),
    readAt: optionalString(row.readAt, `card[${index}].readAt`),
  }
}

function parseDay(value: unknown, what: string): UsageDay {
  const row = recordOf(value, what)
  return {
    time: stringOf(row.time, `${what}.time`),
    calls: numberOf(row.calls, `${what}.calls`),
    input: numberOf(row.input, `${what}.input`),
    output: numberOf(row.output, `${what}.output`),
    cacheRead: numberOf(row.cacheRead, `${what}.cacheRead`),
    cacheWrite: numberOf(row.cacheWrite, `${what}.cacheWrite`),
    reasoning: numberOf(row.reasoning, `${what}.reasoning`),
    cost: numberOf(row.cost, `${what}.cost`),
  }
}

function parseUsage(value: unknown): NonNullable<MagpieSnapshot['usage']> {
  const record = recordOf(value, 'usage')
  if (!Array.isArray(record.days)) throw new Error('快照字段 usage.days 不是数组')
  if (!Array.isArray(record.providers)) throw new Error('快照字段 usage.providers 不是数组')
  return {
    days: record.days.map((day, index) => parseDay(day, `usage.days[${index}]`)),
    providers: record.providers.map((providerValue, index) => {
      const row = recordOf(providerValue, `usage.providers[${index}]`)
      if (!Array.isArray(row.days))
        throw new Error(`快照字段 usage.providers[${index}].days 不是数组`)
      return {
        provider: stringOf(row.provider, `usage.providers[${index}].provider`),
        name: stringOf(row.name, `usage.providers[${index}].name`),
        days: row.days.map((day, dayIndex) =>
          parseDay(day, `usage.providers[${index}].days[${dayIndex}]`),
        ),
      }
    }),
    providerError: optionalString(record.providerError, 'usage.providerError'),
  }
}

/** 解析 Host 响应；格式不符时抛错。 */
export function parseSnapshot(value: unknown): MagpieSnapshot {
  const root = recordOf(value, 'root')
  const quotasRaw = root.quotas
  let quotas: MagpieSnapshot['quotas'] = null
  if (quotasRaw !== null) {
    const quotaRecord = recordOf(quotasRaw, 'quotas')
    if (!Array.isArray(quotaRecord.cards)) throw new Error('快照字段 quotas.cards 不是数组')
    quotas = { cards: quotaRecord.cards.map(parseCard) }
  }
  const usageRaw = root.usage
  const usage = usageRaw === null ? null : parseUsage(usageRaw)
  return {
    fetchedAt: stringOf(root.fetchedAt, 'fetchedAt'),
    quotas,
    quotaError: optionalString(root.quotaError, 'quotaError'),
    usage,
    usageError: optionalString(root.usageError, 'usageError'),
  }
}
