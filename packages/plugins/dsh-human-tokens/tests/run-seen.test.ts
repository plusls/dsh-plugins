import { describe, expect, it } from 'vitest'
import { RUN_SEEN_TTL_MS, RunSeenCache } from '../src/host/run-seen.ts'
import type { IngestBlock } from '../src/host/records.ts'

function block(runId: string): IngestBlock {
  return {
    message: 'm1',
    blockIndex: 0,
    sessionId: 's1',
    runId,
    huks: 10,
    minTop: 0,
    maxBottom: 1,
    exposedMs: 0,
    weightedActiveMs: 0,
  }
}

describe('RunSeenCache', () => {
  it('tracks remembered run ids per block', () => {
    const cache = new RunSeenCache()
    const first = block('r1')
    const other = { ...first, sessionId: 's2' }
    expect(cache.hasSeen(first, 'r1', 0)).toBe(false)
    cache.remember(first, ['r1'], 0)
    expect(cache.hasSeen(first, 'r1', 1000)).toBe(true)
    expect(cache.hasSeen(first, 'r2', 1000)).toBe(false)
    expect(cache.hasSeen(other, 'r1', 1000)).toBe(false)
  })

  it('expires run ids one hour after their last observation', () => {
    const cache = new RunSeenCache()
    const first = block('r1')
    cache.remember(first, ['r1'], 0)
    expect(cache.hasSeen(first, 'r1', RUN_SEEN_TTL_MS - 1)).toBe(true)
    cache.remember(first, ['r1'], RUN_SEEN_TTL_MS - 1)
    expect(cache.hasSeen(first, 'r1', RUN_SEEN_TTL_MS + 1000)).toBe(true)
    expect(cache.hasSeen(first, 'r1', RUN_SEEN_TTL_MS * 2)).toBe(false)
  })
})
