/** 界面格式化与额度展示的纯函数。 */

import type { QuotaWindowView, UsageDay } from '../shared.ts'
import type { UiTranslate } from './ui-locales.ts'

export type Tone = 'normal' | 'warning' | 'danger'

/** 至少包含输入、输出与缓存读写字段的用量汇总。 */
export interface UsageTotals {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
}

/** 一位或两位有效小数，去掉末尾的 .0。 */
function scale(n: number): string {
  const rounded = Math.round(n * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

/** 紧凑 token 数：K、M、B。 */
export function compactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value < 1_000) return String(Math.round(value))
  if (value < 1_000_000) return scale(value / 1_000) + 'K'
  if (value < 1_000_000_000) return scale(value / 1_000_000) + 'M'
  return scale(value / 1_000_000_000) + 'B'
}

export function percentText(value: number): string {
  if (!Number.isFinite(value)) return '—'
  const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10
  return String(rounded) + '%'
}

export function costText(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '$0.00'
  return '$' + (value >= 100 ? value.toFixed(0) : value.toFixed(2))
}

export function toneForPercent(remaining: number | null): Tone {
  if (remaining === null) return 'normal'
  if (remaining < 20) return 'danger'
  if (remaining < 50) return 'warning'
  return 'normal'
}

export function windowLabel(name: string, t: UiTranslate): string {
  const value = name.trim()
  const hours = /^(\d+)\s*hours?$/i.exec(value)
  if (hours !== null) return t('windowHours', { count: hours[1] })
  const days = /^(\d+)\s*days?$/i.exec(value)
  if (days !== null) return t('windowDays', { count: days[1] })
  const weeks = /^(\d+)\s*weeks?$/i.exec(value)
  if (weeks !== null) return t('windowWeeks', { count: weeks[1] })
  if (/^month(ly)?$/i.test(value)) return t('windowMonth')
  if (/^week(ly)?$/i.test(value)) return t('windowWeek')
  if (/^day(ly)?$/i.test(value)) return t('windowDay')
  return value
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

export function formatDateTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function formatClock(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function dayKeyOf(time: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})/u.exec(time)
  return match === null ? '' : match[1]!
}

function offsetMinutesOf(time: string): number {
  if (time.endsWith('Z')) return 0
  const match = /([+-])(\d{2}):(\d{2})$/u.exec(time)
  if (match === null) return 0
  const value = Number(match[2]) * 60 + Number(match[3])
  return match[1] === '-' ? -value : value
}

export function dayLabel(time: string): string {
  const key = dayKeyOf(time)
  if (key === '') {
    const date = new Date(time)
    if (Number.isNaN(date.getTime())) return time
    return `${date.getMonth() + 1}/${date.getDate()}`
  }
  return `${Number(key.slice(5, 7))}/${Number(key.slice(8, 10))}`
}

/** 日桶按 magpie 自己的时区划分；用桶时间戳的偏移判断某一天是不是今天。 */
export function isTodayDay(time: string, nowMs: number): boolean {
  const key = dayKeyOf(time)
  if (key === '') return false
  const shifted = new Date(nowMs + offsetMinutesOf(time) * 60_000)
  return key === shifted.toISOString().slice(0, 10)
}

export function countdownText(iso: string, nowMs: number, t: UiTranslate): string | null {
  const target = Date.parse(iso)
  if (Number.isNaN(target)) return null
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

export function resetText(window: QuotaWindowView, nowMs: number, t: UiTranslate): string | null {
  if (window.resetsAt === null) return null
  const left = countdownText(window.resetsAt, nowMs, t)
  const when = formatDateTime(window.resetsAt)
  return left === null ? t('resetAtOnly', { when }) : t('resetAt', { when, left })
}

export function usedPercentOf(window: QuotaWindowView): number | null {
  return window.remaining === null ? null : 100 - window.remaining
}

export function todayOf(days: readonly UsageDay[], nowMs = Date.now()): UsageDay | undefined {
  for (let index = days.length - 1; index >= 0; index -= 1) {
    const day = days[index]!
    if (isTodayDay(day.time, nowMs)) return day
  }
  return undefined
}

/** 主要展示口径：未缓存输入、缓存读写与输出 token 之和。 */
export function totalOf(value: UsageTotals): number {
  return value.input + value.output + value.cacheRead + value.cacheWrite
}

export function sumDays(days: readonly UsageDay[]): {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  cost: number
  calls: number
} {
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let reasoning = 0
  let cost = 0
  let calls = 0
  for (const day of days) {
    input += day.input
    output += day.output
    cacheRead += day.cacheRead
    cacheWrite += day.cacheWrite
    reasoning += day.reasoning
    cost += day.cost
    calls += day.calls
  }
  return { input, output, cacheRead, cacheWrite, reasoning, cost, calls }
}
