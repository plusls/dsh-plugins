import { describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../src/host/db.ts'
import { mergeBatch as mergeBatchWithRuns } from '../src/host/merge.ts'
import {
  countMarkdownHuks,
  EMPTY_PRODUCED_SUMMARY,
  PRODUCED_FAILURE_RETRY_MS,
  ProducedCache,
  producedEventHuks,
  type ProducedSessionSource,
} from '../src/host/produced.ts'
import { dayKeyInZone, readStats, StatsCache } from '../src/host/stats.ts'
import type { IngestBatch, IngestBucket } from '../src/host/records.ts'
import { RunSeenCache } from '../src/host/run-seen.ts'
import { DAY_MS, VIEWED_SESSION_RETENTION_MS } from '../src/host/retention.ts'
import {
  assistantEvent,
  nonAssistantEvent,
  subagentDescriptorEvent,
  titleEvent,
} from './helpers.ts'

function producedSource(
  readEvents: ProducedSessionSource['readEvents'],
  overrides: Partial<ProducedSessionSource> = {},
): ProducedSessionSource {
  return {
    readEvents,
    statRevision: async () => undefined,
    isLive: () => false,
    ...overrides,
  }
}

function mergeBatch(db: ReturnType<typeof openDatabase>, batch: IngestBatch, now: number) {
  return mergeBatchWithRuns(db, batch, now, new RunSeenCache())
}

function addBucket(
  db: ReturnType<typeof openDatabase>,
  bucketStartMs: number,
  values: {
    read?: number
    reread?: number
    typed?: number
    firstRead?: number
    rereadMs?: number
    typing?: number
    revisits?: number
    switches?: number
  },
): void {
  db.prepare(
    `INSERT INTO reading_metric_buckets (bucket_start_ms, read_huks, reread_huks, typed_huks, first_read_ms, reread_ms, typing_ms, revisits, switches)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    bucketStartMs,
    values.read ?? 0,
    values.reread ?? 0,
    values.typed ?? 0,
    values.firstRead ?? 0,
    values.rereadMs ?? 0,
    values.typing ?? 0,
    values.revisits ?? 0,
    values.switches ?? 0,
  )
}

describe('readStats timezone aggregation', () => {
  it('groups UTC buckets into the requested local day and slot', () => {
    const db = openDatabase(':memory:')
    const start = Date.UTC(2026, 11, 20, 17, 0, 0)
    addBucket(db, start, {
      read: 12,
      reread: 2,
      typed: 3,
      firstRead: 500,
      rereadMs: 100,
      typing: 500,
      revisits: 1,
      switches: 1,
    })
    addBucket(db, start + 300_000, { read: 4, firstRead: 100 })
    const now = Date.UTC(2026, 11, 21, 12, 0, 0)
    const shanghai = readStats(db, '2026-12-21', 'Asia/Shanghai', EMPTY_PRODUCED_SUMMARY, now)
    expect(shanghai.today.readHuks).toBe(16)
    expect(shanghai.today.firstReadMs).toBe(600)
    expect(shanghai.today.revisits).toBe(1)
    expect(shanghai.slots).toHaveLength(2)
    expect(shanghai.slots[0]).toMatchObject({ slot: 12, readHuks: 12 })
    expect(shanghai.days.find((day) => day.day === '2026-12-21')?.readHuks).toBe(16)
    const utc = readStats(db, '2026-12-20', 'UTC', EMPTY_PRODUCED_SUMMARY, now)
    expect(utc.today.readHuks).toBe(16)
    expect(readStats(db, '2026-12-21', 'UTC', EMPTY_PRODUCED_SUMMARY, now).today.readHuks).toBe(0)
  })

  it('drops buckets outside the 180 day window and limits daily rows to the requested range', () => {
    const db = openDatabase(':memory:')
    const now = Date.UTC(2026, 11, 21, 12, 0, 0)
    const recent = Date.UTC(2026, 11, 20, 0, 0, 0)
    addBucket(db, recent, { read: 5 })
    addBucket(db, now - 181 * 86_400_000, { read: 99 })
    const stats = readStats(db, '2026-12-21', 'UTC', EMPTY_PRODUCED_SUMMARY, now, 2)
    expect(stats.total.readHuks).toBe(5)
    expect(stats.days.map((day) => day.day)).toEqual(['2026-12-20'])
  })

  it('ignores buckets after now when computing totals and today', () => {
    const db = openDatabase(':memory:')
    const now = Date.UTC(2026, 11, 21, 12, 0, 0)
    addBucket(db, Date.UTC(2026, 11, 20, 0, 0, 0), { read: 5 })
    addBucket(db, now + 300_000, { read: 7 })
    const stats = readStats(db, '2026-12-21', 'UTC', EMPTY_PRODUCED_SUMMARY, now)
    expect(stats.total.readHuks).toBe(5)
    expect(stats.today.readHuks).toBe(0)
  })

  it('computes session read amounts from blocks and merges produced stats', () => {
    const db = openDatabase(':memory:')
    const now = Date.UTC(2026, 11, 21, 12, 0, 0)
    const batch: IngestBatch = {
      batchId: 'b1',
      buckets: [
        {
          bucketStartMs: 0,
          blocks: [
            {
              message: 'm1',
              blockIndex: 0,
              sessionId: 's1',
              runId: 'r1',
              huks: 100,
              minTop: 0,
              maxBottom: 0.5,
              exposedMs: 0,
              weightedActiveMs: 0,
            },
            {
              message: 'm2',
              blockIndex: 0,
              sessionId: 's2',
              runId: 'r1',
              huks: 40,
              minTop: 0,
              maxBottom: 1,
              exposedMs: 0,
              weightedActiveMs: 0,
            },
          ],
          typedHuks: 0,
          typingMs: 0,
          switches: 0,
        },
      ],
      viewedSessions: [{ sessionId: 's1', lastViewedAt: now }],
    }
    mergeBatch(db, batch, now)
    const produced = {
      total: { huks: 80, messages: 2 },
      bySession: new Map([['s1', { huks: 80, messages: 2 }]]),
      titles: new Map([['s1', '会话标题']]),
      failedSessionIds: [],
    }
    const stats = readStats(db, '2026-12-21', 'UTC', produced, now)
    const byId = new Map(stats.sessions.map((session) => [session.sessionId, session]))
    expect(byId.get('s1')).toMatchObject({
      title: '会话标题',
      readHuks: 50,
      producedHuks: 80,
      producedMessages: 2,
    })
    expect(byId.get('s2')?.readHuks).toBe(40)
    expect(stats.producedHuks).toBe(80)
    expect(stats.producedComplete).toBe(true)
    const incomplete = readStats(
      db,
      '2026-12-21',
      'UTC',
      { ...produced, failedSessionIds: ['s1'] },
      now,
    )
    expect(incomplete.producedComplete).toBe(false)
  })

  it('formats local day keys', () => {
    expect(dayKeyInZone(new Date(Date.UTC(2026, 11, 20, 17)), 'Asia/Shanghai')).toBe('2026-12-21')
  })
})

function bucket(bucketStartMs: number, over: Partial<IngestBucket> = {}): IngestBucket {
  return {
    bucketStartMs,
    blocks: [
      {
        message: 'm1',
        blockIndex: 0,
        sessionId: 's1',
        runId: 'r1',
        huks: 10,
        minTop: 0,
        maxBottom: 0.5,
        exposedMs: 500,
        weightedActiveMs: 500,
      },
    ],
    typedHuks: 2,
    typingMs: 500,
    switches: 0,
    ...over,
  }
}

describe('StatsCache', () => {
  it('applies merge deltas incrementally and matches a fresh database read', () => {
    const db = openDatabase(':memory:')
    const now = Date.UTC(2026, 11, 21, 12, 0, 0)
    const day = '2026-12-21'
    const cache = new StatsCache(db)
    expect(cache.read(day, 'UTC', EMPTY_PRODUCED_SUMMARY, now).today.readHuks).toBe(0)
    const start = Date.UTC(2026, 11, 21, 10, 0, 0)
    const batch: IngestBatch = {
      batchId: 'b1',
      buckets: [bucket(start)],
      viewedSessions: [],
    }
    const merged = mergeBatch(db, batch, now)
    expect(merged.applied).toBe(true)
    if (!merged.applied) return
    cache.apply(merged.buckets, merged.blocks, now)
    const after = cache.read(day, 'UTC', EMPTY_PRODUCED_SUMMARY, now)
    expect(after.today).toMatchObject({ readHuks: 5, typedHuks: 2, firstReadMs: 500 })
    expect(after.slots).toEqual([
      expect.objectContaining({ slot: 120, readHuks: 5, typedHuks: 2, firstReadMs: 500 }),
    ])
    expect(after).toEqual(readStats(db, day, 'UTC', EMPTY_PRODUCED_SUMMARY, now))

    const replay = mergeBatch(db, batch, now)
    expect(replay.applied).toBe(false)
    expect(cache.read(day, 'UTC', EMPTY_PRODUCED_SUMMARY, now)).toEqual(
      readStats(db, day, 'UTC', EMPTY_PRODUCED_SUMMARY, now),
    )
    expect(cache.read(day, 'Asia/Shanghai', EMPTY_PRODUCED_SUMMARY, now)).toEqual(
      readStats(db, day, 'Asia/Shanghai', EMPTY_PRODUCED_SUMMARY, now),
    )
  })

  it('invalidates on external commits and reads historical days from fresh windows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'human-tokens-'))
    try {
      const path = join(dir, 'stats-cache.db')
      const db = openDatabase(path)
      const other = new DatabaseSync(path)
      const now = Date.UTC(2026, 11, 21, 12, 0, 0)
      const cache = new StatsCache(db)
      const today = '2026-12-21'
      expect(cache.read(today, 'UTC', EMPTY_PRODUCED_SUMMARY, now).today.readHuks).toBe(0)
      other
        .prepare(
          `INSERT INTO reading_metric_buckets (bucket_start_ms, read_huks, reread_huks, typed_huks, first_read_ms, reread_ms, typing_ms, revisits, switches)
           VALUES (?, ?, 0, 0, 0, 0, 0, 0, 0)`,
        )
        .run(Date.UTC(2026, 11, 21, 10, 0, 0), 5)
      expect(cache.read(today, 'UTC', EMPTY_PRODUCED_SUMMARY, now).today.readHuks).toBe(5)
      const historical = '2026-12-20'
      expect(cache.read(historical, 'UTC', EMPTY_PRODUCED_SUMMARY, now).today.readHuks).toBe(0)
      other
        .prepare(
          `INSERT INTO reading_metric_buckets (bucket_start_ms, read_huks, reread_huks, typed_huks, first_read_ms, reread_ms, typing_ms, revisits, switches)
           VALUES (?, ?, 0, 0, 0, 0, 0, 0, 0)`,
        )
        .run(Date.UTC(2026, 11, 20, 10, 0, 0), 7)
      expect(cache.read(historical, 'UTC', EMPTY_PRODUCED_SUMMARY, now).today.readHuks).toBe(7)
      other.close()
      db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('holds future buckets until their start time passes', () => {
    const db = openDatabase(':memory:')
    const now = Date.UTC(2026, 11, 21, 12, 0, 0)
    const day = '2026-12-21'
    const cache = new StatsCache(db)
    cache.read(day, 'UTC', EMPTY_PRODUCED_SUMMARY, now)
    const futureStart = now + 300_000
    const batch: IngestBatch = {
      batchId: 'future',
      buckets: [bucket(futureStart)],
      viewedSessions: [],
    }
    const merged = mergeBatch(db, batch, now)
    expect(merged.applied).toBe(true)
    if (!merged.applied) return
    cache.apply(merged.buckets, merged.blocks, now)
    expect(cache.read(day, 'UTC', EMPTY_PRODUCED_SUMMARY, now).today.readHuks).toBe(0)
    const later = now + 300_000
    expect(cache.read(day, 'UTC', EMPTY_PRODUCED_SUMMARY, later).today.readHuks).toBe(5)
    expect(cache.read(day, 'UTC', EMPTY_PRODUCED_SUMMARY, later)).toEqual(
      readStats(db, day, 'UTC', EMPTY_PRODUCED_SUMMARY, later),
    )
  })

  it('rebuilds when a concurrent request applied a bucket newer than the query clock', () => {
    const db = openDatabase(':memory:')
    const before = Date.UTC(2026, 11, 21, 11, 59, 59, 999)
    const after = Date.UTC(2026, 11, 21, 12, 0, 0, 1)
    const bucketStart = Date.UTC(2026, 11, 21, 12, 0, 0)
    const cache = new StatsCache(db)
    cache.read('2026-12-21', 'UTC', EMPTY_PRODUCED_SUMMARY, before)
    const batch: IngestBatch = {
      batchId: 'later',
      buckets: [bucket(bucketStart, { typedHuks: 7 })],
      viewedSessions: [],
    }
    const merged = mergeBatch(db, batch, after)
    expect(merged.applied).toBe(true)
    if (!merged.applied) return
    cache.apply(merged.buckets, merged.blocks, after)
    const earlier = cache.read('2026-12-20', 'UTC', EMPTY_PRODUCED_SUMMARY, before)
    expect(earlier.total.typedHuks).toBe(0)
    expect(earlier).toEqual(readStats(db, '2026-12-20', 'UTC', EMPTY_PRODUCED_SUMMARY, before))
    expect(cache.read('2026-12-21', 'UTC', EMPTY_PRODUCED_SUMMARY, after).total.typedHuks).toBe(7)
  })

  it('reuses total and session windows for historical days and keeps today current', () => {
    const db = openDatabase(':memory:')
    const now = Date.UTC(2026, 11, 21, 12, 0, 0)
    const cache = new StatsCache(db)
    cache.read('2026-12-21', 'UTC', EMPTY_PRODUCED_SUMMARY, now)

    const yesterdayStart = Date.UTC(2026, 11, 20, 10, 0, 0)
    const yesterday: IngestBatch = {
      batchId: 'yesterday',
      buckets: [bucket(yesterdayStart)],
      viewedSessions: [],
    }
    const yesterdayMerged = mergeBatch(db, yesterday, now)
    expect(yesterdayMerged.applied).toBe(true)
    if (!yesterdayMerged.applied) return
    cache.apply(yesterdayMerged.buckets, yesterdayMerged.blocks, now)

    const readTables: string[] = []
    db.setAuthorizer((_action, table) => {
      if (table !== null) readTables.push(table)
      return 0
    })
    const historical = cache.read('2026-12-20', 'UTC', EMPTY_PRODUCED_SUMMARY, now)
    db.setAuthorizer(null)
    expect(historical.today.readHuks).toBe(5)
    expect(historical.total.readHuks).toBe(5)
    expect(historical.slots).toHaveLength(1)
    expect(readTables).not.toContain('block_read_states')
    expect(historical).toEqual(readStats(db, '2026-12-20', 'UTC', EMPTY_PRODUCED_SUMMARY, now))

    const todayStart = Date.UTC(2026, 11, 21, 10, 0, 0)
    const today: IngestBatch = {
      batchId: 'today',
      buckets: [
        bucket(todayStart, {
          blocks: [
            {
              message: 'm2',
              blockIndex: 0,
              sessionId: 's1',
              runId: 'r1',
              huks: 10,
              minTop: 0,
              maxBottom: 0.5,
              exposedMs: 500,
              weightedActiveMs: 500,
            },
          ],
        }),
      ],
      viewedSessions: [],
    }
    const todayMerged = mergeBatch(db, today, now)
    expect(todayMerged.applied).toBe(true)
    if (!todayMerged.applied) return
    cache.apply(todayMerged.buckets, todayMerged.blocks, now)

    const updated = cache.read('2026-12-21', 'UTC', EMPTY_PRODUCED_SUMMARY, now)
    expect(updated.today.readHuks).toBe(5)
    expect(updated.total.readHuks).toBe(10)
    expect(updated).toEqual(readStats(db, '2026-12-21', 'UTC', EMPTY_PRODUCED_SUMMARY, now))
  })
})

describe('markdown huk and produced events', () => {
  it('strips tables, formulas, images and link urls while keeping visible text', () => {
    expect(countMarkdownHuks('| a | b |\n| --- | --- |\n| x | y |')).toBe(0)
    expect(countMarkdownHuks('| `x` | `y` |\n| --- | --- |')).toBe(0)
    expect(countMarkdownHuks('| a |\n| --- |\n| 你好 |')).toBe(0)
    expect(countMarkdownHuks('公式 $x+1$ 结束')).toBe(4)
    expect(countMarkdownHuks('看 [链接文字](https://example.com) 和 ![图](url)')).toBe(6)
  })

  it('keeps code blocks and inline code content intact', () => {
    expect(countMarkdownHuks('```js\nconst x = 1;\n```')).toBe(3)
    expect(countMarkdownHuks('```ts\nif (a < b && c > d) return true\n```')).toBe(7)
    expect(countMarkdownHuks('看 `repo<string>` 和 `a < b`')).toBe(6)
    expect(countMarkdownHuks('```\n| a | b |\n| --- | --- |\n```')).toBe(2)
  })

  it('counts only text blocks from assistant messages', () => {
    const event = assistantEvent(1, 1000, [
      { type: 'text', text: '你好 world' },
      { type: 'reasoning', text: '不该计入' },
    ])
    expect(producedEventHuks(event)).toBe(3)
    expect(producedEventHuks(nonAssistantEvent(2, 2))).toBe(0)
  })
})
describe('ProducedCache', () => {
  it('prunes cached sessions outside the viewed retention window', async () => {
    let reads = 0
    let current = 0
    const db = openDatabase(':memory:')
    const source = producedSource(async () => {
      reads += 1
      return [assistantEvent(0, 1000, [{ type: 'text', text: '你好' }])]
    })
    const cache = new ProducedCache(db, source, () => current)
    await cache.summary(['s1'], 0)
    expect(reads).toBe(1)
    current += 1000
    cache.prune(current)
    await cache.summary(['s1'], 0)
    expect(reads).toBe(1)
    current += VIEWED_SESSION_RETENTION_MS + 1
    cache.prune(current)
    await cache.summary(['s1'], 0)
    expect(reads).toBe(2)
  })

  it('loads a session once, updates from live events and ignores replayed seqs', async () => {
    let reads = 0
    const db = openDatabase(':memory:')
    const source = producedSource(async () => {
      reads += 1
      return [assistantEvent(0, 1000, [{ type: 'text', text: '你好 world' }])]
    })
    const cache = new ProducedCache(db, source, () => 0)
    const first = await cache.summary(['s1'], 0)
    expect(reads).toBe(1)
    expect(first.total).toEqual({ huks: 3, messages: 1 })
    expect(first.bySession.get('s1')).toEqual({ huks: 3, messages: 1 })
    expect(first.failedSessionIds).toEqual([])
    const live = assistantEvent(1, DAY_MS, [{ type: 'text', text: '后续 reply' }])
    cache.observe('s1', live)
    cache.observe('s1', live)
    const second = await cache.summary(['s1'], 0)
    expect(reads).toBe(1)
    expect(second.total).toEqual({ huks: 6, messages: 2 })
    const filtered = await cache.summary(['s1'], DAY_MS)
    expect(filtered.total).toEqual({ huks: 3, messages: 1 })
  })

  it('ignores live events for uncached sessions until they are first summarized', async () => {
    const db = openDatabase(':memory:')
    const source = producedSource(async () => [
      assistantEvent(0, 1000, [{ type: 'text', text: '已加载' }]),
    ])
    const cache = new ProducedCache(db, source, () => 0)
    cache.observe('s2', assistantEvent(1, 2000, [{ type: 'text', text: '后续' }]))
    const summary = await cache.summary(['s2'], 0)
    expect(summary.total.messages).toBe(1)
    expect(summary.total.huks).toBe(3)
  })

  it('buffers live events arriving while the snapshot is loading and shares concurrent loads', async () => {
    let reads = 0
    let resolveRead: ((value: ReturnType<typeof assistantEvent>[]) => void) | undefined
    const db = openDatabase(':memory:')
    const source = producedSource(() => {
      reads += 1
      return new Promise((resolve) => {
        resolveRead = resolve
      })
    })
    const cache = new ProducedCache(db, source, () => 0)
    const loading = cache.summary(['s1'], 0)
    const concurrent = cache.summary(['s1'], 0)
    await Promise.resolve()
    cache.observe('s1', assistantEvent(1, 400_000, [{ type: 'text', text: '中间' }]))
    resolveRead?.([assistantEvent(0, 1000, [{ type: 'text', text: '首条' }])])
    await Promise.all([loading, concurrent])
    expect(reads).toBe(1)
    cache.observe('s1', assistantEvent(2, 500_000, [{ type: 'text', text: '最后' }]))
    const summary = await cache.summary(['s1'], 0)
    expect(summary.total.messages).toBe(3)
    expect(summary.total.huks).toBe(6)
  })

  it('reads the latest session title from the log and live events', async () => {
    const db = openDatabase(':memory:')
    const source = producedSource(async () => [
      titleEvent(0, 1000, '标题一'),
      assistantEvent(1, 2000, [{ type: 'text', text: '正文' }]),
    ])
    const cache = new ProducedCache(db, source, () => 0)
    const first = await cache.summary(['s1'], 0)
    expect(first.titles.get('s1')).toBe('标题一')
    cache.observe('s1', titleEvent(2, 3000, '标题二'))
    const second = await cache.summary(['s1'], 0)
    expect(second.titles.get('s1')).toBe('标题二')
    expect(second.total).toEqual({ huks: 2, messages: 1 })
  })

  it('falls back to the subagent label when a session has no title event', async () => {
    const db = openDatabase(':memory:')
    const source = producedSource(async () => [
      subagentDescriptorEvent(0, 1000, 'Codex 独立代码审查'),
    ])
    const cache = new ProducedCache(db, source, () => 0)
    const summary = await cache.summary(['s1'], 0)
    expect(summary.titles.get('s1')).toBe('Codex 独立代码审查')
  })

  it('logs a failed session read once, reports incomplete denominator and retries later', async () => {
    let reads = 0
    let current = 10_000
    let fail = true
    const db = openDatabase(':memory:')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const source = producedSource(async () => {
        reads += 1
        if (fail) throw new Error('replay failed')
        return [assistantEvent(0, 1000, [{ type: 'text', text: '恢复' }])]
      })
      const cache = new ProducedCache(db, source, () => current)
      const first = await cache.summary(['bad'], 0)
      expect(first.failedSessionIds).toEqual(['bad'])
      expect(spy).toHaveBeenCalledTimes(1)
      const second = await cache.summary(['bad'], 0)
      expect(second.failedSessionIds).toEqual(['bad'])
      expect(reads).toBe(1)
      current += PRODUCED_FAILURE_RETRY_MS + 1
      fail = false
      const third = await cache.summary(['bad'], 0)
      expect(third.failedSessionIds).toEqual([])
      expect(third.total).toEqual({ huks: 2, messages: 1 })
      expect(reads).toBe(2)
    } finally {
      spy.mockRestore()
    }
  })
})
