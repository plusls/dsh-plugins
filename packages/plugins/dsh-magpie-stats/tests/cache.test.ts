import { describe, expect, it } from 'vitest'
import { cacheHit } from '../src/host/cache.ts'

describe('cacheHit', () => {
  const entry = { configKey: 'http://gw\0KEY', expiresAt: 100 }

  it('misses when the configured gateway changes', () => {
    expect(cacheHit(entry, 'http://gw\0KEY', 50)).toBe(true)
    expect(cacheHit(entry, 'http://other\0KEY', 50)).toBe(false)
  })

  it('expires and misses without an entry', () => {
    expect(cacheHit(entry, 'http://gw\0KEY', 100)).toBe(false)
    expect(cacheHit(undefined, 'http://gw\0KEY', 50)).toBe(false)
  })
})
