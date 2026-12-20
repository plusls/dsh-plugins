import { describe, expect, it } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../src/host/db.ts'
import { COMPLETE_RATIO, mergeBatch } from '../src/host/merge.ts'
import { parseIngest, type IngestBatch } from '../src/host/records.ts'
import { prune } from '../src/host/prune.ts'
import { readStats } from '../src/host/stats.ts'

const DAY = '2026-12-06'

function db(): DatabaseSync {
  return openDatabase(':memory:')
}

function block(over: Partial<IngestBatch['blocks'][number]> = {}) {
  return {
    key: 'm1:0',
    message: 'm1',
    sessionId: 's1',
    chars: 100,
    progress: 100,
    delta: 100,
    activeMs: 0,
    firstProgress: false,
    project: '',
    ...over,
  }
}

function batch(over: Partial<IngestBatch> = {}): IngestBatch {
  return {
    batchId: 'b1',
    day: DAY,
    slot: 42,
    blocks: [block()],
    produced: [],
    typedChars: 0,
    activeTypingMs: 0,
    switches: 0,
    ...over,
  }
}

describe('parseIngest', () => {
  it('accepts a well formed batch', () => {
    expect(parseIngest(JSON.parse(JSON.stringify(batch())))).toEqual(batch())
  })

  it('rejects a block with neither progress nor active time', () => {
    expect(() => parseIngest({ ...batch(), blocks: [block({ delta: 0, activeMs: 0 })] })).toThrow()
  })

  it('rejects missing or malformed fields', () => {
    expect(() =>
      parseIngest({ ...batch(), blocks: [block({ delta: 0, activeMs: 100 })] }),
    ).not.toThrow()
    expect(() => parseIngest({ ...batch(), blocks: [{ ...block(), firstProgress: 1 }] })).toThrow()
    expect(() => parseIngest({ ...batch(), blocks: [{ ...block(), progress: -1 }] })).toThrow()
  })

  it('rejects a malformed or impossible day', () => {
    expect(() => parseIngest({ ...batch(), day: '2026-12' })).toThrow()
    expect(() => parseIngest({ ...batch(), day: '2026-02-30' })).toThrow()
  })

  it('rejects a slot outside the day', () => {
    expect(() => parseIngest({ ...batch(), slot: 288 })).toThrow()
  })
})

describe('mergeBatch 首读与完成', () => {
  it('records absolute progress and counts the message once', () => {
    const database = db()
    const result = mergeBatch(database, batch(), 1000)
    expect(result.readChars).toBe(100)
    expect(result.completedChars).toBe(100)
    expect(result.messages).toBe(1)
    expect(readStats(database, DAY).today.readChars).toBe(100)
  })

  it('takes the maximum of absolute progress instead of adding duplicates', () => {
    const database = db()
    mergeBatch(database, batch({ blocks: [block({ progress: 60, delta: 60 })] }), 1000)
    // 另一台设备或另一个会话重报同样的进度，不增加读入。
    const duplicate = mergeBatch(
      database,
      batch({
        batchId: 'b2',
        blocks: [block({ sessionId: 's2', progress: 60, delta: 60 })],
      }),
      2000,
    )
    expect(duplicate.readChars).toBe(0)
    const extended = mergeBatch(
      database,
      batch({
        batchId: 'b3',
        blocks: [block({ sessionId: 's1', progress: 80, delta: 20 })],
      }),
      3000,
    )
    expect(extended.readChars).toBe(20)
    expect(readStats(database, DAY).today.readChars).toBe(80)
  })

  it('completes once at the ratio and keeps the same-state tail as read', () => {
    const database = db()
    const first = mergeBatch(
      database,
      batch({ blocks: [block({ progress: 90, delta: 90 })] }),
      1000,
    )
    expect(first.completedChars).toBe(0)
    const complete = mergeBatch(
      database,
      batch({
        batchId: 'b2',
        blocks: [block({ progress: Math.floor(COMPLETE_RATIO * 100) + 1, delta: 6 })],
      }),
      2000,
    )
    expect(complete.completedChars).toBe(100)
    const tail = mergeBatch(
      database,
      batch({
        batchId: 'b3',
        blocks: [block({ progress: 100, delta: 4, activeMs: 300 })],
      }),
      3000,
    )
    expect(tail.readChars).toBe(4)
    expect(tail.rereadChars).toBe(0)
    expect(tail.revisits).toBe(0)
    expect(tail.activeReadMs).toBe(300)
    expect(tail.activeRereadMs).toBe(0)
  })

  it('counts a message with several paragraphs once', () => {
    const database = db()
    const result = mergeBatch(
      database,
      batch({
        blocks: [
          block({ key: 'm1:0' }),
          block({ key: 'm1:1', chars: 50, progress: 50, delta: 50 }),
        ],
      }),
      1000,
    )
    expect(result.messages).toBe(1)
  })
})

describe('mergeBatch 回读与重读', () => {
  it('classifies completed content increments after completion as rereads', () => {
    const database = db()
    mergeBatch(
      database,
      batch({ blocks: [block({ progress: 100, delta: 100, activeMs: 5000 })] }),
      1000,
    )
    // 新状态从零开始重看：绝对进度低于全局最大值，全部算回读。
    const reread = mergeBatch(
      database,
      batch({
        batchId: 'b2',
        blocks: [
          block({ sessionId: 's2', progress: 30, delta: 30, activeMs: 900, firstProgress: true }),
        ],
      }),
      2000,
    )
    expect(reread.readChars).toBe(0)
    expect(reread.rereadChars).toBe(30)
    expect(reread.revisits).toBe(1)
    expect(reread.activeReadMs).toBe(0)
    expect(reread.activeRereadMs).toBe(900)
    const again = mergeBatch(
      database,
      batch({
        batchId: 'b3',
        blocks: [block({ sessionId: 's2', progress: 40, delta: 10, activeMs: 300 })],
      }),
      3000,
    )
    expect(again.rereadChars).toBe(10)
    expect(again.revisits).toBe(0)
    const today = readStats(database, DAY).today
    expect(today.readChars).toBe(100)
    expect(today.rereadChars).toBe(40)
    expect(today.revisits).toBe(1)
    expect(today.activeRereadMs).toBe(1200)
  })

  it('does not count a revisit without the first-progress marker', () => {
    const database = db()
    mergeBatch(database, batch(), 1000)
    const result = mergeBatch(
      database,
      batch({
        batchId: 'b2',
        blocks: [block({ progress: 20, delta: 20, firstProgress: false })],
      }),
      2000,
    )
    expect(result.rereadChars).toBe(20)
    expect(result.revisits).toBe(0)
  })

  it('keeps pre-completion duplicate progress out of rereads', () => {
    const database = db()
    mergeBatch(database, batch({ blocks: [block({ progress: 40, delta: 40 })] }), 1000)
    const other = mergeBatch(
      database,
      batch({
        batchId: 'b2',
        blocks: [block({ sessionId: 's2', progress: 20, delta: 20, firstProgress: true })],
      }),
      2000,
    )
    expect(other.readChars).toBe(0)
    expect(other.rereadChars).toBe(0)
    expect(other.revisits).toBe(0)
  })

  it('classifies time by the stored completion state', () => {
    const database = db()
    mergeBatch(
      database,
      batch({ blocks: [block({ progress: 40, delta: 40, activeMs: 1000 })] }),
      1000,
    )
    const partial = mergeBatch(
      database,
      batch({
        batchId: 'b2',
        blocks: [block({ progress: 40, delta: 0, activeMs: 200 })],
      }),
      2000,
    )
    expect(partial.activeReadMs).toBe(200)
    mergeBatch(
      database,
      batch({
        batchId: 'b3',
        blocks: [block({ progress: 100, delta: 60, activeMs: 1000 })],
      }),
      3000,
    )
    const completedTail = mergeBatch(
      database,
      batch({
        batchId: 'b4',
        blocks: [block({ progress: 100, delta: 0, activeMs: 150 })],
      }),
      4000,
    )
    expect(completedTail.activeRereadMs).toBe(150)
    expect(completedTail.activeReadMs).toBe(0)
  })
})

describe('mergeBatch 去重与其它字段', () => {
  it('ignores repeated batch ids', () => {
    const database = db()
    mergeBatch(database, batch(), 1000)
    const again = mergeBatch(database, batch(), 2000)
    expect(again.readChars).toBe(0)
    expect(readStats(database, DAY).today.readChars).toBe(100)
  })

  it('does not create a row or message for attention-only content', () => {
    const database = db()
    mergeBatch(database, batch({ blocks: [block({ progress: 0, delta: 0, activeMs: 60 })] }), 1000)
    const today = readStats(database, DAY).today
    expect(today.readChars).toBe(0)
    expect(today.messages).toBe(0)
    expect(today.activeReadMs).toBe(60)
    expect(database.prepare('SELECT COUNT(*) AS n FROM blocks').get()?.['n']).toBe(0)
  })

  it('refreshes last activity of existing paragraphs on attention-only batches', () => {
    const database = db()
    mergeBatch(database, batch({ blocks: [block({ progress: 40, delta: 40 })] }), 1000)
    mergeBatch(
      database,
      batch({
        batchId: 'b2',
        blocks: [block({ progress: 40, delta: 0, activeMs: 500 })],
      }),
      9000,
    )
    const row = database.prepare('SELECT last_at, read_chars FROM blocks').get()
    expect(row?.['last_at']).toBe(9000)
    expect(row?.['read_chars']).toBe(40)
  })

  it('never creates a row from an attention-only batch even with stale progress', () => {
    const database = db()
    const result = mergeBatch(
      database,
      batch({
        blocks: [block({ progress: 99, delta: 0, activeMs: 500 })],
      }),
      1000,
    )
    expect(result.readChars).toBe(0)
    expect(result.messages).toBe(0)
    expect(result.activeReadMs).toBe(500)
    expect(readStats(database, DAY).today.messages).toBe(0)
    expect(database.prepare('SELECT COUNT(*) AS n FROM blocks').get()?.['n']).toBe(0)
  })

  it('applies progress that arrived without an increment in the same batch', () => {
    const database = db()
    mergeBatch(database, batch({ blocks: [block({ progress: 96, delta: 96 })] }), 1000)
    const tail = mergeBatch(
      database,
      batch({
        batchId: 'b2',
        blocks: [block({ progress: 97, delta: 0, activeMs: 500 })],
      }),
      2000,
    )
    expect(tail.readChars).toBe(1)
    expect(tail.rereadChars).toBe(0)
    expect(tail.activeReadMs).toBe(500)
    expect(tail.activeRereadMs).toBe(0)
  })

  it('accumulates typing and switches and writes the slot', () => {
    const database = db()
    mergeBatch(database, batch({ slot: 7, blocks: [block({ progress: 100 })] }), 1000)
    const result = mergeBatch(
      database,
      batch({
        batchId: 'b2',
        slot: 7,
        blocks: [],
        typedChars: 12,
        activeTypingMs: 1500,
        switches: 2,
      }),
      2000,
    )
    expect(result.messages).toBe(0)
    const today = readStats(database, DAY).today
    expect(today.typedChars).toBe(12)
    expect(today.activeTypingMs).toBe(1500)
    expect(today.switches).toBe(2)
    const slots = readStats(database, DAY).slots
    expect(slots[0]).toEqual({
      slot: 7,
      readChars: 100,
      rereadChars: 0,
      typedChars: 12,
      activeReadMs: 0,
      activeRereadMs: 0,
      activeTypingMs: 1500,
      switches: 2,
    })
  })

  it('keeps separate days apart', () => {
    const database = db()
    mergeBatch(database, batch(), 1000)
    mergeBatch(
      database,
      batch({
        batchId: 'b2',
        day: '2026-12-07',
        blocks: [block({ key: 'm2:0', message: 'm2' })],
      }),
      2000,
    )
    const stats = readStats(database, DAY)
    expect(stats.today.readChars).toBe(100)
    expect(stats.total.readChars).toBe(200)
    expect(stats.days.map((row) => row.day)).toEqual([DAY])
  })
})

describe('mergeBatch 会话贡献与 AI 产出', () => {
  it('credits session and project updates where the read grew', () => {
    const database = db()
    mergeBatch(database, batch({ blocks: [block({ sessionId: 's1', project: '/a' })] }), 1000)
    const stats = readStats(database, DAY)
    expect(stats.sessions[0]).toMatchObject({
      sessionId: 's1',
      project: '/a',
      readChars: 100,
      messages: 1,
    })
    expect(stats.projects[0]).toMatchObject({
      project: '/a',
      readChars: 100,
      messages: 1,
      sessions: 1,
    })
    // 会话目录晚到后补齐项目。
    mergeBatch(
      database,
      batch({
        batchId: 'b2',
        blocks: [block({ sessionId: 's1', project: '/b', progress: 100, delta: 0, activeMs: 100 })],
      }),
      2000,
    )
    expect(readStats(database, DAY).sessions[0]?.project).toBe('/b')
  })

  it('does not create a session row for duplicate progress on another session', () => {
    const database = db()
    mergeBatch(database, batch({ blocks: [block({ sessionId: 's1' })] }), 1000)
    mergeBatch(
      database,
      batch({
        batchId: 'b2',
        blocks: [block({ sessionId: 'fork', progress: 50, delta: 50, firstProgress: true })],
      }),
      2000,
    )
    expect(readStats(database, DAY).sessions.map((row) => row.sessionId)).toEqual(['s1'])
  })

  it('records produced characters per message without counting messages', () => {
    const database = db()
    mergeBatch(database, batch({ blocks: [], produced: [{ message: 'm1', chars: 100 }] }), 1000)
    expect(readStats(database, DAY).producedChars).toBe(100)
    expect(readStats(database, DAY).total.messages).toBe(0)
    mergeBatch(
      database,
      batch({
        batchId: 'b2',
        blocks: [],
        produced: [
          { message: 'm1', chars: 60 },
          { message: 'm2', chars: 50 },
        ],
      }),
      2000,
    )
    expect(readStats(database, DAY).producedChars).toBe(150)
  })
})

describe('prune', () => {
  it('drops paragraph and session state but keeps the day totals', () => {
    const database = db()
    mergeBatch(database, batch(), 1000)
    prune(database, 1000 + 30 * 24 * 60 * 60 * 1000, DAY)
    expect(database.prepare('SELECT COUNT(*) AS n FROM blocks').get()?.['n']).toBe(0)
    expect(database.prepare('SELECT COUNT(*) AS n FROM sessions').get()?.['n']).toBe(0)
    expect(readStats(database, DAY).today.readChars).toBe(100)
  })

  it('limits session and project rankings to the recent window', () => {
    const database = db()
    const base = Date.UTC(2026, 11, 6)
    mergeBatch(
      database,
      batch({
        day: '2026-12-06',
        blocks: [block({ key: 'm1:0', sessionId: 's1', project: '/p', progress: 100, delta: 100 })],
      }),
      base,
    )
    const later = Date.UTC(2026, 11, 21)
    mergeBatch(
      database,
      batch({
        batchId: 'b2',
        day: '2026-12-21',
        blocks: [
          block({
            key: 'm2:0',
            message: 'm2',
            sessionId: 's1',
            project: '/p',
            chars: 100,
            progress: 5,
            delta: 5,
          }),
        ],
      }),
      later,
    )
    prune(database, later + 1, '2026-12-21')
    const stats = readStats(database, '2026-12-21')
    expect(stats.sessions.map((row) => row.sessionId)).toEqual(['s1'])
    expect(stats.sessions[0]?.readChars).toBe(5)
    expect(stats.sessions[0]?.messages).toBe(1)
    expect(stats.projects[0]).toMatchObject({
      project: '/p',
      readChars: 5,
      messages: 1,
      sessions: 1,
    })
  })

  it('keeps a message from being counted again after its paragraphs are pruned', () => {
    const database = db()
    mergeBatch(database, batch(), 1000)
    const later = 1000 + 30 * 24 * 60 * 60 * 1000
    prune(database, later, DAY)
    const again = mergeBatch(
      database,
      batch({
        batchId: 'b2',
        blocks: [block({ progress: 100, delta: 100, firstProgress: true })],
      }),
      later,
    )
    expect(again.messages).toBe(0)
    expect(readStats(database, DAY).today.messages).toBe(1)
  })
})
