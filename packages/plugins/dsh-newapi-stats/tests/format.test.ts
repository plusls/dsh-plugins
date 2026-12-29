import { describe, expect, it } from 'vitest'
import type { ChannelQuotaWindowView, CurrencyView, UsageDay } from '../src/shared.ts'
import { uiZh, type UiTranslate } from '../src/client/ui-locales.ts'
import {
  amountText,
  compactTokens,
  countdownText,
  dayLabel,
  formatClock,
  formatDateTime,
  isTodayDay,
  localDayKey,
  moneyText,
  otherOf,
  percentText,
  quotaTone,
  resetText,
  sumDays,
  todayOf,
  totalOf,
} from '../src/client/format.ts'

const USD: CurrencyView = {
  kind: 'currency',
  symbol: '$',
  exchangeRate: 1,
  quotaPerUnit: 500_000,
}
const TOKENS: CurrencyView = {
  kind: 'tokens',
  symbol: null,
  exchangeRate: 1,
  quotaPerUnit: 500_000,
}

function day(overrides: Partial<UsageDay> = {}): UsageDay {
  return {
    time: '2026-12-29',
    calls: 2,
    tokens: 100,
    cacheRead: 30,
    cacheWrite: 20,
    cost: 0.5,
    ...overrides,
  }
}

const t: UiTranslate = (key, params) => {
  let text: string = uiZh[key]
  for (const [name, value] of Object.entries(params ?? {})) {
    text = text.replace('{' + name + '}', String(value))
  }
  return text
}

describe('format', () => {
  it('formats compact token counts and site currency', () => {
    expect(compactTokens(0)).toBe('0')
    expect(compactTokens(999)).toBe('999')
    expect(compactTokens(1_250)).toBe('1.3K')
    expect(compactTokens(36_800_000)).toBe('36.8M')
    expect(compactTokens(2_000_000_000)).toBe('2B')
    expect(compactTokens(999_999)).toBe('1M')
    expect(compactTokens(999_950_000)).toBe('1B')
    expect(moneyText(0, USD)).toBe('$0')
    expect(moneyText(0.834, USD)).toBe('$0.834')
    expect(moneyText(1.234, USD)).toBe('$1.23')
    expect(moneyText(159.63, USD)).toBe('$160')
    expect(moneyText(1, { ...USD, symbol: '¥', exchangeRate: 7.3 })).toBe('¥7.30')
    expect(moneyText(1, { ...USD, kind: 'custom', symbol: '¤', exchangeRate: 2 })).toBe('¤2.00')
    expect(moneyText(1, TOKENS)).toBe('500K')
    expect(moneyText(-1.234, USD)).toBe('-$1.23')
    expect(moneyText(-1, TOKENS)).toBe('-500K')
    expect(moneyText(Number.NaN, USD)).toBe('—')
  })

  it('labels days and finds today in the browser time zone', () => {
    const now = new Date(2026, 11, 29, 12, 0, 0).getTime()
    expect(localDayKey(now)).toBe('2026-12-29')
    expect(dayLabel('2026-12-29')).toBe('12/29')
    expect(dayLabel('2026-01-05')).toBe('1/5')
    expect(isTodayDay('2026-12-29', now)).toBe(true)
    expect(isTodayDay('2026-12-28', now)).toBe(false)
    expect(todayOf([day({ time: '2026-12-28' }), day({ time: '2026-12-29' })], now)?.time).toBe(
      '2026-12-29',
    )
    const iso = new Date(2026, 11, 29, 9, 5, 0).toISOString()
    expect(formatClock(iso)).toBe('09:05')
    expect(formatClock('not a time')).toBe('—')
  })

  it('derives chart segments and period totals', () => {
    expect(totalOf(day())).toBe(100)
    expect(otherOf(day())).toBe(50)
    expect(otherOf(day({ tokens: 40, cacheRead: 30, cacheWrite: 20 }))).toBe(0)
    expect(
      sumDays([day(), day({ tokens: 200, cacheRead: 0, cacheWrite: 0, cost: 0.25, calls: 3 })]),
    ).toEqual({
      tokens: 300,
      cacheRead: 30,
      cacheWrite: 20,
      calls: 5,
      cost: 0.75,
    })
  })

  it('formats quota percentages, tones and reset text', () => {
    expect(percentText(42)).toBe('42%')
    expect(percentText(42.46)).toBe('42.5%')
    expect(quotaTone(null)).toBe('ok')
    expect(quotaTone(79)).toBe('ok')
    expect(quotaTone(80)).toBe('warning')
    expect(quotaTone(95)).toBe('danger')
    expect(amountText(0.35)).toBe('0.35')
    expect(amountText(3.75)).toBe('3.75')
    expect(amountText(-0.5)).toBe('-0.5')
    expect(amountText(25_000)).toBe('25K')
    const now = new Date(2026, 11, 29, 12, 0, 0).getTime()
    const iso = new Date(2026, 11, 29, 9, 5, 0).toISOString()
    expect(formatDateTime(iso)).toBe('12/29 09:05')
    const window: ChannelQuotaWindowView = {
      name: '5h',
      usedPercent: 42,
      used: null,
      limit: null,
      unit: null,
      resetsAt: new Date(now + 90 * 60_000).toISOString(),
    }
    expect(resetText(window, now, t)).toBe('重置 12/29 13:30（1 小时 30 分钟）')
    expect(countdownText(new Date(now - 1000).toISOString(), now, t)).toBe('即将重置')
    expect(resetText({ ...window, resetsAt: null }, now, t)).toBeNull()
  })
})
