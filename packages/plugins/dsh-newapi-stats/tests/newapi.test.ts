import { describe, expect, it } from 'vitest'
import { DEFAULT_CURRENCY, type PatCheckResult } from '../src/shared.ts'
import {
  checkPatPermissions,
  collectChannelQuotas,
  collectSnapshot,
  parseQuotaData,
  parseLogSemantics,
  trimSelf,
  trimStatus,
  aggregateUsage,
} from '../src/host/newapi.ts'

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

function permissionOf(result: PatCheckResult, scope: string) {
  const item = result.find((entry) => entry.scope === scope)
  if (item === undefined) throw new Error('missing permission ' + scope)
  return item
}

const NOW_MS = Date.parse('2026-12-29T12:00:00Z')

describe('trimStatus', () => {
  it('reads USD, CNY, tokens and custom currency settings', () => {
    expect(
      trimStatus({
        success: true,
        data: {
          quota_per_unit: 500000,
          quota_display_type: 'USD',
          usd_exchange_rate: 7.3,
        },
      }),
    ).toEqual({
      currency: { kind: 'currency', symbol: '$', exchangeRate: 1, quotaPerUnit: 500000 },
      logMaxRangeDays: 365,
      dataExportEnabled: true,
    })

    expect(
      trimStatus({
        success: true,
        data: {
          quota_per_unit: 500000,
          quota_display_type: 'CNY',
          usd_exchange_rate: 7.3,
        },
      }),
    ).toEqual({
      currency: { kind: 'currency', symbol: '¥', exchangeRate: 7.3, quotaPerUnit: 500000 },
      logMaxRangeDays: 365,
      dataExportEnabled: true,
    })

    expect(
      trimStatus({
        success: true,
        data: {
          quota_per_unit: 400000,
          quota_display_type: 'TOKENS',
        },
      }),
    ).toEqual({
      currency: { kind: 'tokens', symbol: null, exchangeRate: 1, quotaPerUnit: 400000 },
      logMaxRangeDays: 365,
      dataExportEnabled: true,
    })

    expect(
      trimStatus({
        success: true,
        data: {
          quota_per_unit: 500000,
          quota_display_type: 'CUSTOM',
          custom_currency_exchange_rate: 0.5,
          custom_currency_symbol: '¤',
        },
      }),
    ).toEqual({
      currency: { kind: 'custom', symbol: '¤', exchangeRate: 0.5, quotaPerUnit: 500000 },
      logMaxRangeDays: 365,
      dataExportEnabled: true,
    })
  })

  it('handles missing fields, unused custom fields and unknown display types', () => {
    expect(trimStatus({ success: true, data: {} })).toEqual({
      currency: DEFAULT_CURRENCY,
      logMaxRangeDays: 365,
      dataExportEnabled: true,
    })
    expect(() => trimStatus({ success: false, message: 'maintenance' })).toThrow('maintenance')
    expect(() => trimStatus('nope')).toThrow('站点状态响应')
    expect(
      trimStatus({
        success: true,
        data: {
          quota_display_type: 'USD',
          custom_currency_symbol: '',
          custom_currency_exchange_rate: 0,
        },
      }).currency,
    ).toEqual(DEFAULT_CURRENCY)
    expect(
      trimStatus({
        success: true,
        data: {
          quota_display_type: 'CUSTOM',
          custom_currency_symbol: '',
          custom_currency_exchange_rate: 0,
        },
      }).currency,
    ).toEqual({ kind: 'custom', symbol: '¤', exchangeRate: 1, quotaPerUnit: 500_000 })
    expect(() => trimStatus({ success: true, data: { quota_display_type: 'UNKNOWN' } })).toThrow(
      'quota_display_type',
    )
  })
})

describe('trimSelf', () => {
  it('converts quota and used quota into USD amounts', () => {
    expect(
      trimSelf(
        {
          success: true,
          data: {
            username: 'alice',
            display_name: 'Alice',
            group: 'default',
            quota: 1_000_000,
            used_quota: 250_000,
            request_count: 7,
          },
        },
        500_000,
      ),
    ).toEqual({
      username: 'alice',
      displayName: 'Alice',
      group: 'default',
      remainingUsd: 2,
      usedUsd: 0.5,
      requestCount: 7,
    })
  })

  it('keeps null for optional profile fields and rejects malformed balance rows', () => {
    expect(
      trimSelf(
        {
          success: true,
          data: { username: 'bob', quota: 0, used_quota: 0, request_count: 0 },
        },
        500_000,
      ),
    ).toMatchObject({ username: 'bob', displayName: null, group: null, requestCount: 0 })
    expect(() => trimSelf({ success: true, data: null }, 500_000)).toThrow('data')
    expect(
      trimSelf(
        {
          success: true,
          data: { username: 'bob', quota: -1_200, used_quota: 0, request_count: 0 },
        },
        500_000,
      ).remainingUsd,
    ).toBeCloseTo(-0.0024)
    expect(() =>
      trimSelf(
        { success: true, data: { username: 'bob', quota: '1', used_quota: 0, request_count: 0 } },
        500_000,
      ),
    ).toThrow('quota')
    expect(() => trimSelf({ success: false, message: 'token expired' }, 500_000)).toThrow(
      'token expired',
    )
  })
})

describe('parseQuotaData', () => {
  const validRow = {
    created_at: 1_798_500_000,
    model_name: 'gpt-5',
    count: 2,
    quota: 250_000,
    token_used: 1200,
    cache_read_tokens: 100,
    cache_creation_tokens: 50,
  }

  it('parses hourly rows with cache and quota fields', () => {
    expect(parseQuotaData({ success: true, data: [validRow] })).toEqual([
      {
        createdAt: 1_798_500_000,
        model: 'gpt-5',
        calls: 2,
        quota: 250_000,
        tokens: 1200,
        cacheRead: 100,
        cacheWrite: 50,
      },
    ])
    expect(parseQuotaData({ success: true, data: [] })).toEqual([])
  })

  it('rejects missing data and malformed rows', () => {
    expect(() => parseQuotaData({ success: true })).toThrow('data')
    expect(() => parseQuotaData({ success: false, message: 'data export disabled' })).toThrow(
      'data export disabled',
    )
    expect(() => parseQuotaData({ success: true, data: [null] })).toThrow('用量响应.data.0')
    expect(() =>
      parseQuotaData({ success: true, data: [{ ...validRow, token_used: 'ten' }] }),
    ).toThrow('token_used')
    expect(() => parseQuotaData({ success: true, data: [{ ...validRow, quota: -1 }] })).toThrow(
      'quota',
    )
    expect(() => parseQuotaData({ success: true, data: [{ ...validRow, created_at: 0 }] })).toThrow(
      'created_at',
    )
  })
})

function aggregateRow(overrides: Record<string, number | string> = {}) {
  return {
    createdAt: 1_798_500_000,
    model: 'gpt-5',
    calls: 1,
    quota: 500_000,
    tokens: 100,
    cacheRead: 10,
    cacheWrite: 5,
    ...overrides,
  }
}

describe('aggregateUsage', () => {
  it('merges hourly rows into local days and keeps zero days', () => {
    const inDay = Date.parse('2026-12-28T16:30:00Z') / 1000
    const previousDay = Date.parse('2026-12-28T15:30:00Z') / 1000
    const outOfRange = Date.parse('2026-12-26T12:00:00Z') / 1000
    const usage = aggregateUsage(
      [
        aggregateRow({ createdAt: inDay, tokens: 100, cacheRead: 30, cacheWrite: 10, calls: 2 }),
        aggregateRow({ createdAt: previousDay, tokens: 50, cacheRead: 5, cacheWrite: 0, calls: 1 }),
        aggregateRow({ createdAt: outOfRange, tokens: 999 }),
      ],
      { timeZone: 'Asia/Shanghai', nowMs: NOW_MS, quotaPerUnit: 500_000, days: 3 },
    )
    expect(usage.days.map((day) => day.time)).toEqual(['2026-12-27', '2026-12-28', '2026-12-29'])
    expect(usage.days[0]).toEqual({
      time: '2026-12-27',
      calls: 0,
      tokens: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
    })
    expect(usage.days[1]).toMatchObject({ tokens: 50, cacheRead: 5, calls: 1, cost: 1 })
    expect(usage.days[2]).toMatchObject({
      tokens: 100,
      cacheRead: 30,
      cacheWrite: 10,
      calls: 2,
      cost: 1,
    })
  })

  it('buckets by the requested time zone', () => {
    const timestamp = Date.parse('2026-12-28T16:30:00Z') / 1000
    const shanghai = aggregateUsage([aggregateRow({ createdAt: timestamp })], {
      timeZone: 'Asia/Shanghai',
      nowMs: NOW_MS,
      quotaPerUnit: 500_000,
      days: 3,
    })
    const utc = aggregateUsage([aggregateRow({ createdAt: timestamp })], {
      timeZone: 'UTC',
      nowMs: NOW_MS,
      quotaPerUnit: 500_000,
      days: 3,
    })
    expect(shanghai.days[2]).toMatchObject({ time: '2026-12-29', tokens: 100 })
    expect(utc.days[1]).toMatchObject({ time: '2026-12-28', tokens: 100 })
  })

  it('ranks models by total tokens including cached tokens and returns every used model', () => {
    const timestamp = Date.parse('2026-12-29T04:00:00Z') / 1000
    const rows = Array.from({ length: 7 }, (_, index) =>
      aggregateRow({
        createdAt: timestamp,
        model: 'model-' + String(index),
        tokens: (index + 1) * 10,
      }),
    )
    rows.push(
      aggregateRow({
        createdAt: timestamp,
        model: 'cache-heavy',
        tokens: 5,
        cacheRead: 10_000,
        cacheWrite: 2_000,
      }),
    )
    rows.push(
      aggregateRow({
        createdAt: timestamp,
        model: 'cache-only',
        tokens: 0,
        cacheRead: 300,
        cacheWrite: 0,
      }),
    )
    const usage = aggregateUsage(rows, {
      timeZone: 'Asia/Shanghai',
      nowMs: NOW_MS,
      quotaPerUnit: 500_000,
      days: 3,
    })
    expect(usage.models.map((series) => series.model)).toEqual([
      'cache-heavy',
      'cache-only',
      'model-6',
      'model-5',
      'model-4',
      'model-3',
      'model-2',
      'model-1',
      'model-0',
    ])
    expect(usage.models[0]?.days).toHaveLength(3)
    expect(usage.models[0]?.days[2]).toMatchObject({
      tokens: 12_005,
      cacheRead: 10_000,
      cacheWrite: 2_000,
    })
    expect(usage.models[1]?.days[2]).toMatchObject({ tokens: 300, cacheRead: 300 })
  })

  it('includes cache tokens for anthropic-style rows where token_used excludes them', () => {
    const timestamp = Date.parse('2026-12-29T04:00:00Z') / 1000
    const usage = aggregateUsage(
      [
        aggregateRow({
          createdAt: timestamp,
          model: 'claude-opus',
          tokens: 100,
          cacheRead: 1_000,
          cacheWrite: 200,
          calls: 2,
          quota: 500_000,
        }),
      ],
      {
        timeZone: 'Asia/Shanghai',
        nowMs: NOW_MS,
        quotaPerUnit: 500_000,
        days: 3,
        semantics: new Map([['claude-opus', 'excluded']]),
      },
    )
    expect(usage.days[2]).toMatchObject({
      tokens: 1_300,
      cacheRead: 1_000,
      cacheWrite: 200,
      calls: 2,
      cost: 1,
    })
  })

  it('keeps token_used as total for openai-style rows where cache tokens are already included', () => {
    const timestamp = Date.parse('2026-12-29T04:00:00Z') / 1000
    const usage = aggregateUsage(
      [
        aggregateRow({
          createdAt: timestamp,
          model: 'gpt-6',
          tokens: 1_200,
          cacheRead: 800,
          cacheWrite: 100,
        }),
      ],
      {
        timeZone: 'Asia/Shanghai',
        nowMs: NOW_MS,
        quotaPerUnit: 500_000,
        days: 3,
        semantics: new Map([['gpt-6', 'included']]),
      },
    )
    expect(usage.days[2]).toMatchObject({
      tokens: 1_200,
      cacheRead: 800,
      cacheWrite: 100,
    })
  })

  it('throws on an invalid time zone instead of silently falling back', () => {
    const timestamp = Date.parse('2026-12-28T16:30:00Z') / 1000
    expect(() =>
      aggregateUsage([aggregateRow({ createdAt: timestamp })], {
        timeZone: 'Not/AZone',
        nowMs: NOW_MS,
        quotaPerUnit: 500_000,
        days: 3,
      }),
    ).toThrow()
  })
})

describe('parseLogSemantics', () => {
  it('classifies anthropic logs as excluded and other logs as included', () => {
    const semantics = parseLogSemantics({
      success: true,
      data: {
        items: [
          {
            model_name: 'claude-opus',
            other: JSON.stringify({ claude: true, cache_tokens: 1_000 }),
          },
          { model_name: 'claude-sonnet', other: JSON.stringify({ usage_semantic: 'anthropic' }) },
          { model_name: 'gpt-6', other: JSON.stringify({ cache_tokens: 10 }) },
          { model_name: 'gpt-6', other: JSON.stringify({ claude: true }) },
          { model_name: '', other: '{}' },
          { model_name: 'no-other' },
        ],
      },
    })
    expect(semantics.get('claude-opus')).toBe('excluded')
    expect(semantics.get('claude-sonnet')).toBe('excluded')
    expect(semantics.get('gpt-6')).toBe('included')
    expect(semantics.has('')).toBe(false)
    expect(semantics.get('no-other')).toBe('included')
  })

  it('rejects malformed log responses', () => {
    expect(() => parseLogSemantics(null)).toThrow('用量日志响应')
    expect(() => parseLogSemantics({ success: false, message: 'nope' })).toThrow('nope')
    expect(() => parseLogSemantics({ success: true, data: {} })).toThrow('data.items')
  })
})

describe('collectSnapshot', () => {
  const okStatus = {
    success: true,
    data: {
      quota_per_unit: 500_000,
      quota_display_type: 'USD',
      log_max_range_days: 365,
      enable_data_export: true,
    },
  }
  const okSelf = {
    success: true,
    data: {
      username: 'alice',
      display_name: 'Alice',
      group: 'default',
      quota: 1_000_000,
      used_quota: 500_000,
      request_count: 7,
    },
  }
  const okData = {
    success: true,
    data: [
      {
        created_at: Date.parse('2026-12-29T04:00:00Z') / 1000,
        model_name: 'gpt-5',
        count: 2,
        quota: 250_000,
        token_used: 1200,
        cache_read_tokens: 100,
        cache_creation_tokens: 50,
      },
    ],
  }
  const okLogs = {
    success: true,
    data: {
      page: 1,
      page_size: 100,
      total: 1,
      items: [
        {
          model_name: 'claude-opus',
          prompt_tokens: 100,
          completion_tokens: 20,
          other: JSON.stringify({ claude: true, cache_tokens: 1_000 }),
        },
      ],
    },
  }

  it('reads status, account and usage with the expected endpoints and bearer header', async () => {
    const calls: Array<{ url: string; auth: string | null }> = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input)
      const headers = new Headers(init?.headers)
      calls.push({ url, auth: headers.get('authorization') })
      if (url.endsWith('/api/status')) return jsonResponse(okStatus)
      if (url.endsWith('/api/user/self')) return jsonResponse(okSelf)
      if (url.includes('/api/data/self')) return jsonResponse(okData)
      if (url.includes('/api/log/self')) return jsonResponse(okLogs)
      throw new Error('unexpected url ' + url)
    }) as typeof fetch
    const snapshot = await collectSnapshot(
      { baseUrl: 'https://newapi.example.com:10443', timeZone: 'Asia/Shanghai' },
      { resolvePat: async () => 'pat-123', fetchImpl, now: () => NOW_MS },
    )
    expect(snapshot.fetchedAt).toBe(new Date(NOW_MS).toISOString())
    expect(snapshot.currency).toMatchObject({ kind: 'currency', quotaPerUnit: 500_000 })
    expect(snapshot.balance).toMatchObject({
      ok: true,
      value: {
        username: 'alice',
        remainingUsd: 2,
        usedUsd: 1,
        requestCount: 7,
      },
    })
    expect(snapshot.usage.ok).toBe(true)
    if (!snapshot.usage.ok) throw new Error('usage should be ok')
    expect(snapshot.usage.value.days[29]).toMatchObject({ time: '2026-12-29', tokens: 1200 })
    const statusCall = calls.find((call) => call.url.endsWith('/api/status'))
    expect(statusCall).toEqual({ url: 'https://newapi.example.com:10443/api/status', auth: null })
    const selfCall = calls.find((call) => call.url.endsWith('/api/user/self'))
    expect(selfCall).toEqual({
      url: 'https://newapi.example.com:10443/api/user/self',
      auth: 'Bearer pat-123',
    })
    const nowSeconds = Math.floor(NOW_MS / 1000)
    const dataCall = calls.find((call) => call.url.includes('/api/data/self'))
    expect(dataCall?.auth).toBe('Bearer pat-123')
    expect(dataCall?.url).toBe(
      'https://newapi.example.com:10443/api/data/self?start_timestamp=' +
        String(nowSeconds - 32 * 86_400) +
        '&end_timestamp=' +
        String(nowSeconds),
    )
    const logsCall = calls.find((call) => call.url.includes('/api/log/self'))
    expect(logsCall?.auth).toBe('Bearer pat-123')
    expect(logsCall?.url).toBe(
      'https://newapi.example.com:10443/api/log/self?p=1&page_size=100&type=2&start_timestamp=' +
        String(nowSeconds - 32 * 86_400) +
        '&end_timestamp=' +
        String(nowSeconds),
    )
  })

  it('reads Codex and cached channel subscription windows', async () => {
    const calls: string[] = []
    const resetAtSeconds = Date.parse('2026-12-29T13:00:00Z') / 1000
    const updatedSeconds = Date.parse('2026-12-29T11:00:00Z') / 1000
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = urlOf(input)
      calls.push(url)
      if (url.includes('/api/channel/6/codex/usage')) {
        return jsonResponse({
          success: true,
          data: {
            plan_type: 'plus',
            rate_limit: {
              primary_window: {
                used_percent: 42,
                reset_after_seconds: 3600,
                limit_window_seconds: 18_000,
              },
              secondary_window: {
                used_percent: 10,
                reset_at: resetAtSeconds,
                limit_window_seconds: 604_800,
              },
            },
            additional_rate_limits: [
              {
                limit_name: 'codex',
                primary_window: {
                  used_percent: 5,
                  reset_after_seconds: 600,
                  limit_window_seconds: 3_600,
                },
              },
            ],
          },
        })
      }
      if (url.includes('/api/channel/')) {
        return jsonResponse({
          success: true,
          data: {
            items: [
              { id: 6, type: 57, name: 'codex-usage' },
              {
                id: 7,
                type: 61,
                name: 'opencode',
                balance_updated_time: updatedSeconds,
                balance_detail: {
                  windows: [
                    {
                      name: { 'zh-CN': '5 小时', en: '5 hours' },
                      used: 25,
                      limit: 100,
                      unit: 'credits',
                      resetAt: resetAtSeconds,
                    },
                  ],
                },
              },
              { id: 8, type: 1, name: 'cpa', balance_detail: { amount: 0, windows: [] } },
            ],
            total: 3,
          },
        })
      }
      throw new Error('unexpected url ' + url)
    }) as typeof fetch
    const result = await collectChannelQuotas(
      { baseUrl: 'https://newapi.example.com:10443', language: 'zh-CN' },
      { resolvePat: async () => 'pat-123', fetchImpl, now: () => NOW_MS },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('channel quotas should be ok')
    const cards = result.value.cards
    expect(cards.map((card) => card.name)).toEqual(['codex-usage', 'opencode'])
    const codex = cards[0]!
    expect(codex.plan).toBe('plus')
    expect(codex.windows).toEqual([
      {
        name: '5h',
        usedPercent: 42,
        used: null,
        limit: null,
        unit: null,
        resetsAt: new Date(NOW_MS + 3600 * 1000).toISOString(),
      },
      {
        name: '7d',
        usedPercent: 10,
        used: null,
        limit: null,
        unit: null,
        resetsAt: new Date(resetAtSeconds * 1000).toISOString(),
      },
      {
        name: 'codex 1h',
        usedPercent: 5,
        used: null,
        limit: null,
        unit: null,
        resetsAt: new Date(NOW_MS + 600 * 1000).toISOString(),
      },
    ])
    const cached = cards[1]!
    expect(cached.plan).toBeNull()
    expect(cached.windows).toEqual([
      {
        name: '5 小时',
        usedPercent: 25,
        used: 25,
        limit: 100,
        unit: 'credits',
        resetsAt: new Date(resetAtSeconds * 1000).toISOString(),
      },
    ])
    expect(cached.readAt).toBe(new Date(updatedSeconds * 1000).toISOString())
    expect(cached.error).toBeNull()
    expect(calls).toContain('https://newapi.example.com:10443/api/channel/?p=1&page_size=100')
    expect(calls).toContain('https://newapi.example.com:10443/api/channel/6/codex/usage')
  })

  it('reports channel scope and account permission failures', async () => {
    const cases = [
      {
        code: 'ACCESS_TOKEN_SCOPE_DENIED',
        message: 'forbidden',
        expected: '访问令牌缺少“渠道 → 查看（channel:read）”权限',
        unexpected: 'forbidden',
      },
      {
        code: 'AUTH_INSUFFICIENT_PRIVILEGE',
        message: 'Unauthorized, insufficient privileges',
        expected: 'insufficient privileges',
        unexpected: '缺少“渠道',
      },
    ] as const
    for (const item of cases) {
      const fetchImpl = (async () =>
        jsonResponse(
          { success: false, code: item.code, message: item.message },
          403,
        )) as typeof fetch
      const result = await collectChannelQuotas(
        { baseUrl: 'https://newapi.example.com:10443' },
        { resolvePat: async () => 'pat-123', fetchImpl, now: () => NOW_MS },
      )
      expect(result).toMatchObject({ ok: false, reason: 'permission' })
      if (result.ok) throw new Error('channel quotas should fail')
      expect(result.error).toContain(item.expected)
      expect(result.error).not.toContain(item.unexpected)
    }
  })

  it('keeps other channel quotas when one Codex channel fails', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = urlOf(input)
      if (url.includes('/api/channel/6/codex/usage')) {
        return jsonResponse({ success: false, message: 'upstream status: 401' })
      }
      if (url.includes('/api/channel/7/codex/usage')) {
        return jsonResponse({
          success: true,
          data: {
            plan_type: 'pro',
            rate_limit: {
              primary_window: {
                used_percent: 1,
                reset_after_seconds: 3600,
                limit_window_seconds: 604_800,
              },
            },
          },
        })
      }
      if (url.includes('/api/channel/')) {
        return jsonResponse({
          success: true,
          data: {
            items: [
              { id: 6, type: 57, name: 'codex-usage' },
              { id: 7, type: 57, name: 'codex-usage-2' },
            ],
            total: 2,
          },
        })
      }
      throw new Error('unexpected url ' + url)
    }) as typeof fetch
    const result = await collectChannelQuotas(
      { baseUrl: 'https://newapi.example.com:10443', language: 'en' },
      { resolvePat: async () => 'pat-123', fetchImpl, now: () => NOW_MS },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('channel quotas should be ok')
    const [failed, healthy] = result.value.cards
    expect(failed?.windows).toEqual([])
    expect(failed?.error).toContain('upstream status: 401')
    expect(healthy?.name).toBe('codex-usage-2')
    expect(healthy?.windows[0]).toMatchObject({ name: '7d', usedPercent: 1 })
  })

  it('reads every channel list page and reports incomplete pages', async () => {
    const pages: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = urlOf(input)
      const page = new URL(url).searchParams.get('p') ?? ''
      pages.push(page)
      if (page === '1') {
        return jsonResponse({
          success: true,
          data: {
            items: [
              {
                id: 1,
                type: 61,
                name: 'one',
                balance_detail: {
                  windows: [{ name: 'w', used: 1, limit: 2 }],
                },
              },
            ],
            total: 2,
          },
        })
      }
      return jsonResponse({
        success: true,
        data: {
          items: [
            {
              id: 2,
              type: 61,
              name: 'two',
              balance_detail: {
                windows: [{ name: 'w', used: 1, limit: 2 }],
              },
            },
          ],
          total: 2,
        },
      })
    }) as typeof fetch
    const result = await collectChannelQuotas(
      { baseUrl: 'https://newapi.example.com:10443' },
      { resolvePat: async () => 'pat-123', fetchImpl, now: () => NOW_MS },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('channel quotas should be ok')
    expect(result.value.cards.map((card) => card.name)).toEqual(['one', 'two'])
    expect(pages).toEqual(['1', '2'])
    const incompleteFetch = (async () =>
      jsonResponse({
        success: true,
        data: { items: [{ id: 1, type: 61, name: 'one' }], total: 2 },
      })) as typeof fetch
    const incomplete = await collectChannelQuotas(
      { baseUrl: 'https://newapi.example.com:10443' },
      { resolvePat: async () => 'pat-123', fetchImpl: incompleteFetch, now: () => NOW_MS },
    )
    expect(incomplete).toMatchObject({ ok: false, reason: 'error' })
    if (incomplete.ok) throw new Error('channel quotas should fail')
    expect(incomplete.error).toContain('读取不完整')
  })

  it('rejects negative cached window numbers as channel quota errors', async () => {
    const fetchImpl = (async () =>
      jsonResponse({
        success: true,
        data: {
          items: [
            {
              id: 1,
              type: 61,
              name: 'bad',
              balance_detail: {
                windows: [{ name: 'w', used: -1, limit: 10 }],
              },
            },
          ],
          total: 1,
        },
      })) as typeof fetch
    const result = await collectChannelQuotas(
      { baseUrl: 'https://newapi.example.com:10443' },
      { resolvePat: async () => 'pat-123', fetchImpl, now: () => NOW_MS },
    )
    expect(result).toMatchObject({ ok: false, reason: 'error' })
    if (result.ok) throw new Error('channel quotas should fail')
    expect(result.error).toContain('used')
  })

  it('redacts cached channel errors and selects localized window names', async () => {
    const resetAt = Date.parse('2026-12-29T13:00:00Z') / 1000
    const fetchImpl = (async () =>
      jsonResponse({
        success: true,
        data: {
          items: [
            {
              id: 7,
              type: 61,
              name: 'opencode',
              balance_detail: {
                windows: [
                  {
                    name: { 'zh-CN': '5 小时', en: '5 hours' },
                    used: 25,
                    limit: 100,
                    unit: 'credits',
                    resetAt,
                  },
                ],
                error: 'fatal pat-secret',
              },
            },
          ],
          total: 1,
        },
      })) as typeof fetch
    const result = await collectChannelQuotas(
      { baseUrl: 'https://newapi.example.com:10443', language: 'en-US' },
      { resolvePat: async () => 'pat-secret', fetchImpl, now: () => NOW_MS },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('channel quotas should be ok')
    const card = result.value.cards[0]!
    expect(card.windows[0]?.name).toBe('5 hours')
    expect(card.error).toContain('***')
    expect(card.error).not.toContain('pat-secret')
  })

  it('keeps balance and usage errors separate', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = urlOf(input)
      if (url.endsWith('/api/status')) return jsonResponse(okStatus)
      if (url.endsWith('/api/user/self')) {
        return jsonResponse({ success: false, message: 'token expired' }, 401)
      }
      if (url.includes('/api/log/self')) return jsonResponse(okLogs)
      return jsonResponse(okData)
    }) as typeof fetch
    const snapshot = await collectSnapshot(
      { baseUrl: 'https://newapi.example.com:10443', timeZone: 'UTC' },
      { resolvePat: async () => 'pat-123', fetchImpl, now: () => NOW_MS },
    )
    expect(snapshot.balance.ok).toBe(false)
    if (snapshot.balance.ok) throw new Error('balance should fail')
    expect(snapshot.balance.error).toContain('token expired')
    expect(snapshot.usage.ok).toBe(true)
  })

  it('uses log semantics so anthropic cache tokens add to the total', async () => {
    const data = {
      success: true,
      data: [
        {
          created_at: Date.parse('2026-12-29T04:00:00Z') / 1000,
          model_name: 'claude-opus',
          count: 2,
          quota: 500_000,
          token_used: 100,
          cache_read_tokens: 1_000,
          cache_creation_tokens: 200,
        },
      ],
    }
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = urlOf(input)
      if (url.endsWith('/api/status')) return jsonResponse(okStatus)
      if (url.endsWith('/api/user/self')) return jsonResponse(okSelf)
      if (url.includes('/api/data/self')) return jsonResponse(data)
      return jsonResponse(okLogs)
    }) as typeof fetch
    const snapshot = await collectSnapshot(
      { baseUrl: 'https://newapi.example.com:10443', timeZone: 'Asia/Shanghai' },
      { resolvePat: async () => 'pat-123', fetchImpl, now: () => NOW_MS },
    )
    expect(snapshot.usage.ok).toBe(true)
    if (!snapshot.usage.ok) throw new Error('usage should be ok')
    expect(snapshot.usage.value.days[29]).toMatchObject({
      time: '2026-12-29',
      tokens: 1_300,
      cacheRead: 1_000,
      cacheWrite: 200,
    })
    expect(snapshot.usage.value.models.map((series) => series.model)).toEqual(['claude-opus'])
  })

  it('still returns usage when the semantic log sample fails', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = urlOf(input)
      if (url.endsWith('/api/status')) return jsonResponse(okStatus)
      if (url.endsWith('/api/user/self')) return jsonResponse(okSelf)
      if (url.includes('/api/data/self')) return jsonResponse(okData)
      return jsonResponse({ success: false, message: 'log disabled' }, 403)
    }) as typeof fetch
    const snapshot = await collectSnapshot(
      { baseUrl: 'https://newapi.example.com:10443', timeZone: 'Asia/Shanghai' },
      { resolvePat: async () => 'pat-123', fetchImpl, now: () => NOW_MS },
    )
    expect(snapshot.usage.ok).toBe(true)
    if (!snapshot.usage.ok) throw new Error('usage should be ok')
    expect(snapshot.usage.value.days[29]).toMatchObject({ time: '2026-12-29', tokens: 1200 })
  })

  it('reports a missing PAT without calling the site', async () => {
    let called = false
    const fetchImpl = (async () => {
      called = true
      throw new Error('should not fetch')
    }) as typeof fetch
    const snapshot = await collectSnapshot(
      { baseUrl: 'https://newapi.example.com:10443', timeZone: 'UTC' },
      {
        resolvePat: async () => {
          throw new Error('未配置访问令牌')
        },
        fetchImpl,
        now: () => NOW_MS,
      },
    )
    expect(called).toBe(false)
    expect(snapshot.balance.ok).toBe(false)
    expect(snapshot.usage.ok).toBe(false)
    if (snapshot.balance.ok || snapshot.usage.ok) throw new Error('both should fail')
    expect(snapshot.balance.error).toContain('未配置访问令牌')
    expect(snapshot.usage.error).toContain('未配置访问令牌')
    expect(snapshot.currency).toEqual(DEFAULT_CURRENCY)
  })

  it('reports a status failure on both sections', async () => {
    const fetchImpl = (async () =>
      jsonResponse({ success: false, message: 'maintenance' }, 503)) as typeof fetch
    const snapshot = await collectSnapshot(
      { baseUrl: 'https://newapi.example.com:10443', timeZone: 'UTC' },
      { resolvePat: async () => 'pat-123', fetchImpl, now: () => NOW_MS },
    )
    expect(snapshot.balance.ok).toBe(false)
    expect(snapshot.usage.ok).toBe(false)
    if (snapshot.balance.ok || snapshot.usage.ok) throw new Error('both should fail')
    expect(snapshot.balance.error).toContain('maintenance')
    expect(snapshot.usage.error).toContain('maintenance')
    expect(snapshot.currency).toEqual(DEFAULT_CURRENCY)
  })
  // 边界与失败路径直接归在 collectSnapshot 下，避免同一行为分散在多个 describe。
  const statusOk = {
    success: true,
    data: {
      quota_per_unit: 500_000,
      quota_display_type: 'USD',
      log_max_range_days: 365,
      enable_data_export: true,
    },
  }
  const selfOk = {
    success: true,
    data: { username: 'alice', quota: 1, used_quota: 0, request_count: 1 },
  }
  const dataOk = { success: true, data: [] }
  const logsOk = { success: true, data: { items: [] } }

  it('redacts the access token from upstream error messages', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = urlOf(input)
      if (url.endsWith('/api/status')) return jsonResponse(statusOk)
      if (url.endsWith('/api/user/self')) {
        return jsonResponse({ success: false, message: 'bad token pat-secret' }, 401)
      }
      if (url.includes('/api/data/self')) return jsonResponse(dataOk)
      return jsonResponse(logsOk)
    }) as typeof fetch
    const snapshot = await collectSnapshot(
      { baseUrl: 'https://newapi.example.com:10443', timeZone: 'UTC' },
      { resolvePat: async () => 'pat-secret', fetchImpl, now: () => NOW_MS },
    )
    expect(snapshot.balance.ok).toBe(false)
    if (snapshot.balance.ok) throw new Error('balance should fail')
    expect(snapshot.balance.error).toContain('***')
    expect(snapshot.balance.error).not.toContain('pat-secret')
    expect(snapshot.usage.ok).toBe(true)
  })

  it('reports usage unavailable when data export is disabled but keeps balance', async () => {
    let usageRequested = false
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = urlOf(input)
      if (url.endsWith('/api/status')) {
        return jsonResponse({ ...statusOk, data: { ...statusOk.data, enable_data_export: false } })
      }
      if (url.endsWith('/api/user/self')) return jsonResponse(selfOk)
      usageRequested = true
      return jsonResponse(dataOk)
    }) as typeof fetch
    const snapshot = await collectSnapshot(
      { baseUrl: 'https://newapi.example.com:10443', timeZone: 'UTC' },
      { resolvePat: async () => 'pat-123', fetchImpl, now: () => NOW_MS },
    )
    expect(usageRequested).toBe(false)
    expect(snapshot.balance.ok).toBe(true)
    expect(snapshot.usage.ok).toBe(false)
    if (snapshot.usage.ok) throw new Error('usage should fail')
    expect(snapshot.usage.error).toContain('enable_data_export')
  })

  it('caps the requested time span to the configured log range', async () => {
    const urls: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = urlOf(input)
      urls.push(url)
      if (url.endsWith('/api/status')) {
        return jsonResponse({ ...statusOk, data: { ...statusOk.data, log_max_range_days: 30 } })
      }
      if (url.endsWith('/api/user/self')) return jsonResponse(selfOk)
      if (url.includes('/api/data/self')) return jsonResponse(dataOk)
      return jsonResponse(logsOk)
    }) as typeof fetch
    const snapshot = await collectSnapshot(
      { baseUrl: 'https://newapi.example.com:10443', timeZone: 'UTC' },
      { resolvePat: async () => 'pat-123', fetchImpl, now: () => NOW_MS },
    )
    expect(snapshot.usage.ok).toBe(true)
    const nowSeconds = Math.floor(NOW_MS / 1000)
    const expectedStart = String(nowSeconds - 30 * 86_400)
    const dataUrl = urls.find((url) => url.includes('/api/data/self'))
    const logsUrl = urls.find((url) => url.includes('/api/log/self'))
    expect(dataUrl).toContain('start_timestamp=' + expectedStart)
    expect(logsUrl).toContain('start_timestamp=' + expectedStart)
  })

  it('reports a timeout while reading the response body as a timeout, not invalid JSON', async () => {
    const fetchImpl = (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          },
        }),
        { status: 200 },
      )) as typeof fetch
    const snapshot = await collectSnapshot(
      { baseUrl: 'https://newapi.example.com:10443', timeZone: 'UTC' },
      { resolvePat: async () => 'pat-123', fetchImpl, now: () => NOW_MS },
    )
    expect(snapshot.balance.ok).toBe(false)
    expect(snapshot.usage.ok).toBe(false)
    if (snapshot.balance.ok || snapshot.usage.ok) throw new Error('both should fail')
    expect(snapshot.balance.error).toContain('请求超时')
    expect(snapshot.usage.error).toContain('请求超时')
  })
})

describe('checkPatPermissions', () => {
  const selfOk = {
    success: true,
    data: { username: 'alice', quota: 1, used_quota: 0, request_count: 0 },
  }
  const dataOk = { success: true, data: [] }
  const channelsOk = { success: true, data: { items: [], total: 0 } }

  it('checks required and optional permissions with the supplied token', async () => {
    const calls: Array<{ url: string; auth: string | null }> = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input)
      calls.push({ url, auth: new Headers(init?.headers).get('authorization') })
      if (url.endsWith('/api/user/self')) return jsonResponse(selfOk)
      if (url.includes('/api/data/self')) return jsonResponse(dataOk)
      if (url.includes('/api/channel/')) return jsonResponse(channelsOk)
      throw new Error('unexpected url ' + url)
    }) as typeof fetch
    const result = await checkPatPermissions(
      'https://newapi.example.com:10443',
      'pat-123',
      fetchImpl,
      () => NOW_MS,
    )
    expect(result).toEqual([
      {
        scope: 'profile:read',
        required: true,
        result: { ok: true },
      },
      {
        scope: 'usage:read',
        required: true,
        result: { ok: true },
      },
      {
        scope: 'channel:read',
        required: false,
        result: { ok: true },
      },
    ])
    expect(calls).toHaveLength(3)
    for (const call of calls) expect(call.auth).toBe('Bearer pat-123')
    const dataCall = calls.find((call) => call.url.includes('/api/data/self'))
    if (dataCall === undefined) throw new Error('usage probe was not called')
    const dataUrl = new URL(dataCall.url)
    const end = Number(dataUrl.searchParams.get('end_timestamp'))
    const start = Number(dataUrl.searchParams.get('start_timestamp'))
    expect(end).toBe(Math.floor(NOW_MS / 1000))
    expect(start).toBe(end - 3600)
  })

  it('reports missing usage:read without leaking the token', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = urlOf(input)
      if (url.endsWith('/api/user/self')) return jsonResponse(selfOk)
      if (url.includes('/api/channel/')) return jsonResponse(channelsOk)
      return jsonResponse(
        {
          success: false,
          code: 'ACCESS_TOKEN_SCOPE_DENIED',
          message: 'forbidden pat-secret',
        },
        403,
      )
    }) as typeof fetch
    const result = await checkPatPermissions(
      'https://newapi.example.com:10443',
      'pat-secret',
      fetchImpl,
      () => NOW_MS,
    )
    expect(permissionOf(result, 'profile:read').result).toEqual({ ok: true })
    const usage = permissionOf(result, 'usage:read')
    expect(usage.required).toBe(true)
    if (usage.result.ok) throw new Error('usage should fail')
    expect(usage.result.error).toContain('用量 → 查看（usage:read）')
    expect(usage.result.error).not.toContain('pat-secret')
  })

  it('reports missing profile:read, invalid tokens and usage together', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = urlOf(input)
      if (url.endsWith('/api/user/self')) {
        return jsonResponse(
          {
            success: false,
            code: 'ACCESS_TOKEN_SCOPE_DENIED',
            message: 'missing profile scope',
          },
          403,
        )
      }
      if (url.includes('/api/channel/')) return jsonResponse(channelsOk)
      return jsonResponse(dataOk)
    }) as typeof fetch
    const profileOnly = await checkPatPermissions(
      'https://newapi.example.com:10443',
      'pat-secret',
      fetchImpl,
      () => NOW_MS,
    )
    const profile = permissionOf(profileOnly, 'profile:read')
    expect(profile.result.ok).toBe(false)
    if (profile.result.ok) throw new Error('profile should fail')
    expect(profile.result.error).toContain('个人资料 → 查看（profile:read）')
    expect(permissionOf(profileOnly, 'usage:read').result).toEqual({ ok: true })

    const invalidFetch = (async () =>
      jsonResponse(
        { success: false, message: 'User has been banned pat-secret' },
        401,
      )) as typeof fetch
    const invalid = await checkPatPermissions(
      'https://newapi.example.com:10443',
      'pat-secret',
      invalidFetch,
      () => NOW_MS,
    )
    const invalidProfile = permissionOf(invalid, 'profile:read')
    const invalidUsage = permissionOf(invalid, 'usage:read')
    const invalidChannel = permissionOf(invalid, 'channel:read')
    expect(invalidProfile.result.ok).toBe(false)
    expect(invalidUsage.result.ok).toBe(false)
    expect(invalidChannel.required).toBe(false)
    expect(invalidChannel.result.ok).toBe(false)
    if (invalidProfile.result.ok || invalidUsage.result.ok) throw new Error('both should fail')
    expect(invalidProfile.result.error).toContain('访问令牌未通过认证')
    expect(invalidProfile.result.error).toContain('User has been banned')
    expect(invalidUsage.result.error).toContain('User has been banned')
    expect(invalidProfile.result.error).not.toContain('pat-secret')
  })

  it('reports optional channel permission failures without mislabeling account denials', async () => {
    const cases = [
      {
        code: 'ACCESS_TOKEN_SCOPE_DENIED',
        message: 'forbidden channel scope',
        expected: '渠道 → 查看（channel:read）',
        unexpected: 'forbidden channel scope',
      },
      {
        code: 'AUTH_INSUFFICIENT_PRIVILEGE',
        message: 'Unauthorized, insufficient privileges',
        expected: 'insufficient privileges',
        unexpected: '缺少“渠道',
      },
    ] as const
    for (const item of cases) {
      const fetchImpl = (async (input: RequestInfo | URL) => {
        const url = urlOf(input)
        if (url.endsWith('/api/user/self')) return jsonResponse(selfOk)
        if (url.includes('/api/data/self')) return jsonResponse(dataOk)
        return jsonResponse({ success: false, code: item.code, message: item.message }, 403)
      }) as typeof fetch
      const result = await checkPatPermissions(
        'https://newapi.example.com:10443',
        'pat-123',
        fetchImpl,
        () => NOW_MS,
      )
      expect(permissionOf(result, 'profile:read').result).toEqual({ ok: true })
      expect(permissionOf(result, 'usage:read').result).toEqual({ ok: true })
      const channel = permissionOf(result, 'channel:read')
      expect(channel.required).toBe(false)
      expect(channel.result.ok).toBe(false)
      if (channel.result.ok) throw new Error('channel should fail')
      expect(channel.result.error).toContain(item.expected)
      expect(channel.result.error).not.toContain(item.unexpected)
    }
  })
})
