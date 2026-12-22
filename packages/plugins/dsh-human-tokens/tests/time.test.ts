import { describe, expect, it } from 'vitest'
import { dayKeyOf, slotOf, timeZoneOf } from '../src/client/time.ts'

describe('dayKeyOf', () => {
  it('formats a local date key', () => {
    expect(dayKeyOf(new Date(2026, 11, 6, 10, 30))).toBe('2026-12-06')
  })
})

describe('slotOf', () => {
  it('maps a local time to its five minute bucket', () => {
    expect(slotOf(new Date(2026, 11, 6, 16, 40))).toBe(200)
    expect(slotOf(new Date(2026, 11, 6, 23, 58))).toBe(287)
    expect(slotOf(new Date(2026, 11, 6, 0, 0))).toBe(0)
  })
})

describe('timeZoneOf', () => {
  it('returns a non-empty IANA time zone fallback', () => {
    expect(typeof timeZoneOf()).toBe('string')
    expect(timeZoneOf().length).toBeGreaterThan(0)
  })
})
