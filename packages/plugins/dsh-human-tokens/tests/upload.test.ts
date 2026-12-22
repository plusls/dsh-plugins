import { describe, expect, it } from 'vitest'
import type { PendingReading } from '../src/client/reader.ts'
import {
  buildBody,
  createUploader,
  isEmptyReading,
  TYPED_EVENT_MS,
  UploadError,
  type IngestBody,
} from '../src/client/upload.ts'
import { MAX_BLOCKS_PER_BUCKET, MAX_BUCKETS_PER_BATCH } from '../src/limits.ts'
import { parseIngest } from '../src/host/records.ts'
import type { StatsResponse } from '../src/host/stats.ts'

const BUCKET = 300_000
const NOW = Date.UTC(2026, 11, 21, 10, 0, 0)

const EMPTY_DAY = {
  readHuks: 0,
  rereadHuks: 0,
  typedHuks: 0,
  firstReadMs: 0,
  rereadMs: 0,
  typingMs: 0,
  revisits: 0,
  switches: 0,
}

function emptyStats(): StatsResponse {
  return {
    day: '2026-12-21',
    timeZone: 'UTC',
    today: EMPTY_DAY,
    total: EMPTY_DAY,
    producedHuks: 0,
    producedMessages: 0,
    producedComplete: true,
    days: [],
    slots: [],
    sessions: [],
  }
}

function reading(over: Partial<PendingReading> = {}): PendingReading {
  return {
    buckets: [
      {
        bucketStartMs: BUCKET,
        blocks: [
          {
            key: 'internal-key',
            message: 'm1',
            blockIndex: 0,
            sessionId: 's1',
            runId: 'r1',
            huks: 4,
            minTop: 0,
            maxBottom: 1,
            exposedMs: 500,
            weightedActiveMs: 500,
          },
        ],
        switches: 0,
      },
    ],
    viewedSessions: [{ sessionId: 's1', lastViewedAt: 1000 }],
    ...over,
  }
}

describe('buildBody', () => {
  it('merges reader buckets and typed increments and strips internal keys', () => {
    const body = buildBody('b1', reading(), [
      { bucketStartMs: BUCKET, typedHuks: 3, typingMs: 500 },
    ])
    expect(body.batchId).toBe('b1')
    expect(body.buckets).toHaveLength(1)
    expect(body.buckets[0]).toMatchObject({
      bucketStartMs: BUCKET,
      typedHuks: 3,
      typingMs: 500,
    })
    expect(body.buckets[0]?.blocks[0]).toMatchObject({
      runId: 'r1',
      exposedMs: 500,
      weightedActiveMs: 500,
    })
    expect(body.buckets[0]?.blocks[0]).not.toHaveProperty('key')
    expect(body.buckets[0]?.blocks[0]?.message).toBe('m1')
    expect(body.viewedSessions).toEqual([{ sessionId: 's1', lastViewedAt: 1000 }])
  })

  it('sorts buckets by start time, detects empty readings and round-trips through Host validation', () => {
    const second = {
      bucketStartMs: NOW,
      blocks: [],
      switches: 0,
    }
    const first = { ...second, bucketStartMs: NOW - BUCKET }
    const body = buildBody('b2', { buckets: [second, first], viewedSessions: [] }, [])
    expect(body.buckets.map((bucket) => bucket.bucketStartMs)).toEqual([NOW - BUCKET, NOW])
    expect(parseIngest(body, NOW + 60_000).buckets).toHaveLength(2)
    expect(isEmptyReading({ buckets: [], viewedSessions: [] }, [])).toBe(true)
    expect(
      isEmptyReading({ buckets: [], viewedSessions: [{ sessionId: 's', lastViewedAt: 1 }] }, []),
    ).toBe(false)
  })
})

describe('createUploader', () => {
  it('sends, commits and retries the same batch on failure', async () => {
    let pending = reading()
    const sent: IngestBody[] = []
    let fail = true
    const committed: PendingReading[] = []
    const statsSeen: StatsResponse[] = []
    const failures: number[] = []
    const uploader = createUploader({
      takePending: () => pending,
      commit: (taken) => {
        committed.push(taken)
        pending = { buckets: [], viewedSessions: [] }
      },
      onStats: (stats) => statsSeen.push(stats),
      onFailure: () => failures.push(1),
      send: async (body) => {
        sent.push(body)
        if (fail) {
          fail = false
          throw new Error('network')
        }
        return emptyStats()
      },
    })
    await uploader.flush()
    expect(committed).toHaveLength(0)
    expect(failures).toHaveLength(1)
    await uploader.flush()
    expect(sent).toHaveLength(2)
    expect(sent[0]?.batchId).toBe(sent[1]?.batchId)
    expect(committed).toHaveLength(1)
    expect(statsSeen).toEqual([emptyStats()])
  })

  it('drops a rejected batch and does not retry it', async () => {
    let pending = reading()
    const committed: PendingReading[] = []
    const uploader = createUploader({
      takePending: () => pending,
      commit: (taken) => {
        committed.push(taken)
        pending = { buckets: [], viewedSessions: [] }
      },
      onStats: () => {},
      onFailure: () => {},
      send: async () => {
        throw new UploadError(400)
      },
    })
    await uploader.flush()
    expect(committed).toHaveLength(1)
    await uploader.flush()
    expect(committed).toHaveLength(1)
  })

  it('aggregates typed huks and counts each 500ms typing slice once', async () => {
    let current = new Date(1000)
    const bodies: IngestBody[] = []
    const uploader = createUploader({
      takePending: () => ({ buckets: [], viewedSessions: [] }),
      commit: () => {},
      onStats: () => {},
      onFailure: () => {},
      now: () => current,
      send: async (body) => {
        bodies.push(body)
        return emptyStats()
      },
    })
    uploader.addTyped(2)
    current = new Date(1000 + TYPED_EVENT_MS - 1)
    uploader.addTyped(1)
    await uploader.flush()
    expect(bodies[0]?.buckets).toHaveLength(1)
    expect(bodies[0]?.buckets[0]?.typedHuks).toBe(3)
    expect(bodies[0]?.buckets[0]?.typingMs).toBe(TYPED_EVENT_MS)
  })

  it('resends the frozen in-flight body on beacon and leaves newer data for a new batch', async () => {
    const first = reading()
    const newer = reading({
      buckets: [
        {
          ...first.buckets[0]!,
          blocks: [{ ...first.buckets[0]!.blocks[0]!, key: 'k2', huks: 5, runId: 'r2' }],
        },
      ],
    })
    let pending = first
    const sent: IngestBody[] = []
    const beacons: IngestBody[] = []
    const committed: PendingReading[] = []
    const statsSeen: StatsResponse[] = []
    const failures: number[] = []
    let release: ((value: StatsResponse) => void) | undefined
    let sends = 0
    const uploader = createUploader({
      takePending: () => pending,
      commit: (taken) => {
        committed.push(taken)
        pending = committed.length === 1 ? newer : { buckets: [], viewedSessions: [] }
      },
      onStats: (stats) => statsSeen.push(stats),
      onFailure: () => failures.push(1),
      send: (body) => {
        sent.push(body)
        sends += 1
        if (sends === 1) {
          return new Promise((resolve) => {
            release = resolve
          })
        }
        return Promise.resolve(emptyStats())
      },
      beacon: (body) => {
        beacons.push(body)
        return true
      },
    })
    const flight = uploader.flush()
    pending = newer
    uploader.flushSync()
    expect(beacons).toHaveLength(1)
    expect(beacons[0]).toEqual(sent[0])
    expect(beacons[0]?.batchId).toBe(sent[0]?.batchId)
    expect(beacons[0]?.buckets[0]?.blocks[0]?.huks).toBe(4)
    expect(committed).toHaveLength(1)
    expect(committed[0]).toEqual(first)
    release?.(emptyStats())
    await flight
    expect(committed).toHaveLength(1)
    expect(statsSeen).toEqual([])
    expect(failures).toEqual([])
    // 新数据保留在待上报里，用新的 batchId 发送。
    await uploader.flush()
    expect(sent).toHaveLength(2)
    expect(sent[1]?.batchId).not.toBe(sent[0]?.batchId)
    expect(sent[1]?.buckets[0]?.blocks[0]?.huks).toBe(5)
  })

  it('ignores a failed in-flight request after the batch was settled by beacon', async () => {
    let pending = reading()
    let reject: ((error: unknown) => void) | undefined
    const committed: PendingReading[] = []
    const failures: number[] = []
    const uploader = createUploader({
      takePending: () => pending,
      commit: (taken) => {
        committed.push(taken)
        pending = { buckets: [], viewedSessions: [] }
      },
      onStats: () => {},
      onFailure: () => failures.push(1),
      send: () =>
        new Promise((_resolve, rejectPromise) => {
          reject = rejectPromise
        }),
      beacon: () => true,
    })
    const flight = uploader.flush()
    uploader.flushSync()
    expect(committed).toHaveLength(1)
    reject?.(new Error('network'))
    await flight
    expect(failures).toEqual([])
    expect(committed).toHaveLength(1)
  })

  it('keeps pending data when the beacon is refused', () => {
    let pending = reading()
    const committed: PendingReading[] = []
    const uploader = createUploader({
      takePending: () => pending,
      commit: (taken) => {
        committed.push(taken)
        pending = { buckets: [], viewedSessions: [] }
      },
      onStats: () => {},
      onFailure: () => {},
      send: async () => emptyStats(),
      beacon: () => false,
    })
    uploader.flushSync()
    expect(committed).toHaveLength(0)
    expect(pending.buckets).toHaveLength(1)
    expect(pending.viewedSessions).toHaveLength(1)
  })

  it('splits more than the protocol bucket limit across batches and commits only what was sent', async () => {
    let remaining: PendingReading = {
      buckets: Array.from({ length: MAX_BUCKETS_PER_BATCH + 1 }, (_, index) => ({
        bucketStartMs: (index + 1) * BUCKET,
        blocks: [],
        switches: 0,
      })),
      viewedSessions: [],
    }
    const bodies: IngestBody[] = []
    const uploader = createUploader({
      takePending: () => remaining,
      commit: (taken) => {
        const sentStarts = new Set(taken.buckets.map((bucket) => bucket.bucketStartMs))
        remaining = {
          buckets: remaining.buckets.filter((bucket) => !sentStarts.has(bucket.bucketStartMs)),
          viewedSessions: [],
        }
      },
      onStats: () => {},
      onFailure: () => {},
      send: async (body) => {
        bodies.push(body)
        return emptyStats()
      },
    })
    await uploader.flush()
    expect(bodies[0]?.buckets).toHaveLength(MAX_BUCKETS_PER_BATCH)
    expect(remaining.buckets).toHaveLength(1)
    await uploader.flush()
    expect(bodies[1]?.buckets).toHaveLength(1)
    expect(bodies[1]?.batchId).not.toBe(bodies[0]?.batchId)
  })

  it('splits blocks above the per-bucket limit and commits only sent blocks', async () => {
    const blocks = Array.from({ length: MAX_BLOCKS_PER_BUCKET + 1 }, (_, index) => ({
      key: `k${index}`,
      message: 'm1',
      blockIndex: index,
      sessionId: 's1',
      runId: 'r1',
      huks: 1,
      minTop: 0,
      maxBottom: 1,
      exposedMs: 500,
      weightedActiveMs: 500,
    }))
    let pending: PendingReading = {
      buckets: [
        {
          bucketStartMs: BUCKET,
          blocks,
          switches: 0,
        },
      ],
      viewedSessions: [],
    }
    const bodies: IngestBody[] = []
    const committed: number[] = []
    const uploader = createUploader({
      takePending: () => pending,
      commit: (taken) => {
        const sentBucket = taken.buckets[0]
        committed.push(sentBucket?.blocks.length ?? 0)
        const sentKeys = new Set(sentBucket?.blocks.map((block) => block.key) ?? [])
        const bucket = pending.buckets[0]
        const rest = bucket?.blocks.filter((block) => !sentKeys.has(block.key)) ?? []
        pending =
          bucket === undefined || rest.length === 0
            ? { buckets: [], viewedSessions: [] }
            : { buckets: [{ ...bucket, blocks: rest }], viewedSessions: [] }
      },
      onStats: () => {},
      onFailure: () => {},
      send: async (body) => {
        bodies.push(body)
        return emptyStats()
      },
    })
    await uploader.flush()
    expect(bodies[0]?.buckets[0]?.blocks).toHaveLength(MAX_BLOCKS_PER_BUCKET)
    expect(committed[0]).toBe(MAX_BLOCKS_PER_BUCKET)
    expect(pending.buckets[0]?.blocks).toHaveLength(1)
    await uploader.flush()
    expect(bodies[1]?.buckets[0]?.blocks).toHaveLength(1)
    expect(committed[1]).toBe(1)
  })

  it('reuses the in-flight batch on retry and clears typed increments after settlement', async () => {
    let pending = reading()
    const beacons: IngestBody[] = []
    let release: ((value: StatsResponse) => void) | undefined
    const uploader = createUploader({
      takePending: () => pending,
      commit: () => {
        pending = { buckets: [], viewedSessions: [] }
      },
      onStats: () => {},
      onFailure: () => {},
      send: () =>
        new Promise((resolve) => {
          release = resolve
        }),
      beacon: (body) => {
        beacons.push(body)
        return true
      },
    })
    const flight = uploader.flush()
    uploader.addTyped(2)
    uploader.flushSync()
    expect(beacons).toHaveLength(1)
    expect(beacons[0]?.buckets[0]?.typedHuks).toBe(0)
    release?.(emptyStats())
    await flight
    // stop 时会用 beacon 补发尚未结算的输入增量。
    uploader.stop()
    expect(beacons).toHaveLength(2)
    expect(beacons[1]?.buckets[0]?.typedHuks).toBe(2)
  })
})
