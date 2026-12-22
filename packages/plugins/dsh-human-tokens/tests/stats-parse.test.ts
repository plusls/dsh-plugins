import { describe, expect, it } from 'vitest'
import { parseStatsResponse } from '../src/client/stats-parse.ts'
import type { StatsResponse } from '../src/host/stats.ts'

function validStats(): StatsResponse {
  return {
    day: '2026-12-21',
    timeZone: 'UTC',
    today: {
      readHuks: 0,
      rereadHuks: 0,
      typedHuks: 0,
      firstReadMs: 0,
      rereadMs: 0,
      typingMs: 0,
      revisits: 0,
      switches: 0,
    },
    total: {
      readHuks: 0,
      rereadHuks: 0,
      typedHuks: 0,
      firstReadMs: 0,
      rereadMs: 0,
      typingMs: 0,
      revisits: 0,
      switches: 0,
    },
    producedHuks: 0,
    producedMessages: 0,
    producedComplete: true,
    days: [],
    slots: [],
    sessions: [],
  }
}

describe('parseStatsResponse', () => {
  it('accepts a complete response', () => {
    expect(parseStatsResponse({ stats: validStats() })).toEqual(validStats())
  })

  it('rejects missing or malformed fields', () => {
    expect(() => parseStatsResponse({})).toThrow()
    expect(() => parseStatsResponse({ stats: { ...validStats(), days: null } })).toThrow()
    expect(() => parseStatsResponse({ stats: { ...validStats(), producedComplete: 1 } })).toThrow()
    expect(() =>
      parseStatsResponse({
        stats: { ...validStats(), today: { ...validStats().today, readHuks: 'x' } },
      }),
    ).toThrow()
    expect(() =>
      parseStatsResponse({
        stats: {
          ...validStats(),
          sessions: [
            { sessionId: '', readHuks: 0, lastAt: 0, producedHuks: 0, producedMessages: 0 },
          ],
        },
      }),
    ).toThrow()
  })
})
