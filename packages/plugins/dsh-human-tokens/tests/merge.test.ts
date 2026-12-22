import { describe, expect, it } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../src/host/db.ts'
import { mergeBatch as mergeBatchWithRuns } from '../src/host/merge.ts'
import type { IngestBatch, IngestBlock, IngestBucket } from '../src/host/records.ts'
import { RunSeenCache } from '../src/host/run-seen.ts'

function mergeBatch(
  db: DatabaseSync,
  payload: IngestBatch,
  now: number,
  seenRuns: RunSeenCache = new RunSeenCache(),
) {
  return mergeBatchWithRuns(db, payload, now, seenRuns)
}

function block(over: Partial<IngestBlock> = {}): IngestBlock {
  return {
    message: 'm1',
    blockIndex: 0,
    sessionId: 's1',
    runId: 'r1',
    huks: 100,
    minTop: 0,
    maxBottom: 0.5,
    exposedMs: 0,
    weightedActiveMs: 0,
    ...over,
  }
}

function bucket(over: Partial<IngestBucket> = {}): IngestBucket {
  return {
    bucketStartMs: 0,
    blocks: [],
    typedHuks: 0,
    typingMs: 0,
    switches: 0,
    ...over,
  }
}

function batch(over: Partial<IngestBatch> = {}): IngestBatch {
  return { batchId: 'b1', buckets: [], viewedSessions: [], ...over }
}

function blockRow(
  db: DatabaseSync,
  session = 's1',
  message = 'm1',
  index = 0,
): Record<string, unknown> | undefined {
  const row = db
    .prepare(
      'SELECT * FROM block_read_states WHERE session_id = ? AND message_key = ? AND block_index = ?',
    )
    .get(session, message, index)
  return row === undefined ? undefined : { ...row }
}

function bucketRow(db: DatabaseSync, start = 0): Record<string, unknown> | undefined {
  const row = db
    .prepare('SELECT * FROM reading_metric_buckets WHERE bucket_start_ms = ?')
    .get(start)
  return row === undefined ? undefined : { ...row }
}

function sumRead(db: DatabaseSync): number {
  const row = db.prepare('SELECT SUM(read_huks) AS n FROM reading_metric_buckets').get()
  if (row === undefined) return 0
  const value = Reflect.get(row, 'n')
  return typeof value === 'number' ? value : 0
}

function countBuckets(db: DatabaseSync): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM reading_metric_buckets').get()
  return row === undefined ? 0 : Number(Reflect.get(row, 'n'))
}

function countBlocks(db: DatabaseSync): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM block_read_states').get()
  return row === undefined ? 0 : Number(Reflect.get(row, 'n'))
}

describe('mergeBatch', () => {
  it('inserts coverage, times and bucket totals and updates viewed sessions', () => {
    const db = openDatabase(':memory:')
    const applied = mergeBatch(
      db,
      batch({
        buckets: [
          bucket({
            blocks: [block({ exposedMs: 500, weightedActiveMs: 500 })],
            typedHuks: 3,
            typingMs: 500,
            switches: 1,
          }),
        ],
        viewedSessions: [{ sessionId: 's1', lastViewedAt: 2000 }],
      }),
      1000,
    )
    expect(applied.applied).toBe(true)
    if (!applied.applied) return
    expect(applied.buckets).toEqual([
      expect.objectContaining({
        bucketStartMs: 0,
        readHuks: 50,
        firstReadMs: 500,
        typedHuks: 3,
        switches: 1,
      }),
    ])
    expect(applied.blocks).toEqual([
      expect.objectContaining({ sessionId: 's1', message: 'm1', blockIndex: 0, huks: 100 }),
    ])
    expect(blockRow(db)).toMatchObject({
      session_id: 's1',
      huks: 100,
      min_top: 0,
      max_bottom: 0.5,
      first_exposed_ms: 500,
      reread_exposed_ms: 0,
      revisits: 0,
    })
    expect(bucketRow(db)).toMatchObject({
      read_huks: 50,
      reread_huks: 0,
      typed_huks: 3,
      first_read_ms: 500,
      reread_ms: 0,
      typing_ms: 500,
      switches: 1,
      revisits: 0,
    })
    expect(db.prepare('SELECT * FROM viewed_sessions').get()).toMatchObject({
      session_id: 's1',
      last_viewed_at: 2000,
    })
  })

  it('takes the union of coverage across observations within one session', () => {
    const db = openDatabase(':memory:')
    mergeBatch(db, batch({ buckets: [bucket({ blocks: [block()] })] }), 1000)
    mergeBatch(
      db,
      batch({
        batchId: 'b2',
        buckets: [
          bucket({
            blocks: [block({ minTop: 0.5, maxBottom: 1, exposedMs: 400 })],
          }),
        ],
      }),
      2000,
    )
    expect(blockRow(db)).toMatchObject({
      session_id: 's1',
      min_top: 0,
      max_bottom: 1,
      first_exposed_ms: 400,
    })
    expect(sumRead(db)).toBeCloseTo(100)
  })

  it('keeps sessions separate so inherited fork content counts as unread', () => {
    const db = openDatabase(':memory:')
    mergeBatch(db, batch({ buckets: [bucket({ blocks: [block()] })] }), 1000)
    mergeBatch(
      db,
      batch({
        batchId: 'b2',
        buckets: [
          bucket({
            blocks: [block({ sessionId: 's2', minTop: 0, maxBottom: 1, exposedMs: 400 })],
          }),
        ],
      }),
      2000,
    )
    expect(blockRow(db, 's1')).toMatchObject({ min_top: 0, max_bottom: 0.5 })
    expect(blockRow(db, 's2')).toMatchObject({
      session_id: 's2',
      min_top: 0,
      max_bottom: 1,
      first_exposed_ms: 400,
    })
    expect(countBlocks(db)).toBe(2)
    expect(sumRead(db)).toBeCloseTo(150)
  })

  it('jumps coverage to 0,1 when span reaches 95% and does not add read huks again', () => {
    const db = openDatabase(':memory:')
    mergeBatch(
      db,
      batch({ buckets: [bucket({ blocks: [block({ minTop: 0, maxBottom: 0.9 })] })] }),
      1000,
    )
    expect(blockRow(db)).toMatchObject({ min_top: 0, max_bottom: 0.9, revisits: 0 })
    mergeBatch(
      db,
      batch({
        batchId: 'b2',
        buckets: [bucket({ blocks: [block({ minTop: 0, maxBottom: 0.95 })] })],
      }),
      2000,
    )
    expect(blockRow(db)).toMatchObject({ min_top: 0, max_bottom: 1, revisits: 0 })
    expect(sumRead(db)).toBeCloseTo(100)
    mergeBatch(
      db,
      batch({
        batchId: 'b3',
        buckets: [bucket({ blocks: [block({ minTop: 0, maxBottom: 1 })] })],
      }),
      3000,
    )
    expect(sumRead(db)).toBeCloseTo(100)
  })

  it('keeps the same run in the first-read bucket after its coverage crosses 95%', () => {
    const db = openDatabase(':memory:')
    mergeBatch(
      db,
      batch({
        buckets: [
          bucket({
            blocks: [block({ minTop: 0, maxBottom: 0.95, exposedMs: 200, weightedActiveMs: 200 })],
          }),
        ],
      }),
      1000,
    )
    mergeBatch(
      db,
      batch({
        batchId: 'b2',
        buckets: [
          bucket({
            bucketStartMs: 300_000,
            blocks: [block({ minTop: 0, maxBottom: 1, exposedMs: 300, weightedActiveMs: 300 })],
          }),
        ],
      }),
      301_000,
    )
    expect(blockRow(db)).toMatchObject({
      min_top: 0,
      max_bottom: 1,
      revisits: 0,
      first_exposed_ms: 500,
      reread_exposed_ms: 0,
    })
    expect(bucketRow(db, 300_000)).toMatchObject({
      first_read_ms: 300,
      reread_ms: 0,
      reread_huks: 0,
      revisits: 0,
    })
  })

  it('counts a revisit once on a new run after completion and keeps that run reread', () => {
    const db = openDatabase(':memory:')
    mergeBatch(
      db,
      batch({ buckets: [bucket({ blocks: [block({ minTop: 0, maxBottom: 1 })] })] }),
      1000,
    )
    const second = mergeBatch(
      db,
      batch({
        batchId: 'b2',
        buckets: [
          bucket({
            bucketStartMs: 300_000,
            blocks: [
              block({
                runId: 'r2',
                minTop: 0,
                maxBottom: 1,
                exposedMs: 300,
                weightedActiveMs: 300,
              }),
            ],
          }),
        ],
      }),
      22_000,
    )
    expect(second.applied).toBe(true)
    expect(blockRow(db)).toMatchObject({
      revisits: 1,
      reread_exposed_ms: 300,
    })
    expect(bucketRow(db, 300_000)).toMatchObject({
      revisits: 1,
      reread_huks: 100,
      reread_ms: 300,
      first_read_ms: 0,
    })
    mergeBatch(
      db,
      batch({
        batchId: 'b3',
        buckets: [
          bucket({
            bucketStartMs: 600_000,
            blocks: [
              block({
                runId: 'r2',
                minTop: 0,
                maxBottom: 1,
                exposedMs: 200,
                weightedActiveMs: 200,
              }),
            ],
          }),
        ],
      }),
      600_000,
    )
    expect(blockRow(db)).toMatchObject({
      revisits: 1,
      first_exposed_ms: 0,
      reread_exposed_ms: 500,
    })
    expect(bucketRow(db, 600_000)).toMatchObject({
      revisits: 0,
      reread_huks: 0,
      first_read_ms: 0,
      reread_ms: 200,
    })
  })

  it('ignores a new run before the block is completed', () => {
    const db = openDatabase(':memory:')
    mergeBatch(
      db,
      batch({ buckets: [bucket({ blocks: [block({ minTop: 0, maxBottom: 0.4 })] })] }),
      1000,
    )
    mergeBatch(
      db,
      batch({
        batchId: 'b2',
        buckets: [
          bucket({
            blocks: [
              block({
                runId: 'r2',
                minTop: 0,
                maxBottom: 0.4,
                exposedMs: 200,
                weightedActiveMs: 200,
              }),
            ],
          }),
        ],
      }),
      25_000,
    )
    expect(blockRow(db)).toMatchObject({
      revisits: 0,
      first_exposed_ms: 200,
      reread_exposed_ms: 0,
    })
    expect(bucketRow(db)?.['reread_huks']).toBe(0)
    expect(bucketRow(db)?.['first_read_ms']).toBe(200)
  })

  it('does not count a revisit when the first completion and a new run land in one batch', () => {
    const db = openDatabase(':memory:')
    mergeBatch(
      db,
      batch({ buckets: [bucket({ blocks: [block({ minTop: 0, maxBottom: 0.4 })] })] }),
      1000,
    )
    mergeBatch(
      db,
      batch({
        batchId: 'b2',
        buckets: [
          bucket({
            blocks: [
              block({
                runId: 'r2',
                minTop: 0,
                maxBottom: 1,
                exposedMs: 200,
                weightedActiveMs: 200,
              }),
            ],
          }),
        ],
      }),
      25_000,
    )
    expect(blockRow(db)).toMatchObject({
      min_top: 0,
      max_bottom: 1,
      revisits: 0,
      reread_exposed_ms: 0,
      first_exposed_ms: 200,
    })
    expect(bucketRow(db)?.['revisits']).toBe(0)
    expect(bucketRow(db)?.['reread_huks']).toBe(0)
  })

  it('counts each run id at most once when different runs interleave', () => {
    const db = openDatabase(':memory:')
    const runs = new RunSeenCache()
    mergeBatch(
      db,
      batch({
        buckets: [
          bucket({
            blocks: [
              block({
                runId: 'r1',
                minTop: 0,
                maxBottom: 1,
                exposedMs: 100,
                weightedActiveMs: 100,
              }),
            ],
          }),
        ],
      }),
      1000,
      runs,
    )
    mergeBatch(
      db,
      batch({
        batchId: 'b2',
        buckets: [
          bucket({
            bucketStartMs: 300_000,
            blocks: [
              block({
                runId: 'r2',
                minTop: 0,
                maxBottom: 1,
                exposedMs: 100,
                weightedActiveMs: 100,
              }),
            ],
          }),
        ],
      }),
      301_000,
      runs,
    )
    mergeBatch(
      db,
      batch({
        batchId: 'b3',
        buckets: [
          bucket({
            bucketStartMs: 600_000,
            blocks: [
              block({
                runId: 'r1',
                minTop: 0,
                maxBottom: 1,
                exposedMs: 100,
                weightedActiveMs: 100,
              }),
            ],
          }),
        ],
      }),
      601_000,
      runs,
    )
    mergeBatch(
      db,
      batch({
        batchId: 'b4',
        buckets: [
          bucket({
            bucketStartMs: 900_000,
            blocks: [
              block({
                runId: 'r2',
                minTop: 0,
                maxBottom: 1,
                exposedMs: 100,
                weightedActiveMs: 100,
              }),
            ],
          }),
        ],
      }),
      901_000,
      runs,
    )
    expect(blockRow(db)).toMatchObject({
      revisits: 1,
      first_exposed_ms: 100,
      reread_exposed_ms: 300,
    })
    expect(bucketRow(db, 300_000)).toMatchObject({ revisits: 1, reread_huks: 100, reread_ms: 100 })
    expect(bucketRow(db, 600_000)).toMatchObject({ revisits: 0, reread_huks: 0, reread_ms: 100 })
    expect(bucketRow(db, 900_000)).toMatchObject({ revisits: 0, reread_huks: 0, reread_ms: 100 })
    mergeBatch(
      db,
      batch({
        batchId: 'b5',
        buckets: [
          bucket({
            bucketStartMs: 1_200_000,
            blocks: [
              block({
                runId: 'r3',
                minTop: 0,
                maxBottom: 1,
                exposedMs: 100,
                weightedActiveMs: 100,
              }),
            ],
          }),
        ],
      }),
      1_201_000,
      runs,
    )
    expect(blockRow(db)).toMatchObject({ revisits: 2, reread_exposed_ms: 400 })
    expect(bucketRow(db, 1_200_000)).toMatchObject({
      revisits: 1,
      reread_huks: 100,
      reread_ms: 100,
    })
  })

  it('does not remember run ids when the transaction fails', () => {
    const db = openDatabase(':memory:')
    const runs = new RunSeenCache()
    mergeBatch(
      db,
      batch({ buckets: [bucket({ blocks: [block({ minTop: 0, maxBottom: 1 })] })] }),
      1000,
      runs,
    )
    expect(() => {
      mergeBatch(
        db,
        batch({
          batchId: 'bad',
          buckets: [
            bucket({ blocks: [block({ runId: 'r2', minTop: 0, maxBottom: 1 })] }),
            bucket({ bucketStartMs: 300_000, blocks: [block({ message: 'bad', huks: 0 })] }),
          ],
        }),
        2000,
        runs,
      )
    }).toThrow()
    mergeBatch(
      db,
      batch({
        batchId: 'retry',
        buckets: [
          bucket({
            blocks: [block({ runId: 'r2', minTop: 0, maxBottom: 1, weightedActiveMs: 100 })],
          }),
        ],
      }),
      3000,
      runs,
    )
    expect(blockRow(db)).toMatchObject({ revisits: 1 })
    expect(bucketRow(db, 0)?.['reread_huks']).toBe(100)
  })

  it('is idempotent for repeated batch ids and splits multiple bucket updates', () => {
    const db = openDatabase(':memory:')
    const payload = batch({
      buckets: [
        bucket({ bucketStartMs: 0, blocks: [block({ maxBottom: 0.5 })], switches: 1 }),
        bucket({
          bucketStartMs: 300_000,
          blocks: [block({ maxBottom: 0.6, weightedActiveMs: 100 })],
        }),
      ],
    })
    const first = mergeBatch(db, payload, 1000)
    const second = mergeBatch(db, payload, 2000)
    expect(first.applied).toBe(true)
    if (!first.applied) return
    expect(first.buckets.map((item) => item.bucketStartMs)).toEqual([0, 300_000])
    expect(second.applied).toBe(false)
    expect(bucketRow(db, 0)?.['switches']).toBe(1)
    expect(bucketRow(db, 300_000)?.['first_read_ms']).toBe(100)
    expect(countBuckets(db)).toBe(2)
  })
})
