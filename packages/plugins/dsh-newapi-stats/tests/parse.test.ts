import { describe, expect, it } from 'vitest'
import {
  errorMessageOf,
  parsePatCheckResult,
  parsePatSaveResponse,
  parsePatStatus,
  parseSnapshot,
} from '../src/client/parse.ts'

const day = {
  time: '2026-12-29',
  calls: 1,
  tokens: 100,
  cacheRead: 10,
  cacheWrite: 5,
  cost: 0.25,
}

const balance = {
  username: 'alice',
  displayName: 'Alice',
  group: 'default',
  remainingUsd: 2,
  usedUsd: 1,
  requestCount: 7,
}

const snapshot = {
  fetchedAt: '2026-12-29T12:00:00.000Z',
  currency: { kind: 'currency', symbol: '$', exchangeRate: 1, quotaPerUnit: 500_000 },
  balance: { ok: true, value: balance },
  usage: { ok: true, value: { days: [day], models: [{ model: 'gpt-5', days: [day] }] } },
}

describe('parseSnapshot', () => {
  it('accepts a complete snapshot and keeps error states', () => {
    expect(parseSnapshot(snapshot)).toMatchObject({
      fetchedAt: snapshot.fetchedAt,
      currency: { quotaPerUnit: 500_000 },
      balance: { ok: true, value: { username: 'alice', requestCount: 7 } },
      usage: { ok: true, value: { days: [{ time: '2026-12-29' }] } },
    })
    expect(
      parseSnapshot({
        ...snapshot,
        balance: { ok: false, error: 'token expired' },
        usage: { ok: false, error: 'token expired' },
      }),
    ).toMatchObject({
      balance: { ok: false, error: 'token expired' },
      usage: { ok: false, error: 'token expired' },
    })
  })

  it('rejects malformed responses with the failing field path', () => {
    expect(() => parseSnapshot(null)).toThrow('快照')
    expect(() =>
      parseSnapshot({ ...snapshot, currency: { ...snapshot.currency, kind: 'bad' } }),
    ).toThrow('currency.kind')
    expect(() =>
      parseSnapshot({ ...snapshot, usage: { ok: true, value: { days: 'nope', models: [] } } }),
    ).toThrow('usage.value.days')
    expect(() =>
      parseSnapshot({
        ...snapshot,
        balance: { ok: true, value: { ...balance, remainingUsd: '2' } },
      }),
    ).toThrow('balance.value.remainingUsd')
  })
})

describe('PAT status parsing', () => {
  it('parses status and save responses', () => {
    expect(parsePatStatus({ configured: true, masked: 'pat-***', writable: true })).toEqual({
      configured: true,
      masked: 'pat-***',
      writable: true,
    })
    expect(parsePatStatus({ configured: false, masked: null, writable: true })).toEqual({
      configured: false,
      masked: null,
      writable: true,
    })
    expect(
      parsePatSaveResponse({
        pat: { configured: true, masked: null, writable: true },
        baseUrl: 'https://newapi.example.com',
        permissions: [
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
            scope: 'extra:read',
            required: false,
            result: { ok: false, error: '缺少 extra:read' },
          },
        ],
      }),
    ).toEqual({
      pat: { configured: true, masked: null, writable: true },
      baseUrl: 'https://newapi.example.com',
      permissions: [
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
          scope: 'extra:read',
          required: false,
          result: { ok: false, error: '缺少 extra:read' },
        },
      ],
    })
    expect(() => parsePatStatus({ configured: true })).toThrow('masked')
  })

  it('parses permission check results', () => {
    expect(
      parsePatCheckResult([
        {
          scope: 'profile:read',
          required: true,
          result: { ok: true },
        },
        {
          scope: 'extra:read',
          required: false,
          result: { ok: false, error: '缺少额外权限' },
        },
      ]),
    ).toEqual([
      {
        scope: 'profile:read',
        required: true,
        result: { ok: true },
      },
      {
        scope: 'extra:read',
        required: false,
        result: { ok: false, error: '缺少额外权限' },
      },
    ])
    expect(() => parsePatCheckResult([{ scope: 'usage:read', result: { ok: true } }])).toThrow(
      'required',
    )
    expect(() => parsePatCheckResult({ profile: { ok: true } })).toThrow()
  })

  it('extracts error messages from error responses', () => {
    expect(errorMessageOf({ error: 'bad request' })).toBe('bad request')
    expect(errorMessageOf({ error: '' })).toBeNull()
    expect(errorMessageOf(null)).toBeNull()
    expect(errorMessageOf({ error: 1 })).toBeNull()
  })
})
