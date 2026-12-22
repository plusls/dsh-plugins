import { describe, expect, it } from 'vitest'
import { EMPTY_DAY } from '../src/host/stats.ts'
import {
  readShareOf,
  readSpeedOf,
  readingTimeOf,
  rereadRateOf,
  rereadSpeedOf,
  typingSpeedOf,
} from '../src/client/state.ts'

describe('state helpers', () => {
  it('computes the reread share of total reading volume', () => {
    const stats = { ...EMPTY_DAY, readHuks: 200, rereadHuks: 25 }
    expect(rereadRateOf(stats)).toBeCloseTo(25 / 225)
    expect(rereadRateOf(EMPTY_DAY)).toBeUndefined()
    expect(rereadRateOf({ ...stats, rereadHuks: 400 })).toBeCloseTo(400 / 600)
  })

  it('computes speeds against their own active time without a fixed cap', () => {
    const stats = {
      ...EMPTY_DAY,
      readHuks: 50,
      rereadHuks: 10,
      typedHuks: 30,
      firstReadMs: 5000,
      rereadMs: 2000,
      typingMs: 10_000,
    }
    expect(readSpeedOf(stats)).toBeCloseTo(10)
    expect(rereadSpeedOf(stats)).toBeCloseTo(5)
    expect(typingSpeedOf(stats)).toBeCloseTo(3)
    expect(readSpeedOf(EMPTY_DAY)).toBeUndefined()
    expect(readSpeedOf({ ...stats, readHuks: 500, firstReadMs: 1000 })).toBe(500)
  })

  it('sums reading time and computes the reading share', () => {
    const stats = { ...EMPTY_DAY, readHuks: 120, firstReadMs: 4000, rereadMs: 1000 }
    expect(readingTimeOf(stats)).toBe(5000)
    expect(readShareOf(stats, 200)).toBeCloseTo(0.6)
    expect(readShareOf(stats, 100)).toBe(1)
    expect(readShareOf(stats, 0)).toBeUndefined()
  })
})
