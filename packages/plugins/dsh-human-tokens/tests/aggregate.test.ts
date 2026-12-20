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
      {
        key: 's1:n1:0',
        message: 's1:n1',
        sessionId: 's1',
        chars: 100,
        progress: 100,
        delta: 100,
        activeMs: 0,
        firstProgress: false,
        project: '/home/plusls/work/a',
      },
    ],
    produced: [],
    typedChars: 0,
    activeTypingMs: 0,
    switches: 0,
    ...over,
  }
}

describe('按会话与项目聚合', () => {
  it('groups read characters by session', () => {
    const db = openDatabase(':memory:')
    mergeBatch(db, batch(), 1000)
    mergeBatch(
      db,
      batch({
        batchId: 'b2',
        blocks: [
          {
            key: 's2:n1:0',
            message: 's2:n1',
            sessionId: 's2',
            chars: 50,
            progress: 50,
            delta: 50,
            activeMs: 0,
            firstProgress: false,
            project: '/home/plusls/work/b',
          },
        ],
      }),
      2000,
    )
    const sessions = readStats(db, DAY).sessions
    expect(sessions.map((row) => row.sessionId).toSorted()).toEqual(['s1', 's2'])
    expect(sessions.find((row) => row.sessionId === 's1')?.readChars).toBe(100)
    expect(sessions.find((row) => row.sessionId === 's2')?.readChars).toBe(50)
  })

  it('sums every paragraph of one session into that session', () => {
    const db = openDatabase(':memory:')
    mergeBatch(
      db,
      batch({
        blocks: [
          {
            key: 's1:n1:0',
            message: 's1:n1',
            sessionId: 's1',
            chars: 100,
            progress: 100,
            delta: 100,
            activeMs: 0,
            firstProgress: false,
            project: '/p',
          },
          {
            key: 's1:n1:1',
            message: 's1:n1',
            sessionId: 's1',
            chars: 40,
            progress: 40,
            delta: 40,
            activeMs: 0,
            firstProgress: false,
            project: '/p',
          },
        ],
      }),
      1000,
    )
    const session = readStats(db, DAY).sessions[0]
    expect(session?.readChars).toBe(140)
    // 一条消息有多个段落，消息数按消息去重。
    expect(session?.messages).toBe(1)
  })

  it('groups by project across sessions', () => {
    const db = openDatabase(':memory:')
    mergeBatch(db, batch(), 1000)
    mergeBatch(
      db,
      batch({
        batchId: 'b2',
        blocks: [
          {
            key: 's2:n1:0',
            message: 's2:n1',
            sessionId: 's2',
            chars: 100,
            progress: 100,
            delta: 100,
            activeMs: 0,
            firstProgress: false,
            project: '/home/plusls/work/a',
          },
          {
            key: 's3:n1:0',
            message: 's3:n1',
            sessionId: 's3',
            chars: 30,
            progress: 30,
            delta: 30,
            activeMs: 0,
            firstProgress: false,
            project: '/home/plusls/work/b',
          },
        ],
      }),
      2000,
    )
    const projects = readStats(db, DAY).projects
    const a = projects.find((row) => row.project === '/home/plusls/work/a')
    expect(a?.readChars).toBe(200)
    expect(a?.sessions).toBe(2)
    expect(a?.messages).toBe(2)
  })

  it('orders sessions by most recent activity', () => {
    const db = openDatabase(':memory:')
    mergeBatch(
      db,
      batch({
        blocks: [
          {
            key: 's1:n1:0',
            message: 's1:n1',
            sessionId: 's1',
            chars: 100,
            progress: 100,
            delta: 100,
            activeMs: 0,
            firstProgress: false,
            project: '/p',
          },
        ],
      }),
      1000,
    )
    mergeBatch(
      db,
      batch({
        batchId: 'b2',
        blocks: [
          {
            key: 's2:n1:0',
            message: 's2:n1',
            sessionId: 's2',
            chars: 100,
            progress: 100,
            delta: 100,
            activeMs: 0,
            firstProgress: false,
            project: '/p',
          },
        ],
      }),
      5000,
    )
    // 面板只显示前五个，顺序就是「最近碰过」的顺序。
    expect(readStats(db, DAY).sessions.map((row) => row.sessionId)).toEqual(['s2', 's1'])
  })

  it('backfills the project onto earlier paragraphs of the same session', () => {
    const db = openDatabase(':memory:')
    // 界面还没加载出会话目录时，这个段落已经读完并滚出了屏幕，不会再产生增量。
    mergeBatch(
      db,
      batch({
        blocks: [
          {
            key: 's1:n1:0',
            message: 's1:n1',
            sessionId: 's1',
            chars: 100,
            progress: 100,
            delta: 100,
            activeMs: 0,
            firstProgress: false,
            project: '',
          },
        ],
      }),
      1000,
    )
    // 之后同一会话的另一个段落拿到了目录。
    mergeBatch(
      db,
      batch({
        batchId: 'b2',
        blocks: [
          {
            key: 's1:n2:0',
            message: 's1:n2',
            sessionId: 's1',
            chars: 50,
            progress: 50,
            delta: 50,
            activeMs: 0,
            firstProgress: false,
            project: '/home/plusls/work/a',
          },
        ],
      }),
      2000,
    )
    const projects = readStats(db, DAY).projects
    expect(projects.map((row) => row.project)).toEqual(['/home/plusls/work/a'])
    // 两个段落都归到了这个项目。
    expect(projects[0]?.messages).toBe(2)
  })

  it('reports read characters rather than completed characters', () => {
    const db = openDatabase(':memory:')
    // 只读了一部分：读入是 40，读完量是 0，两者不能混用。
    mergeBatch(
      db,
      batch({
        blocks: [
          {
            key: 's1:n1:0',
            message: 's1:n1',
            sessionId: 's1',
            chars: 100,
            progress: 40,
            delta: 40,
            activeMs: 0,
            firstProgress: false,
            project: '/p',
          },
        ],
      }),
      1000,
    )
    const session = readStats(db, DAY).sessions[0]
    expect(session?.readChars).toBe(40)
    expect(session?.completedChars).toBe(0)
    expect(readStats(db, DAY).projects[0]?.readChars).toBe(40)
  })

  it('keeps sessions apart even when their identifiers share a prefix', () => {
    const db = openDatabase(':memory:')
    // DSH 允许自定义会话标识，冒号是合法字符，所以不能按冒号截断。
    mergeBatch(
      db,
      batch({
        blocks: [
          {
            key: 'team:a:n1:0',
            message: 'team:a:n1',
            sessionId: 'team:a',
            chars: 100,
            progress: 100,
            delta: 100,
            activeMs: 0,
            firstProgress: false,
            project: '/p',
          },
        ],
      }),
      1000,
    )
    mergeBatch(
      db,
      batch({
        batchId: 'b2',
        blocks: [
          {
            key: 'team:b:n1:0',
            message: 'team:b:n1',
            sessionId: 'team:b',
            chars: 50,
            progress: 50,
            delta: 50,
            activeMs: 0,
            firstProgress: false,
            project: '/p',
          },
        ],
      }),
      2000,
    )
    expect(
      readStats(db, DAY)
        .sessions.map((row) => row.sessionId)
        .toSorted(),
    ).toEqual(['team:a', 'team:b'])
  })

  it('orders many sessions by most recent activity, newest first', () => {
    const db = openDatabase(':memory:')
    for (let index = 0; index < 7; index += 1) {
      mergeBatch(
        db,
        batch({
          batchId: `b${index}`,
          blocks: [
            {
              key: `s${index}:n1:0`,
              message: `s${index}:n1`,
              sessionId: `s${index}`,
              chars: 100,
              progress: 100,
              delta: 100,
              activeMs: 0,
              firstProgress: false,
              project: '/p',
            },
          ],
        }),
        1000 + index * 1000,
      )
    }
    const sessions = readStats(db, DAY).sessions
    // 面板只显示前五个，顺序必须是最新在前，而不是按读入量。
    expect(sessions.map((row) => row.sessionId)).toEqual(['s6', 's5', 's4', 's3', 's2', 's1', 's0'])
  })

  it('leaves a paragraph without a project out of the project rows', () => {
    const db = openDatabase(':memory:')
    mergeBatch(
      db,
      batch({
        blocks: [
          {
            key: 's1:n1:0',
            message: 's1:n1',
            sessionId: 's1',
            chars: 100,
            progress: 100,
            delta: 100,
            activeMs: 0,
            firstProgress: false,
            project: '',
          },
        ],
      }),
      1000,
    )
    expect(readStats(db, DAY).projects).toEqual([])
    expect(readStats(db, DAY).sessions).toHaveLength(1)
  })

  it('keeps the project that arrives later', () => {
    const db = openDatabase(':memory:')
    // 界面刚加载时会话目录还没拿到，此时上报的项目是空的。
    mergeBatch(
      db,
      batch({
        blocks: [
          {
            key: 's1:n1:0',
            message: 's1:n1',
            sessionId: 's1',
            chars: 100,
            progress: 40,
            delta: 40,
            activeMs: 0,
            firstProgress: false,
            project: '',
          },
        ],
      }),
      1000,
    )
    mergeBatch(
      db,
      batch({
        batchId: 'b2',
        blocks: [
          {
            key: 's1:n1:0',
            message: 's1:n1',
            sessionId: 's1',
            chars: 100,
            progress: 60,
            delta: 60,
            activeMs: 0,
            firstProgress: false,
            project: '/home/plusls/work/a',
          },
        ],
      }),
      2000,
    )
    const projects = readStats(db, DAY).projects
    expect(projects.map((row) => row.project)).toEqual(['/home/plusls/work/a'])
  })

  it('does not overwrite a known project with an empty one', () => {
    const db = openDatabase(':memory:')
    mergeBatch(db, batch(), 1000)
    mergeBatch(
      db,
      batch({
        batchId: 'b2',
        blocks: [
          {
            key: 's1:n1:0',
            message: 's1:n1',
            sessionId: 's1',
            chars: 100,
            progress: 10,
            delta: 10,
            activeMs: 0,
            firstProgress: false,
            project: '',
          },
        ],
      }),
      2000,
    )
    expect(readStats(db, DAY).projects[0]?.project).toBe('/home/plusls/work/a')
  })
})
