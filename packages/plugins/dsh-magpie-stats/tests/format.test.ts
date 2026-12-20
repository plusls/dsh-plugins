import { describe, expect, it } from 'vitest'
import type { QuotaWindowView, UsageDay } from '../src/shared.ts'
import { uiZh } from '../src/client/ui-locales.ts'
import {
  compactTokens,
  costText,
  countdownText,
  percentText,
  resetText,
  sumDays,
  todayOf,
  dayKeyOf,
  dayLabel,
  isTodayDay,
  toneForPercent,
  totalOf,
  usedPercentOf,
  windowLabel,
} from '../src/client/format.ts'

function t(key: keyof typeof uiZh, params: Record<string, unknown> = {}): string {
  return uiZh[key].replace(/\{(\w+)\}/g, (_match: string, name: string) => String(params[name]))
}

function window(overrides: Partial<QuotaWindowView> = {}) {
  return {
    name: '7 days',
    remaining: 97,
    resetsAt: null,
    display: null,
    unlimited: false,
    text: false,
    ...overrides,
  }
}

function day(overrides: Partial<UsageDay> = {}): UsageDay {
  return {
    time: '2026-12-06T00:00:00+08:00',
    calls: 1,
    input: 10,
    output: 2,
    cacheRead: 100,
    cacheWrite: 5,
    reasoning: 1,
    cost: 0.5,
    ...overrides,
  }
}

describe('format', () => {
  it('formats compact token counts, percentages and cost', () => {
    expect(compactTokens(0)).toBe('0')
    expect(compactTokens(999)).toBe('999')
    expect(compactTokens(1_250)).toBe('1.3K')
    expect(compactTokens(36_800_000)).toBe('36.8M')
    expect(percentText(97)).toBe('97%')
    expect(percentText(9.75)).toBe('9.8%')
    expect(costText(0.834)).toBe('$0.83')
    expect(costText(159.63)).toBe('$160')
    expect(toneForPercent(60)).toBe('normal')
    expect(toneForPercent(40)).toBe('warning')
    expect(toneForPercent(10)).toBe('danger')
  })

  it('renames magpie windows and explains resets', () => {
    expect(windowLabel('5 hours', t)).toBe('5 小时')
    expect(windowLabel('7 days', t)).toBe('7 天')
    expect(windowLabel('Monthly', t)).toBe('月')
    expect(windowLabel('模型窗口', t)).toBe('模型窗口')
    const now = Date.parse('2026-12-06T12:00:00Z')
    expect(countdownText('2026-12-07T12:00:00Z', now, t)).toBe('1 天 0 小时')
    expect(countdownText('2026-12-06T12:30:00Z', now, t)).toBe('30 分钟')
    expect(countdownText('2026-12-06T11:00:00Z', now, t)).toBe('已过重置时间')
    expect(resetText(window({ resetsAt: '2026-12-07T12:00:00Z' }), now, t)).toContain('重置')
    expect(resetText(window(), now, t)).toBeNull()
  })
})

describe('used quota', () => {
  it('derives used percent from the Host-normalized remaining share', () => {
    expect(usedPercentOf(window({ remaining: 97 }))).toBe(3)
    expect(usedPercentOf(window({ remaining: 0 }))).toBe(100)
    expect(usedPercentOf(window({ remaining: 100 }))).toBe(0)
    expect(usedPercentOf(window({ remaining: null }))).toBeNull()
  })
})

describe('usage days', () => {
  it('uses the bucket timestamp offset for day keys and today', () => {
    const now = Date.parse('2026-12-06T15:30:00Z') // 2026-12-06 23:30 in +08
    expect(dayKeyOf('2026-12-06T00:00:00+08:00')).toBe('2026-12-06')
    expect(dayLabel('2026-12-06T00:00:00+08:00')).toBe('12/6')
    expect(isTodayDay('2026-12-06T00:00:00+08:00', now)).toBe(true)
    expect(isTodayDay('2026-12-05T00:00:00+08:00', now)).toBe(false)
    expect(
      todayOf(
        [
          day({ time: '2026-12-06T00:00:00+08:00', input: 30, output: 3 }),
          day({ time: '2026-12-05T00:00:00+08:00' }),
        ],
        now,
      )?.input,
    ).toBe(30)
    expect(totalOf(day())).toBe(117)
    expect(todayOf([], now)).toBeUndefined()
  })
  it('sums a period', () => {
    expect(totalOf(sumDays([day(), day({ input: 5, output: 1, cost: 0.25, calls: 2 })]))).toBe(228)
    expect(sumDays([day(), day({ input: 5, output: 1, cost: 0.25, calls: 2 })])).toEqual({
      input: 15,
      output: 3,
      cacheRead: 200,
      cacheWrite: 10,
      reasoning: 2,
      cost: 0.75,
      calls: 3,
    })
  })
})
