import { describe, expect, it } from 'vitest'
import type { MagpieSnapshot } from '../src/shared.ts'
import { parseSnapshot } from '../src/client/parse.ts'

const snapshot: MagpieSnapshot = {
  fetchedAt: '2026-12-06T12:00:00.000Z',
  quotas: {
    cards: [
      {
        provider: 'codex',
        name: 'ChatGPT',
        plan: 'pro',
        account: 'a***@example.com',
        kind: 'subscription',
        windows: [
          {
            name: '7 days',
            remaining: 97,
            resetsAt: null,
            display: null,
            unlimited: false,
            text: false,
          },
        ],
        balance: null,
        error: null,
        readAt: null,
      },
    ],
  },
  quotaError: null,
  usage: {
    days: [
      {
        time: '2026-12-06T00:00:00+08:00',
        calls: 1,
        input: 10,
        output: 2,
        cacheRead: 100,
        cacheWrite: 5,
        reasoning: 1,
        cost: 0.5,
      },
    ],
    providers: [
      {
        provider: 'ds',
        name: 'DS',
        days: [
          {
            time: '2026-12-06T00:00:00+08:00',
            calls: 1,
            input: 4,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            reasoning: 0,
            cost: 0.1,
          },
        ],
      },
    ],
    providerError: null,
  },
  usageError: null,
}

describe('parseSnapshot', () => {
  it('accepts the Host snapshot', () => {
    expect(parseSnapshot(snapshot)).toEqual(snapshot)
  })

  it('accepts a snapshot with both halves missing', () => {
    const missing: MagpieSnapshot = {
      fetchedAt: snapshot.fetchedAt,
      quotas: null,
      quotaError: 'offline',
      usage: null,
      usageError: 'offline',
    }
    expect(parseSnapshot(missing)).toEqual(missing)
  })

  it('rejects malformed payloads', () => {
    expect(() => parseSnapshot(null)).toThrow()
    expect(() => parseSnapshot({ ...snapshot, fetchedAt: 1 })).toThrow()
    expect(() => parseSnapshot({ ...snapshot, quotas: { cards: 'x' } })).toThrow()
    expect(() =>
      parseSnapshot({
        ...snapshot,
        usage: { ...snapshot.usage!, days: [{ ...snapshot.usage!.days[0], input: 'ten' }] },
      }),
    ).toThrow()
    expect(() =>
      parseSnapshot({
        ...snapshot,
        usage: { ...snapshot.usage!, providers: 'bad' },
      }),
    ).toThrow('providers')
  })
})
