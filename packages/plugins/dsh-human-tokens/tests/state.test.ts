import { describe, expect, it } from 'vitest'
import { EMPTY_DAY } from '../src/host/stats.ts'
import {
  completionRateOf,
  readShareOf,
  readSpeedOf,
  readingTimeOf,
  rereadRateOf,
  rereadSpeedOf,
  typingSpeedOf,
} from '../src/client/state.ts'

describe('state helpers', () => {
  it('computes reread and completion rates', () => {
    const stats = { ...EMPTY_DAY, readChars: 200, completedChars: 100, rereadChars: 25 }
    expect(rereadRateOf(stats)).toBeCloseTo(0.25)
    expect(completionRateOf(stats)).toBeCloseTo(0.5)
    expect(rereadRateOf(EMPTY_DAY)).toBeUndefined()
    // 多轮回读累计可以超过读完量，占比封顶在 100%。
    expect(rereadRateOf({ ...stats, rereadChars: 200 })).toBe(1)
  })

  it('computes speeds against their own active time', () => {
    const stats = {
      ...EMPTY_DAY,
      readChars: 50,
      rereadChars: 10,
      typedChars: 30,
      activeReadMs: 5000,
      activeRereadMs: 2000,
      activeTypingMs: 10_000,
    }
    expect(readSpeedOf(stats)).toBeCloseTo(10)
    expect(rereadSpeedOf(stats)).toBeCloseTo(5)
    expect(typingSpeedOf(stats)).toBeCloseTo(3)
    expect(readSpeedOf(EMPTY_DAY)).toBeUndefined()
    // 取整与跨日批次可能让单日比值越界，展示值封顶在模型上限。
    expect(readSpeedOf({ ...stats, readChars: 500, activeReadMs: 1000 })).toBe(10)
    expect(rereadSpeedOf({ ...stats, rereadChars: 500, activeRereadMs: 1000 })).toBe(10)
  })

  it('sums reading time and clamps the read share', () => {
    const stats = { ...EMPTY_DAY, readChars: 120, activeReadMs: 4000, activeRereadMs: 1000 }
    expect(readingTimeOf(stats)).toBe(5000)
    expect(readShareOf(stats, 200)).toBeCloseTo(0.6)
    expect(readShareOf(stats, 100)).toBe(1)
    expect(readShareOf(stats, 0)).toBeUndefined()
  })
})
