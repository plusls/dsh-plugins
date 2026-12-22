import { describe, expect, it, vi } from 'vitest'
import { openDatabase } from '../src/host/db.ts'
import { ProducedCache, type ProducedSessionSource } from '../src/host/produced.ts'
import { DAY_MS } from '../src/host/retention.ts'
import { assistantEvent, titleEvent } from './helpers.ts'

const DAY0 = Date.UTC(2026, 11, 20, 0, 0, 0)

function source(
  readEvents: ProducedSessionSource['readEvents'],
  revision: () => Promise<string | undefined>,
  live = false,
): ProducedSessionSource {
  return {
    readEvents,
    statRevision: revision,
    isLive: () => live,
  }
}

describe('ProducedCache persistence', () => {
  it('reuses cached days and title when the session revision matches without reading the log', async () => {
    const db = openDatabase(':memory:')
    const events = [
      titleEvent(0, DAY0 + 1000, '会话标题'),
      assistantEvent(1, DAY0 + 2000, [{ type: 'text', text: '你好' }]),
      assistantEvent(2, DAY0 + 2 * DAY_MS + 1000, [{ type: 'text', text: 'world' }]),
    ]
    const first = new ProducedCache(
      db,
      source(
        async () => events,
        async () => 'rev-1',
      ),
      () => DAY0 + 3 * DAY_MS,
    )
    const initial = await first.summary(['s1'], 0)
    expect(initial.total).toEqual({ huks: 3, messages: 2 })
    const rows = db
      .prepare(
        'SELECT day_start_ms, huks, messages FROM cache_output_huk_days WHERE session_id = ? ORDER BY day_start_ms',
      )
      .all('s1')
    expect(rows).toEqual([
      { day_start_ms: DAY0, huks: 2, messages: 1 },
      { day_start_ms: DAY0 + 2 * DAY_MS, huks: 1, messages: 1 },
    ])

    let reads = 0
    const second = new ProducedCache(
      db,
      source(
        async () => {
          reads += 1
          throw new Error('缓存命中时不应该读取日志')
        },
        async () => 'rev-1',
      ),
      () => DAY0 + 3 * DAY_MS,
    )
    const cached = await second.summary(['s1'], 0)
    expect(reads).toBe(0)
    expect(cached.total).toEqual({ huks: 3, messages: 2 })
    expect(cached.titles.get('s1')).toBe('会话标题')
  })

  it('rebuilds and replaces days when the revision changes', async () => {
    const db = openDatabase(':memory:')
    const first = new ProducedCache(
      db,
      source(
        async () => [assistantEvent(0, DAY0 + 1000, [{ type: 'text', text: '你好' }])],
        async () => 'rev-1',
      ),
      () => DAY0 + 2 * DAY_MS,
    )
    expect((await first.summary(['s1'], 0)).total).toEqual({ huks: 2, messages: 1 })

    let reads = 0
    const second = new ProducedCache(
      db,
      source(
        async () => {
          reads += 1
          return [
            assistantEvent(0, DAY0 + 1000, [{ type: 'text', text: '你好' }]),
            assistantEvent(1, DAY0 + DAY_MS + 1000, [{ type: 'text', text: 'world' }]),
          ]
        },
        async () => 'rev-2',
      ),
      () => DAY0 + 2 * DAY_MS,
    )
    const rebuilt = await second.summary(['s1'], 0)
    expect(reads).toBe(1)
    expect(rebuilt.total).toEqual({ huks: 3, messages: 2 })
    const days = db
      .prepare(
        'SELECT day_start_ms FROM cache_output_huk_days WHERE session_id = ? ORDER BY day_start_ms',
      )
      .all('s1')
    expect(days).toEqual([{ day_start_ms: DAY0 }, { day_start_ms: DAY0 + DAY_MS }])
    const manifest = db
      .prepare('SELECT revision FROM cache_output_manifest WHERE session_id = ?')
      .get('s1')
    expect(manifest).toEqual({ revision: 'rev-2' })
  })

  it('does not write cache when no revision is available or the read fails', async () => {
    const db = openDatabase(':memory:')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const noRevision = new ProducedCache(
        db,
        source(
          async () => [assistantEvent(0, DAY0 + 1000, [{ type: 'text', text: '你好' }])],
          async () => undefined,
        ),
        () => DAY0,
      )
      expect((await noRevision.summary(['no-rev'], 0)).total).toEqual({ huks: 2, messages: 1 })
      expect(db.prepare('SELECT COUNT(*) AS n FROM cache_output_manifest').get()).toEqual({ n: 0 })

      const failing = new ProducedCache(
        db,
        source(
          async () => {
            throw new Error('replay failed')
          },
          async () => 'rev-1',
        ),
        () => DAY0,
      )
      const failed = await failing.summary(['bad'], 0)
      expect(failed.failedSessionIds).toEqual(['bad'])
      expect(db.prepare('SELECT COUNT(*) AS n FROM cache_output_manifest').get()).toEqual({ n: 0 })
    } finally {
      spy.mockRestore()
    }
  })

  it('invalidates the manifest on live output events while keeping memory totals current', async () => {
    const db = openDatabase(':memory:')
    const first = new ProducedCache(
      db,
      source(
        async () => [assistantEvent(0, DAY0 + 1000, [{ type: 'text', text: '你好' }])],
        async () => 'rev-1',
      ),
      () => DAY0 + 2 * DAY_MS,
    )
    await first.summary(['s1'], 0)
    expect(db.prepare('SELECT COUNT(*) AS n FROM cache_output_manifest').get()).toEqual({ n: 1 })
    first.observe('s1', assistantEvent(1, DAY0 + 2000, [{ type: 'text', text: 'world' }]))
    expect(db.prepare('SELECT COUNT(*) AS n FROM cache_output_manifest').get()).toEqual({ n: 0 })
    expect((await first.summary(['s1'], 0)).total).toEqual({ huks: 3, messages: 2 })

    let reads = 0
    const second = new ProducedCache(
      db,
      source(
        async () => {
          reads += 1
          return [
            assistantEvent(0, DAY0 + 1000, [{ type: 'text', text: '你好' }]),
            assistantEvent(1, DAY0 + 2000, [{ type: 'text', text: 'world' }]),
          ]
        },
        async () => 'rev-1',
      ),
      () => DAY0 + 2 * DAY_MS,
    )
    expect((await second.summary(['s1'], 0)).total).toEqual({ huks: 3, messages: 2 })
    expect(reads).toBe(1)
  })

  it('bypasses cached data for live sessions and does not persist their output', async () => {
    const db = openDatabase(':memory:')
    db.prepare(
      'INSERT INTO cache_output_manifest (session_id, revision, title) VALUES (?, ?, ?)',
    ).run('s1', 'rev-1', '旧标题')
    db.prepare(
      'INSERT INTO cache_output_huk_days (session_id, day_start_ms, huks, messages) VALUES (?, ?, ?, ?)',
    ).run('s1', DAY0, 100, 1)
    let reads = 0
    const live = new ProducedCache(
      db,
      source(
        async () => {
          reads += 1
          return [assistantEvent(0, DAY0 + 1000, [{ type: 'text', text: '你好' }])]
        },
        async () => 'rev-1',
        true,
      ),
      () => DAY0 + DAY_MS,
    )
    const summary = await live.summary(['s1'], 0)
    expect(reads).toBe(1)
    expect(summary.total).toEqual({ huks: 2, messages: 1 })
    expect(summary.titles.has('s1')).toBe(false)
    expect(db.prepare('SELECT COUNT(*) AS n FROM cache_output_manifest').get()).toEqual({ n: 0 })
  })

  it('invalidates a cache hit when live events arrive while the session is loading', async () => {
    const db = openDatabase(':memory:')
    const prime = new ProducedCache(
      db,
      source(
        async () => [assistantEvent(0, DAY0 + 1000, [{ type: 'text', text: '你好' }])],
        async () => 'rev-1',
      ),
      () => DAY0 + 2 * DAY_MS,
    )
    await prime.summary(['s1'], 0)
    let release: ((value: string | undefined) => void) | undefined
    const revision = new Promise<string | undefined>((resolve) => {
      release = resolve
    })
    let reads = 0
    const cache = new ProducedCache(
      db,
      source(
        async () => {
          reads += 1
          throw new Error('缓存命中时不应该读取日志')
        },
        () => revision,
      ),
      () => DAY0 + 2 * DAY_MS,
    )
    const loading = cache.summary(['s1'], 0)
    await Promise.resolve()
    cache.observe('s1', assistantEvent(1, DAY0 + 2000, [{ type: 'text', text: 'world' }]))
    release?.('rev-1')
    const summary = await loading
    expect(reads).toBe(0)
    expect(summary.total).toEqual({ huks: 3, messages: 2 })
    expect(db.prepare('SELECT COUNT(*) AS n FROM cache_output_manifest').get()).toEqual({ n: 0 })
  })

  it('drops remembered sessions when prune reports them missing from DSH', async () => {
    const db = openDatabase(':memory:')
    let reads = 0
    const cache = new ProducedCache(
      db,
      source(
        async () => {
          reads += 1
          return [assistantEvent(0, DAY0 + 1000, [{ type: 'text', text: '你好' }])]
        },
        async () => undefined,
      ),
      () => DAY0,
    )
    await cache.summary(['s1'], 0)
    cache.prune(DAY0, new Set(['s1']))
    await cache.summary(['s1'], 0)
    expect(reads).toBe(2)
  })

  it('evicts a remembered cold session when the hourly list reports a newer revision', async () => {
    const db = openDatabase(':memory:')
    let revision = 'rev-1'
    let reads = 0
    const cache = new ProducedCache(
      db,
      source(
        async () => {
          reads += 1
          return [
            assistantEvent(0, DAY0 + 1000, [{ type: 'text', text: '你好' }]),
            ...(reads > 1
              ? [assistantEvent(1, DAY0 + 2000, [{ type: 'text', text: 'world' }])]
              : []),
          ]
        },
        async () => revision,
      ),
      () => DAY0,
    )
    expect((await cache.summary(['s1'], 0)).total).toEqual({ huks: 2, messages: 1 })
    expect((await cache.summary(['s1'], 0)).total).toEqual({ huks: 2, messages: 1 })
    expect(reads).toBe(1)
    revision = 'rev-2'
    cache.prune(DAY0, undefined, new Map([['s1', 'rev-2']]))
    const updated = await cache.summary(['s1'], 0)
    expect(reads).toBe(2)
    expect(updated.total).toEqual({ huks: 3, messages: 2 })
  })
})
