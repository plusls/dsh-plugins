import { describe, expect, it } from 'vitest'
import { resolveConfiguredTarget } from '../src/host/target.ts'

describe('resolveConfiguredTarget', () => {
  it('reports unset and half-configured settings', () => {
    expect(resolveConfiguredTarget('', '')).toMatchObject({
      error: expect.stringContaining('未配置'),
    })
    expect(resolveConfiguredTarget('http://gateway.test', '')).toMatchObject({
      error: expect.stringContaining('同时配置'),
    })
    expect(resolveConfiguredTarget('', 'MAGPIE_KEY')).toMatchObject({
      error: expect.stringContaining('同时配置'),
    })
  })

  it('rejects invalid addresses and credential reference names', () => {
    expect(resolveConfiguredTarget('not a url', 'MAGPIE_KEY')).toHaveProperty('error')
    expect(resolveConfiguredTarget('ftp://gateway.test', 'MAGPIE_KEY')).toHaveProperty('error')
    expect(resolveConfiguredTarget('http://user:secret@gateway.test', 'MAGPIE_KEY')).toHaveProperty(
      'error',
    )
    expect(resolveConfiguredTarget('http://gateway.test?x=1', 'MAGPIE_KEY')).toHaveProperty('error')
    expect(resolveConfiguredTarget('http://gateway.test', 'sk-magpie-token')).toMatchObject({
      error: expect.stringContaining('apiKeyRef'),
    })
  })

  it('trims values and normalizes the protocol suffix', () => {
    expect(resolveConfiguredTarget('  https://gateway.test/gw/v1/  ', '  MAGPIE_KEY  ')).toEqual({
      baseUrl: 'https://gateway.test/gw',
      keyRef: 'MAGPIE_KEY',
    })
  })
})
