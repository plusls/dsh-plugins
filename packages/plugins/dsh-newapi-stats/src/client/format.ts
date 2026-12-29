/** 界面格式化与用量展示的纯函数。 */

import type { ChannelQuotaWindowView, CurrencyView, UsageDay } from '../shared.ts'
import type { UiTranslate } from './ui-locales.ts'

/** 一位有效小数，去掉末尾的 .0。 */
function scale(n: number): string {
  const rounded = Math.round(n * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

/** 紧凑 token 数：K、M、B；进位后再判断单位，避免出现 1000K。 */
export function compactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value < 1_000) return String(Math.round(value))
  if (value < 999_950) return scale(value / 1_000) + 'K'
  if (value < 999_950_000) return scale(value / 1_000_000) + 'M'
  return scale(value / 1_000_000_000) + 'B'
}

/** 展示通用数量：保留小数和负号，大数才使用紧凑单位。 */
export function amountText(value: number): string {
  if (!Number.isFinite(value)) return '—'
  const sign = value < 0 ? '-' : ''
  const abs = Math.abs(value)
  if (abs >= 10_000) return sign + compactTokens(abs)
  const text = abs.toFixed(4).replace(/0+$/u, '').replace(/\.$/u, '')
  return sign + (text === '' ? '0' : text)
}

function trimFraction(text: string): string {
  const trimmed = text.replace(/0+$/u, '').replace(/\.$/u, '')
  const fraction = trimmed.split('.')[1]
  return fraction !== undefined && fraction.length === 1 ? trimmed + '0' : trimmed
}

/** 把美元金额按站点货币配置格式化；tokens 显示类型换算回 quota 数量。 */
export function moneyText(usd: number, currency: CurrencyView): string {
  if (!Number.isFinite(usd)) return '—'
  if (currency.kind === 'tokens') {
    const tokens = usd * currency.quotaPerUnit
    return (tokens < 0 ? '-' : '') + compactTokens(Math.abs(tokens))
  }
  const symbol = currency.symbol
  const value = usd * currency.exchangeRate
  if (value === 0) return symbol + '0'
  const sign = value < 0 ? '-' : ''
  const abs = Math.abs(value)
  if (abs >= 100) return sign + symbol + abs.toFixed(0)
  if (abs >= 1) return sign + symbol + abs.toFixed(2)
  return sign + symbol + trimFraction(abs.toFixed(4))
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

export function dayKeyOf(time: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})/u.exec(time)
  return match === null ? '' : match[1]!
}

export function dayLabel(time: string): string {
  const key = dayKeyOf(time)
  if (key === '') return time
  return Number(key.slice(5, 7)) + '/' + Number(key.slice(8, 10))
}

/** 浏览器本地日期键，与 Host 按请求时区生成的分桶日期一致。 */
export function localDayKey(nowMs: number): string {
  const date = new Date(nowMs)
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
}

export function isTodayDay(time: string, nowMs: number): boolean {
  return dayKeyOf(time) === localDayKey(nowMs)
}

export function todayOf(days: readonly UsageDay[], nowMs = Date.now()): UsageDay | undefined {
  const key = localDayKey(nowMs)
  for (let index = days.length - 1; index >= 0; index -= 1) {
    const day = days[index]!
    if (dayKeyOf(day.time) === key) return day
  }
  return undefined
}

/** 合计口径：未缓存的输入与输出加缓存读写，与 dsh-magpie-stats 一致。 */
export function totalOf(day: UsageDay): number {
  return day.tokens
}

/** 图表堆叠里未缓存的输入与输出部分，等于合计减去缓存读写。 */
export function otherOf(day: UsageDay): number {
  return Math.max(0, day.tokens - day.cacheRead - day.cacheWrite)
}

export interface UsageTotals {
  readonly tokens: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly calls: number
  readonly cost: number
}

export function sumDays(days: readonly UsageDay[]): UsageTotals {
  let tokens = 0
  let cacheRead = 0
  let cacheWrite = 0
  let calls = 0
  let cost = 0
  for (const day of days) {
    tokens += day.tokens
    cacheRead += day.cacheRead
    cacheWrite += day.cacheWrite
    calls += day.calls
    cost += day.cost
  }
  return { tokens, cacheRead, cacheWrite, calls, cost }
}

export function formatClock(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return pad(date.getHours()) + ':' + pad(date.getMinutes())
}

export function formatDateTime(iso: string): string {
  const date = new Date(iso)
  return (
    pad(date.getMonth() + 1) +
    '/' +
    pad(date.getDate()) +
    ' ' +
    pad(date.getHours()) +
    ':' +
    pad(date.getMinutes())
  )
}

export function percentText(value: number): string {
  const rounded = Math.round(value * 10) / 10
  return (Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)) + '%'
}

export type QuotaTone = 'ok' | 'warning' | 'danger'

export function quotaTone(usedPercent: number | null): QuotaTone {
  if (usedPercent === null) return 'ok'
  if (usedPercent >= 95) return 'danger'
  if (usedPercent >= 80) return 'warning'
  return 'ok'
}

export function countdownText(iso: string, nowMs: number, t: UiTranslate): string {
  const target = Date.parse(iso)
  const diff = target - nowMs
  if (diff <= 0) return t('countdownPast')
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) return t('countdownLessMinute')
  const days = Math.floor(minutes / (60 * 24))
  const hours = Math.floor((minutes % (60 * 24)) / 60)
  const rest = minutes % 60
  if (days > 0) return t('countdownDays', { days, hours })
  if (hours > 0) return t('countdownHours', { hours, minutes: rest })
  return t('countdownMinutes', { minutes: rest })
}

export function resetText(
  window: ChannelQuotaWindowView,
  nowMs: number,
  t: UiTranslate,
): string | null {
  if (window.resetsAt === null) return null
  const left = countdownText(window.resetsAt, nowMs, t)
  const when = formatDateTime(window.resetsAt)
  return t('resetAt', { when, left })
}
