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
  return { key: 's1:n1:0', message: 's1:n1', sessionId: 's1', chars: 100, delta: 100, activeMs: 0, roundId: 'r1', project: '', ...over }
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

  it('accepts a fractional delta and rounds it', () => {
    // 进度条是浮点估算，一个舍入误差不能让整批上报永久失败。
    const parsed = parseIngest({ ...batch(), blocks: [block({ delta: 5.01 })] })
    expect(parsed.blocks[0]?.delta).toBe(5)
  })

  it('rejects a block with neither progress nor attention', () => {
    expect(() => parseIngest({ ...batch(), blocks: [block({ delta: 0, activeMs: 0 })] })).toThrow()
  })

  it('accepts an attention-only block', () => {
    expect(() => parseIngest({ ...batch(), blocks: [block({ delta: 0, activeMs: 200 })] })).not.toThrow()
  })

  it('rejects a malformed or impossible day', () => {
    expect(() => parseIngest({ ...batch(), day: '2026-12' })).toThrow()
    expect(() => parseIngest({ ...batch(), day: '2026-99-99' })).toThrow()
    expect(() => parseIngest({ ...batch(), day: '2026-02-30' })).toThrow()
  })

  it('rejects a slot outside the day', () => {
    expect(() => parseIngest({ ...batch(), slot: 288 })).toThrow()
    expect(() => parseIngest({ ...batch(), slot: -1 })).toThrow()
  })

  it('rejects a block without a round id', () => {
    expect(() => parseIngest({ ...batch(), blocks: [{ key: 'k', message: 'm', chars: 10, delta: 5 }] })).toThrow()
  })

  it('rejects malformed produced entries', () => {
    expect(() => parseIngest({ ...batch(), produced: undefined })).toThrow()
    expect(() => parseIngest({ ...batch(), produced: [{ message: 'm', chars: 0 }] })).toThrow()
  })

  it('rejects a body that is not an object', () => {
    expect(() => parseIngest(null)).toThrow()
    expect(() => parseIngest('x')).toThrow()
  })
})

describe('mergeBatch 首读', () => {
  it('takes the delta as read characters and counts the message once', () => {
    const database = db()
    const result = mergeBatch(database, batch(), 1000)
    expect(result.readChars).toBe(100)
    expect(result.completedChars).toBe(100)
    expect(result.messages).toBe(1)
    expect(readStats(database, DAY).today.readChars).toBe(100)
  })

  it('counts a message with several paragraphs only once', () => {
    const database = db()
    const result = mergeBatch(database, batch({
      blocks: [block({ key: 's1:n1:0' }), block({ key: 's1:n1:1', chars: 50, delta: 50 })],
    }), 1000)
    expect(result.messages).toBe(1)
  })

  it('counts a second message separately', () => {
    const database = db()
    mergeBatch(database, batch(), 1000)
    const result = mergeBatch(database, batch({
      batchId: 'b2',
      blocks: [block({ key: 's1:n2:0', message: 's1:n2' })],
    }), 2000)
    expect(result.messages).toBe(1)
  })

  it('accumulates partial reads and stops at the character count', () => {
    const database = db()
    mergeBatch(database, batch({ blocks: [block({ delta: 40 })] }), 1000)
    const second = mergeBatch(database, batch({ batchId: 'b2', blocks: [block({ delta: 90 })] }), 2000)
    expect(second.readChars).toBe(60)
    expect(readStats(database, DAY).today.readChars).toBe(100)
  })

  it('marks complete only at the ratio of the whole block', () => {
    const database = db()
    const short = Math.floor(COMPLETE_RATIO * 100) - 1
    mergeBatch(database, batch({ blocks: [block({ delta: short })] }), 1000)
    expect(readStats(database, DAY).today.completedChars).toBe(0)
    mergeBatch(database, batch({ batchId: 'b2', blocks: [block({ delta: 5 })] }), 2000)
    expect(readStats(database, DAY).today.completedChars).toBe(100)
  })
})

function completedDb(): DatabaseSync {
  const database = db()
  mergeBatch(database, batch(), 1000)
  return database
}

describe('mergeBatch 读完与新轮次', () => {
  it('keeps the tail of the same round as read characters', () => {
    // 达到完成阈值后同一轮继续补齐到上限，仍属于首读。
    const database = db()
    mergeBatch(database, batch({ blocks: [block({ delta: 96 })] }), 1000)
    const result = mergeBatch(database, batch({ batchId: 'b2', blocks: [block({ delta: 4 })] }), 2000)
    expect(result.readChars).toBe(4)
    expect(result.rereadChars).toBe(0)
    expect(result.revisits).toBe(0)
    expect(result.activeRereadMs).toBe(0)
    expect(readStats(database, DAY).today.readChars).toBe(100)
  })

  it('caps same-round tail progress at the character count', () => {
    const database = completedDb()
    const result = mergeBatch(database, batch({ batchId: 'b2', blocks: [block({ delta: 40 })] }), 2000)
    expect(result.readChars).toBe(0)
    expect(result.rereadChars).toBe(0)
    expect(readStats(database, DAY).today.revisits).toBe(0)
  })

  it('counts one re-read when the paragraph state was rebuilt', () => {
    const database = completedDb()
    const result = mergeBatch(database, batch({
      batchId: 'b2',
      blocks: [block({ roundId: 'r2' })],
    }), 2000)
    expect(result.rereadChars).toBe(100)
    expect(result.revisits).toBe(1)
  })

  it('does not count another re-read while the same round keeps reporting', () => {
    const database = completedDb()
    mergeBatch(database, batch({ batchId: 'b2', blocks: [block({ roundId: 'r2', delta: 50 })] }), 2000)
    const again = mergeBatch(database, batch({ batchId: 'b3', blocks: [block({ roundId: 'r2', delta: 50 })] }), 90_000)
    expect(again.revisits).toBe(0)
    expect(again.rereadChars).toBe(50)
  })

  it('does not count a new round for a paragraph that was never finished', () => {
    const database = db()
    mergeBatch(database, batch({ blocks: [block({ delta: 40 })] }), 1000)
    const result = mergeBatch(database, batch({ batchId: 'b2', blocks: [block({ roundId: 'r2', delta: 40 })] }), 90_000)
    expect(result.revisits).toBe(0)
    expect(result.readChars).toBe(40)
  })

  it('never invents a re-read out of arrival delay, whatever the order', () => {
    // 客户端一次只发一个请求，正常不会乱序；但延迟重试可能让批次晚到，
    // 那时不能凭空多出一次重读。读入与回读按轮次与完成状态归类，晚到的批次不会凭空制造重读。
    const forward = db()
    mergeBatch(forward, batch({ blocks: [block({ delta: 95 })] }), 1000)
    mergeBatch(forward, batch({ batchId: 'b2', blocks: [block({ delta: 10 })] }), 2000)
    const backward = db()
    mergeBatch(backward, batch({ blocks: [block({ delta: 10 })] }), 2000)
    mergeBatch(backward, batch({ batchId: 'b2', blocks: [block({ delta: 95 })] }), 1000)
    expect(readStats(forward, DAY).today.revisits).toBe(0)
    expect(readStats(backward, DAY).today.revisits).toBe(0)
    // 无论哪种顺序，读入都不会超过内容总量。
    expect(readStats(forward, DAY).today.readChars).toBeLessThanOrEqual(100)
    expect(readStats(backward, DAY).today.readChars).toBeLessThanOrEqual(100)
  })
})

describe('mergeBatch 去重', () => {
  it('ignores a repeated batch id', () => {
    const database = db()
    mergeBatch(database, batch(), 1000)
    const again = mergeBatch(database, batch(), 2000)
    expect(again.readChars).toBe(0)
    expect(readStats(database, DAY).today.readChars).toBe(100)
  })

  it('applies a new batch id even when the content repeats', () => {
    const database = db()
    mergeBatch(database, batch({ blocks: [block({ delta: 50 })] }), 1000)
    const again = mergeBatch(database, batch({ batchId: 'b2', blocks: [block({ delta: 50 })] }), 2000)
    expect(again.readChars).toBe(50)
  })
})

describe('mergeBatch 其他字段', () => {
  it('accumulates typing and switches', () => {
    const database = db()
    mergeBatch(database, batch({ typedChars: 12, activeTypingMs: 1500, switches: 2 }), 1000)
    const stats = readStats(database, DAY)
    const today = stats.today
    expect(today.typedChars).toBe(12)
    expect(today.activeTypingMs).toBe(1500)
    expect(stats.total.activeTypingMs).toBe(1500)
    expect(today.switches).toBe(2)
  })

  it('classifies time and characters together by the paragraph round', () => {
    const database = db()
    const first = mergeBatch(database, batch({ blocks: [block({ delta: 100, activeMs: 10_000 })] }), 1000)
    expect(first.readChars).toBe(100)
    expect(first.activeReadMs).toBe(10_000)
    expect(first.activeRereadMs).toBe(0)
    // 同一轮读完后的时间仍记首读。
    const tail = mergeBatch(database, batch({
      batchId: 'b2',
      blocks: [block({ delta: 30, activeMs: 2500 })],
    }), 2000)
    expect(tail.rereadChars).toBe(0)
    expect(tail.activeReadMs).toBe(2500)
    expect(tail.activeRereadMs).toBe(0)
    // 状态重建出的新轮次，增量与时间都记回读。
    const reread = mergeBatch(database, batch({
      batchId: 'b3',
      blocks: [block({ roundId: 'r2', delta: 30, activeMs: 800 })],
    }), 3000)
    expect(reread.rereadChars).toBe(30)
    expect(reread.revisits).toBe(1)
    expect(reread.activeReadMs).toBe(0)
    expect(reread.activeRereadMs).toBe(800)
    const today = readStats(database, DAY).today
    expect(today.activeReadMs).toBe(12_500)
    expect(today.activeRereadMs).toBe(800)
  })

  it('classifies attention-only entries by the stored round without touching state', () => {
    const database = db()
    mergeBatch(database, batch(), 1000)
    const sameRound = mergeBatch(database, batch({
      batchId: 'b2',
      blocks: [block({ delta: 0, activeMs: 400 })],
    }), 2000)
    expect(sameRound.activeReadMs).toBe(400)
    expect(sameRound.activeRereadMs).toBe(0)
    expect(readStats(database, DAY).today.revisits).toBe(0)
    const newRound = mergeBatch(database, batch({
      batchId: 'b3',
      blocks: [block({ roundId: 'r2', delta: 0, activeMs: 300 })],
    }), 3000)
    expect(newRound.activeRereadMs).toBe(300)
    expect(newRound.revisits).toBe(0)
    expect(newRound.rereadChars).toBe(0)
    // 只有时间的新轮次不更新轮次标识，第一次正增量才计一次重读。
    const visit = mergeBatch(database, batch({
      batchId: 'b4',
      blocks: [block({ roundId: 'r2', delta: 20, activeMs: 100 })],
    }), 4000)
    expect(visit.revisits).toBe(1)
    expect(visit.rereadChars).toBe(20)
    expect(visit.activeRereadMs).toBe(100)
    expect(readStats(database, DAY).today.revisits).toBe(1)
  })

  it('records attention without creating a paragraph row or message', () => {
    const database = db()
    mergeBatch(database, batch({ blocks: [block({ delta: 0, activeMs: 60 })] }), 1000)
    const today = readStats(database, DAY).today
    expect(today.readChars).toBe(0)
    expect(today.messages).toBe(0)
    expect(today.activeReadMs).toBe(60)
    const rows = database.prepare('SELECT COUNT(*) AS n FROM blocks').get()
    expect(rows?.['n']).toBe(0)
  })

  it('refreshes the last activity of an existing paragraph on attention-only batches', () => {
    const database = db()
    mergeBatch(database, batch({ blocks: [block({ delta: 40 })] }), 1000)
    mergeBatch(database, batch({
      batchId: 'b2',
      blocks: [block({ delta: 0, activeMs: 500 })],
    }), 9000)
    const row = database.prepare('SELECT last_at, read_chars FROM blocks').get()
    expect(row?.['last_at']).toBe(9000)
    expect(row?.['read_chars']).toBe(40)
  })

  it('writes the five minute slot', () => {
    const database = db()
    mergeBatch(database, batch({ slot: 7, blocks: [block({ activeMs: 1234 })], typedChars: 5, activeTypingMs: 900 }), 1000)
    const slots = readStats(database, DAY).slots
    expect(slots).toHaveLength(1)
    expect(slots[0]).toEqual({
      slot: 7, readChars: 100, rereadChars: 0, typedChars: 5,
      activeReadMs: 1234, activeRereadMs: 0, activeTypingMs: 900, switches: 0,
    })
  })

  it('keeps separate days apart', () => {
    const database = db()
    mergeBatch(database, batch(), 1000)
    mergeBatch(database, batch({
      batchId: 'b2',
      day: '2026-12-07',
      blocks: [block({ key: 's1:n9:0', message: 's1:n9' })],
    }), 2000)
    const stats = readStats(database, DAY)
    expect(stats.today.readChars).toBe(100)
    expect(stats.total.readChars).toBe(200)
    expect(stats.days.map(row => row.day)).toEqual([DAY])
  })
})

describe('mergeBatch AI 产出', () => {
  it('records produced characters per message without counting messages', () => {
    const database = db()
    mergeBatch(database, batch({ blocks: [], produced: [{ message: 'm1', chars: 100 }] }), 1000)
    expect(readStats(database, DAY).producedChars).toBe(100)
    expect(readStats(database, DAY).total.messages).toBe(0)
    mergeBatch(database, batch({
      batchId: 'b2',
      blocks: [],
      produced: [{ message: 'm1', chars: 60 }, { message: 'm2', chars: 50 }],
    }), 2000)
    // 同一条消息取较大的产出量，另一条消息累加。
    expect(readStats(database, DAY).producedChars).toBe(150)
  })
})

describe('prune', () => {
  it('drops paragraph state but keeps the day totals', () => {
    const database = db()
    mergeBatch(database, batch(), 1000)
    prune(database, 1000 + 30 * 24 * 60 * 60 * 1000, DAY)
    const blocks = database.prepare('SELECT COUNT(*) AS n FROM blocks').get()
    expect(blocks?.['n']).toBe(0)
    expect(readStats(database, DAY).today.readChars).toBe(100)
  })

  it('keeps a message from being counted again after its paragraphs are pruned', () => {
    const database = db()
    mergeBatch(database, batch(), 1000)
    prune(database, 1000 + 30 * 24 * 60 * 60 * 1000, DAY)
    // 段落状态没了，同一条消息重新被读到，消息数不应该再加一。
    const again = mergeBatch(database, batch({
      batchId: 'b2',
      blocks: [block({ roundId: 'r9', delta: 30 })],
    }), 1000 + 40 * 24 * 60 * 60 * 1000)
    expect(again.messages).toBe(0)
    expect(readStats(database, DAY).today.messages).toBe(1)
  })
})