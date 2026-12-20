import { describe, expect, it } from 'vitest'
import { basenameOf, duration, shortId, speedText, typingSpeedText } from '../src/client/format.ts'

describe('shortId', () => {
  it('drops the fixed session prefix before truncating', () => {
    // 会话标识是 session- 加一个 UUID，直接截断会让每个会话都显示成 session-。
    expect(shortId('session-01234567-89ab-cdef')).toBe('01234567')
  })

  it('keeps a short body whole', () => {
    expect(shortId('session-abc')).toBe('abc')
  })

  it('leaves an identifier without the prefix alone', () => {
    expect(shortId('customidentifier')).toBe('customid')
  })
})

describe('speedText', () => {
  it('shows the read speed in huk per second', () => {
    expect(speedText(6.25)).toBe('6.3 huk/秒')
  })

  it('shows a dash when there is no dwell time', () => {
    expect(speedText(undefined)).toBe('—')
  })
})

describe('duration', () => {
  it('uses milliseconds and seconds below a minute', () => {
    expect(duration(500)).toBe('500ms')
    expect(duration(1500)).toBe('1s')
  })

  it('uses minutes and hours beyond that', () => {
    expect(duration(90_000)).toBe('1m')
    expect(duration(3_720_000)).toBe('1h2m')
  })
})

describe('typingSpeedText', () => {
  it('shows the typing speed in characters per second', () => {
    expect(typingSpeedText(2.04)).toBe('2.0 字/秒')
  })

  it('shows a dash when there was no active typing time', () => {
    expect(typingSpeedText(undefined)).toBe('—')
  })
})

describe('basenameOf', () => {
  it('takes the last segment of a path', () => {
    expect(basenameOf('/home/plusls/work/dsh-plugins')).toBe('dsh-plugins')
    expect(basenameOf('/home/plusls/work/dsh-plugins/')).toBe('dsh-plugins')
  })

  it('handles a path that is already a name', () => {
    expect(basenameOf('dsh-plugins')).toBe('dsh-plugins')
  })
})
