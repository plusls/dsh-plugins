import { describe, expect, it } from 'vitest'
import {
  collectSnapshot,
  maskAccount,
  trimQuotas,
  trimUsage,
  trimWindow,
  providerChoices,
  MAX_PROVIDER_CHARTS,
} from '../src/host/magpie.ts'

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('maskAccount', () => {
  it('keeps a recognisable part of the account', () => {
    expect(maskAccount('alice@example.com')).toBe('a***@example.com')
    expect(maskAccount('a@example.com')).toBe('a***@example.com')
    expect(maskAccount('13800138000')).toBe('13***00')
    expect(maskAccount('abc')).toBe('***')
  })
})

describe('trimWindow', () => {
  it('prefers magpie remaining and falls back to 100 - used', () => {
    expect(
      trimWindow({ name: '7 days', used: 3, remaining: 97, resetsAt: '2026-12-10T16:48:40+08:00' }),
    ).toEqual({
      name: '7 days',
      remaining: 97,
      resetsAt: '2026-12-10T16:48:40+08:00',
      display: null,
      unlimited: false,
      text: false,
    })
    expect(trimWindow({ name: '5 hours', used: 120 })?.remaining).toBe(0)
    expect(trimWindow({ name: '不限', unlimited: true })?.unlimited).toBe(true)
    expect(trimWindow({ name: '积分', text: true, display: '1,234' })?.text).toBe(true)
    expect(trimWindow(null)).toBeNull()
  })
})

describe('trimQuotas', () => {
  it('accepts the gateway wrapper and drops identifiers', () => {
    const cards = trimQuotas({
      object: 'list',
      data: [
        {
          provider: 'codex',
          name: 'ChatGPT',
          kind: 'subscription',
          plan: 'pro',
          user: 'alice@example.com',
          windows: [{ name: '7 days', used: 20, resetsAt: '2026-12-10T16:48:40+08:00' }],
          readAt: '2026-12-06T20:35:37+08:00',
        },
        { provider: 'relay', name: 'Relay', balance: '$4.20' },
        { windows: [] },
      ],
    })
    expect(cards).toHaveLength(2)
    expect(cards[0]).toMatchObject({
      provider: 'codex',
      name: 'ChatGPT',
      plan: 'pro',
      account: 'a***@example.com',
      kind: 'subscription',
      balance: null,
      error: null,
      readAt: '2026-12-06T20:35:37+08:00',
    })
    expect(cards[0]?.windows[0]).toMatchObject({ name: '7 days', remaining: 80 })
    expect(cards[1]).toMatchObject({ name: 'Relay', account: null, balance: '$4.20' })
  })

  it('keeps card and read errors without the error body', () => {
    const cards = trimQuotas([
      { provider: 'p', name: 'P', error: 'provider timeout' },
      { provider: 'q', name: 'Q', readError: 'needs access key' },
    ])
    expect(cards.map((card) => card.error)).toEqual(['provider timeout', 'needs access key'])
  })

  it('accepts an empty card list and rejects an unusable payload', () => {
    expect(trimQuotas({ data: [] })).toEqual([])
    expect(() => trimQuotas(null)).toThrow('对象')
    expect(() => trimQuotas({ data: 'nope' })).toThrow('卡片数组')
  })
})

describe('trimUsage', () => {
  it('maps magpie fields to day records and sorts by time', () => {
    const days = trimUsage({
      series: [
        {
          time: '2026-12-06T00:00:00+08:00',
          calls: 3,
          input: 10,
          output: 2,
          cache_read: 100,
          cache_write: 5,
          reasoning: 1,
          cost: 0.25,
        },
        { time: '2026-12-05T00:00:00+08:00', input: 4, negative: -1 },
        { time: 'not a time' },
        null,
      ],
    })
    expect(days.map((day) => day.time)).toEqual([
      '2026-12-05T00:00:00+08:00',
      '2026-12-06T00:00:00+08:00',
    ])
    expect(days[0]).toMatchObject({ calls: 0, input: 4, output: 0, cacheRead: 0 })
    expect(days[1]).toMatchObject({
      calls: 3,
      input: 10,
      output: 2,
      cacheRead: 100,
      cacheWrite: 5,
      cost: 0.25,
    })
  })

  it('fails when the series is missing or malformed', () => {
    expect(() => trimUsage({})).toThrow('series')
    expect(() => trimUsage(null)).toThrow()
    expect(() =>
      trimUsage({ series: [{ time: '2026-12-06T00:00:00+08:00', input: 'ten' }] }),
    ).toThrow('input')
  })
})

describe('collectSnapshot', () => {
  const okQuotas = {
    data: [{ provider: 'codex', name: 'ChatGPT', windows: [{ name: '7 days', used: 3 }] }],
  }
  const okUsage = {
    series: [{ time: '2026-12-06T00:00:00+08:00', input: 10, output: 2 }],
    by: { provider: [] },
  }

  it('reads both endpoints with the gateway key and browser time zone', async () => {
    const calls: Array<{ url: string; headers: Headers }> = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input)
      calls.push({ url, headers: new Headers(init?.headers) })
      return url.includes('/quotas') ? jsonResponse(okQuotas) : jsonResponse(okUsage)
    }) as typeof fetch
    const snapshot = await collectSnapshot(
      {
        baseUrl: 'http://127.0.0.1:3425/',
        keyRef: 'DS_API_KEY',
        fresh: false,
      },
      { resolveKey: async () => 'magkey', fetchImpl, now: () => 1_800_000_000_000 },
    )
    expect(snapshot.fetchedAt).toBe(new Date(1_800_000_000_000).toISOString())
    expect(snapshot.quotaError).toBeNull()
    expect(snapshot.usageError).toBeNull()
    expect(snapshot.quotas?.cards[0]).toMatchObject({ provider: 'codex', name: 'ChatGPT' })
    expect(snapshot.usage?.days[0]).toMatchObject({ input: 10, output: 2 })
    expect(calls).toHaveLength(2)
    for (const call of calls) expect(call.headers.get('authorization')).toBe('Bearer magkey')
    const quotaCall = calls.find((call) => call.url.includes('/quotas'))
    const usageCall = calls.find((call) => call.url.includes('/usage'))
    expect(quotaCall?.url).toBe('http://127.0.0.1:3425/v1/magpie/quotas?kept=1')
    expect(usageCall?.url).toBe('http://127.0.0.1:3425/v1/magpie/usage/requests?period=30d&limit=1')
  })

  it('requests fresh quotas and reports each endpoint failure independently', async () => {
    let quotaUrl = ''
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = urlOf(input)
      if (url.includes('/quotas')) {
        quotaUrl = url
        return jsonResponse({ error: { code: 'gateway_key_held' } }, 403)
      }
      return jsonResponse(okUsage)
    }) as typeof fetch
    const snapshot = await collectSnapshot(
      {
        baseUrl: 'http://127.0.0.1:3425',
        keyRef: 'DS_API_KEY',
        fresh: true,
      },
      { resolveKey: async () => 'magkey', fetchImpl },
    )
    expect(quotaUrl).toBe('http://127.0.0.1:3425/v1/magpie/quotas')
    expect(snapshot.quotas).toBeNull()
    expect(snapshot.quotaError).toContain('403')
    expect(snapshot.quotaError).toContain('gateway_key_held')
    expect(snapshot.usage?.days).toHaveLength(1)
  })

  it('keeps quota data when the usage payload is malformed', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = urlOf(input)
      return url.includes('/quotas') ? jsonResponse(okQuotas) : jsonResponse({ object: 'list' })
    }) as typeof fetch
    const snapshot = await collectSnapshot(
      {
        baseUrl: 'http://127.0.0.1:3425',
        keyRef: 'DS_API_KEY',
        fresh: false,
      },
      { resolveKey: async () => 'magkey', fetchImpl },
    )
    expect(snapshot.quotaError).toBeNull()
    expect(snapshot.quotas?.cards).toHaveLength(1)
    expect(snapshot.usage).toBeNull()
    expect(snapshot.usageError).toContain('series')
  })

  it('keeps usage data when the quota payload is malformed', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = urlOf(input)
      return url.includes('/quotas') ? jsonResponse({ object: 'list' }) : jsonResponse(okUsage)
    }) as typeof fetch
    const snapshot = await collectSnapshot(
      {
        baseUrl: 'http://127.0.0.1:3425',
        keyRef: 'DS_API_KEY',
        fresh: false,
      },
      { resolveKey: async () => 'magkey', fetchImpl },
    )
    expect(snapshot.quotas).toBeNull()
    expect(snapshot.quotaError).toContain('卡片数组')
    expect(snapshot.usageError).toBeNull()
    expect(snapshot.usage?.days).toHaveLength(1)
  })

  it('returns the credential error for both halves', async () => {
    const snapshot = await collectSnapshot(
      {
        baseUrl: 'http://127.0.0.1:3425',
        keyRef: 'DS_API_KEY',
        fresh: false,
      },
      {
        resolveKey: async () => '',
        fetchImpl: async () => {
          throw new Error('must not be called')
        },
      },
    )
    expect(snapshot.quotas).toBeNull()
    expect(snapshot.usage).toBeNull()
    expect(snapshot.quotaError).toContain('DS_API_KEY')
    expect(snapshot.usageError).toContain('DS_API_KEY')
  })

  it('reports an unreachable gateway without throwing', async () => {
    const snapshot = await collectSnapshot(
      {
        baseUrl: 'http://127.0.0.1:3425',
        keyRef: 'DS_API_KEY',
        fresh: false,
      },
      {
        resolveKey: async () => 'k',
        fetchImpl: async () => {
          throw new TypeError('fetch failed')
        },
      },
    )
    expect(snapshot.quotaError).toBe('连不上 magpie 网关')
    expect(snapshot.usageError).toBe('连不上 magpie 网关')
  })
})

describe('provider usage', () => {
  it('orders provider choices by token use', () => {
    expect(
      providerChoices({
        providers: [
          { id: 'b', name: 'Bee' },
          { id: 'a', name: 'Ay' },
          { id: 'c', name: 'Cee' },
        ],
        by: {
          provider: [
            { id: 'b', input: 1, output: 1, cache_read: 100, cache_write: 0 },
            { id: 'a', input: 10, output: 5, cache_read: 0, cache_write: 0 },
            { id: 'c', input: 0, output: 0, cache_read: 0, cache_write: 0 },
          ],
        },
      }),
    ).toEqual([
      { provider: 'b', name: 'Bee', tokens: 102 },
      { provider: 'a', name: 'Ay', tokens: 15 },
      { provider: 'c', name: 'Cee', tokens: 0 },
    ])
    expect(() => providerChoices({})).toThrow('by.provider')
    expect(() =>
      providerChoices({
        by: { provider: [{ id: 'a', input: 'bad', output: 0, cache_read: 0, cache_write: 0 }] },
      }),
    ).toThrow('input')
    expect(() => providerChoices({ by: { provider: [{ input: 1, output: 1 }] } })).toThrow('id')
  })

  it('collects per-provider daily series for the top providers', async () => {
    const requested: string[] = []
    const summary = {
      series: [{ time: '2026-12-06T00:00:00+08:00', input: 50, output: 5 }],
      providers: Array.from({ length: MAX_PROVIDER_CHARTS + 1 }, (_, index) => ({
        id: 'p' + String(index),
        name: 'Provider ' + String(index),
      })),
      by: {
        provider: Array.from({ length: MAX_PROVIDER_CHARTS + 1 }, (_, index) => ({
          id: 'p' + String(index),
          input: (MAX_PROVIDER_CHARTS + 1 - index) * 10,
          output: 0,
          cache_read: 0,
          cache_write: 0,
        })),
      },
    }
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = urlOf(input)
      requested.push(url)
      if (url.includes('/quotas')) return jsonResponse({ data: [] })
      if (url.includes('/usage/requests')) {
        const provider = new URL(url).searchParams.get('provider')
        if (provider === null) return jsonResponse(summary)
        return jsonResponse({
          series: [
            { time: '2026-12-06T00:00:00+08:00', input: provider === 'p0' ? 7 : 1, output: 2 },
          ],
        })
      }
      return jsonResponse(summary)
    }) as typeof fetch
    const snapshot = await collectSnapshot(
      {
        baseUrl: 'http://gateway.test',
        keyRef: 'MAGPIE_KEY',
        fresh: false,
      },
      { resolveKey: async () => 'magkey', fetchImpl },
    )
    expect(snapshot.usageError).toBeNull()
    expect(snapshot.usage?.providers).toHaveLength(MAX_PROVIDER_CHARTS)
    expect(snapshot.usage?.providers[0]).toMatchObject({ provider: 'p0', name: 'Provider 0' })
    expect(snapshot.usage?.providers[0]?.days[0]).toMatchObject({ input: 7, output: 2 })
    expect(snapshot.usage?.providerError).toBeNull()
    const providerRequests = requested.filter(
      (url) => url.includes('/usage/requests') && url.includes('provider='),
    )
    expect(providerRequests).toHaveLength(MAX_PROVIDER_CHARTS)
    for (const providerRequest of providerRequests) {
      expect(providerRequest).toContain('provider=')
      expect(providerRequest).toContain('limit=1')
    }
  })

  it('keeps the global series when one provider chart fails', async () => {
    const summary = {
      series: [{ time: '2026-12-06T00:00:00+08:00', input: 5, output: 1 }],
      providers: [
        { id: 'ok', name: 'Ok' },
        { id: 'bad', name: 'Bad' },
      ],
      by: {
        provider: [
          { id: 'ok', input: 4, output: 1, cache_read: 0, cache_write: 0 },
          { id: 'bad', input: 3, output: 1, cache_read: 0, cache_write: 0 },
        ],
      },
    }
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = urlOf(input)
      if (url.includes('/quotas')) return jsonResponse({ data: [] })
      if (url.includes('/usage/requests')) {
        const provider = new URL(url).searchParams.get('provider')
        if (provider === null) return jsonResponse(summary)
        return provider === 'bad'
          ? jsonResponse({ error: { code: 'boom' } }, 500)
          : jsonResponse({ series: [{ time: '2026-12-06T00:00:00+08:00', input: 4, output: 1 }] })
      }
      return jsonResponse(summary)
    }) as typeof fetch
    const snapshot = await collectSnapshot(
      {
        baseUrl: 'http://gateway.test',
        keyRef: 'MAGPIE_KEY',
        fresh: false,
      },
      { resolveKey: async () => 'magkey', fetchImpl },
    )
    expect(snapshot.usage?.days).toHaveLength(1)
    expect(snapshot.usage?.providers.map((provider) => provider.provider)).toEqual(['ok'])
    expect(snapshot.usage?.providerError).toContain('Bad')
  })
})
describe('provider response validation', () => {
  it('reports malformed provider series without dropping the total', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = urlOf(input)
      if (url.includes('/quotas')) return jsonResponse({ data: [] })
      if (url.includes('/usage/requests')) {
        const provider = new URL(url).searchParams.get('provider')
        if (provider === null) {
          return jsonResponse({
            series: [{ time: '2026-12-06T00:00:00+08:00', input: 5, output: 1 }],
            providers: [{ id: 'p', name: 'P' }],
            by: { provider: [{ id: 'p', input: 4, output: 1, cache_read: 0, cache_write: 0 }] },
          })
        }
        return jsonResponse({
          series: [{ time: '2026-12-06T00:00:00+08:00', input: 'bad', output: 1 }],
        })
      }
      return jsonResponse({})
    }) as typeof fetch
    const snapshot = await collectSnapshot(
      {
        baseUrl: 'http://gateway.test',
        keyRef: 'MAGPIE_KEY',
        fresh: false,
      },
      { resolveKey: async () => 'magkey', fetchImpl },
    )
    expect(snapshot.usage?.days).toHaveLength(1)
    expect(snapshot.usage?.providers).toEqual([])
    expect(snapshot.usage?.providerError).toContain('P')
  })
})
