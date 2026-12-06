import { describe, expect, it } from 'vitest'
import { basenameOf, shortId } from '../src/client/format.ts'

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

describe('basenameOf', () => {
  it('takes the last segment of a path', () => {
    expect(basenameOf('/home/plusls/work/dsh-plugins')).toBe('dsh-plugins')
    expect(basenameOf('/home/plusls/work/dsh-plugins/')).toBe('dsh-plugins')
  })

  it('handles a path that is already a name', () => {
    expect(basenameOf('dsh-plugins')).toBe('dsh-plugins')
  })
})