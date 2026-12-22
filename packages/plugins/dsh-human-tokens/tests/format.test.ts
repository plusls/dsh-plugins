import { describe, expect, it } from 'vitest'
import { compact, duration, shortId, speedText, typingSpeedText } from '../src/client/format.ts'

describe('shortId', () => {
  it('drops the fixed session prefix before truncating', () => {
    expect(shortId('session-01234567-89ab-cdef')).toBe('01234567')
  })

  it('keeps a short body whole', () => {
    expect(shortId('session-abc')).toBe('abc')
  })
})

describe('speedText', () => {
  it('shows speeds in huk per second', () => {
    expect(speedText(6.25)).toBe('6.3 huk/s')
    expect(speedText(undefined)).toBe('—')
    expect(typingSpeedText(2.04)).toBe('2.0 huk/s')
  })
})

describe('duration and compact', () => {
  it('formats durations and rounded counts', () => {
    expect(duration(500)).toBe('500ms')
    expect(duration(1500)).toBe('1s')
    expect(duration(90_000)).toBe('1m')
    expect(duration(3_720_000)).toBe('1h2m')
    expect(compact(12.6)).toBe('13')
    expect(compact(1200)).toBe('1.2k')
  })
})
