import { describe, expect, it } from 'vitest'
import { parseProvidersResponse } from '../src/client/providers.ts'

describe('parseProvidersResponse', () => {
  it('accepts the candidate list', () => {
    expect(
      parseProvidersResponse({
        candidates: [{ provider: 'ds', baseUrl: 'http://gateway.test', keyRef: 'DS_API_KEY' }],
      }),
    ).toEqual([{ provider: 'ds', baseUrl: 'http://gateway.test', keyRef: 'DS_API_KEY' }])
  })

  it('rejects malformed rows', () => {
    expect(() => parseProvidersResponse({})).toThrow('candidates')
    expect(() => parseProvidersResponse({ candidates: [{ provider: 'x' }] })).toThrow()
  })
})
