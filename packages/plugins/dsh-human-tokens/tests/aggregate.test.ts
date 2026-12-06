import { describe, expect, it } from 'vitest'
import { openDatabase } from '../src/host/db.ts'
import { mergeBatch } from '../src/host/merge.ts'
import { readStats } from '../src/host/stats.ts'
import type { IngestBatch } from '../src/host/records.ts'

const DAY = '2026-12-06'

function batch(over: Partial<IngestBatch> = {}): IngestBatch {
  return {
    batchId: 'b1',
    day: DAY,
    slot: 0,
    blocks: [
      { key: 's1:n1:0', message: 's1:n1', chars: 100, delta: 100, roundId: 'r1', project: '/home/plusls/work/a' },
    ],
    typedChars: 0,
    visibleMs: 0,
    switches: 0,
    ...over,
  }
}

describe('按会话与项目聚合', () => {
  it('groups read characters by session', () => {
    const db = openDatabase(':memory:')
    mergeBatch(db, batch(), 1000)
    mergeBatch(db, batch({
      batchId: 'b2',
      blocks: [{ key: 's2:n1:0', message: 's2:n1', chars: 50, delta: 50, roundId: 'r1', project: '/home/plusls/work/b' }],
    }), 2000)
    const sessions = readStats(db, DAY).sessions
    expect(sessions.map(row => row.sessionId).toSorted()).toEqual(['s1', 's2'])
    expect(sessions.find(row => row.sessionId === 's1')?.readChars).toBe(100)
    expect(sessions.find(row => row.sessionId === 's2')?.readChars).toBe(50)
  })

  it('sums every paragraph of one session into that session', () => {
    const db = openDatabase(':memory:')
    mergeBatch(db, batch({
      blocks: [
        { key: 's1:n1:0', message: 's1:n1', chars: 100, delta: 100, roundId: 'r1', project: '/p' },
        { key: 's1:n1:1', message: 's1:n1', chars: 40, delta: 40, roundId: 'r1', project: '/p' },
      ],
    }), 1000)
    const session = readStats(db, DAY).sessions[0]
    expect(session?.readChars).toBe(140)
    // 一条消息有多个段落，消息数按消息去重。
    expect(session?.messages).toBe(1)
  })

  it('groups by project across sessions', () => {
    const db = openDatabase(':memory:')
    mergeBatch(db, batch(), 1000)
    mergeBatch(db, batch({
      batchId: 'b2',
      blocks: [
        { key: 's2:n1:0', message: 's2:n1', chars: 100, delta: 100, roundId: 'r1', project: '/home/plusls/work/a' },
        { key: 's3:n1:0', message: 's3:n1', chars: 30, delta: 30, roundId: 'r1', project: '/home/plusls/work/b' },
      ],
    }), 2000)
    const projects = readStats(db, DAY).projects
    const a = projects.find(row => row.project === '/home/plusls/work/a')
    expect(a?.readChars).toBe(200)
    expect(a?.sessions).toBe(2)
    expect(a?.messages).toBe(2)
  })

  it('leaves a paragraph without a project out of the project rows', () => {
    const db = openDatabase(':memory:')
    mergeBatch(db, batch({
      blocks: [{ key: 's1:n1:0', message: 's1:n1', chars: 100, delta: 100, roundId: 'r1', project: '' }],
    }), 1000)
    expect(readStats(db, DAY).projects).toEqual([])
    expect(readStats(db, DAY).sessions).toHaveLength(1)
  })

  it('keeps the project that arrives later', () => {
    const db = openDatabase(':memory:')
    // 界面刚加载时会话目录还没拿到，此时上报的项目是空的。
    mergeBatch(db, batch({
      blocks: [{ key: 's1:n1:0', message: 's1:n1', chars: 100, delta: 40, roundId: 'r1', project: '' }],
    }), 1000)
    mergeBatch(db, batch({
      batchId: 'b2',
      blocks: [{ key: 's1:n1:0', message: 's1:n1', chars: 100, delta: 60, roundId: 'r1', project: '/home/plusls/work/a' }],
    }), 2000)
    const projects = readStats(db, DAY).projects
    expect(projects.map(row => row.project)).toEqual(['/home/plusls/work/a'])
  })

  it('does not overwrite a known project with an empty one', () => {
    const db = openDatabase(':memory:')
    mergeBatch(db, batch(), 1000)
    mergeBatch(db, batch({ batchId: 'b2', blocks: [
      { key: 's1:n1:0', message: 's1:n1', chars: 100, delta: 10, roundId: 'r1', project: '' },
    ] }), 2000)
    expect(readStats(db, DAY).projects[0]?.project).toBe('/home/plusls/work/a')
  })
})