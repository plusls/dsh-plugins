import { describe, expect, it } from 'vitest'
import { providerCandidates, type ProviderDirectoryEntry } from '../src/host/discovery.ts'
import { magpieRootOf } from '../src/shared.ts'

const entry = (
  provider: string,
  settingsNs: string,
  settingsPath: string[] = [],
): ProviderDirectoryEntry => ({
  provider,
  settingsNs,
  settingsPath,
})

describe('magpieRootOf', () => {
  it('normalizes protocol suffixes and rejects non-http addresses', () => {
    expect(magpieRootOf('http://127.0.0.1:3425')).toBe('http://127.0.0.1:3425')
    expect(magpieRootOf('http://127.0.0.1:3425/v1/')).toBe('http://127.0.0.1:3425')
    expect(magpieRootOf('https://example.test/gateway/v1beta?x=1')).toBe(
      'https://example.test/gateway',
    )
    expect(magpieRootOf('not a url')).toBeNull()
    expect(magpieRootOf('file:///tmp/magpie')).toBeNull()
  })
})

describe('providerCandidates', () => {
  it('reads nested provider profiles from the settings view', () => {
    const candidates = providerCandidates(
      [entry('ds', 'llm-pi-ai', ['providers', 'ds']), entry('deepseek', 'llm-deepseek')],
      [
        {
          ns: 'llm-pi-ai',
          value: {
            providers: { ds: { baseURL: 'http://127.0.0.1:3425', apiKeyEnv: 'DS_API_KEY' } },
          },
        },
        {
          ns: 'llm-deepseek',
          value: { baseURL: 'http://127.0.0.1:3425/v1', apiKeyEnv: 'DEEPSEEK_API_KEY' },
        },
      ],
    )
    expect(candidates).toEqual([
      { provider: 'ds', baseUrl: 'http://127.0.0.1:3425', keyRef: 'DS_API_KEY' },
      { provider: 'deepseek', baseUrl: 'http://127.0.0.1:3425', keyRef: 'DEEPSEEK_API_KEY' },
    ])
  })

  it('deduplicates routes and skips incomplete profiles', () => {
    const candidates = providerCandidates(
      [entry('a', 'ns'), entry('b', 'ns'), entry('c', 'ns'), entry('d', 'missing')],
      [
        {
          ns: 'ns',
          value: {
            providers: {},
            baseURL: 'http://gateway.test/v1',
            apiKeyEnv: 'KEY_REF',
          },
        },
        {
          ns: 'other',
          value: {},
        },
      ],
    )
    expect(candidates).toEqual([
      { provider: 'a', baseUrl: 'http://gateway.test', keyRef: 'KEY_REF' },
    ])
  })
})
