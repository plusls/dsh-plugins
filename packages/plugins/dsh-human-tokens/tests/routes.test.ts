import { describe, expect, it } from 'vitest'
import { openDatabase } from '../src/host/db.ts'
import { ProducedCache } from '../src/host/produced.ts'
import { createRoutes, INGEST_PATH, STATS_PATH } from '../src/host/routes.ts'
import { RunSeenCache } from '../src/host/run-seen.ts'
import { BLOCK_RETENTION_MS, VIEWED_SESSION_RETENTION_MS } from '../src/host/retention.ts'
import { assistantEvent } from './helpers.ts'

const NOW = Date.UTC(2026, 11, 21, 12, 0, 0)

function body() {
  return {
    batchId: 'b1',
    buckets: [
      {
        bucketStartMs: Date.UTC(2026, 11, 21, 10, 0, 0),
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
      },
    ],
    viewedSessions: [{ sessionId: 's1', lastViewedAt: NOW }],
  }
}

function recordOf(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw new Error('expected object')
  const result: Record<string, unknown> = {}
  for (const key of Object.keys(value)) result[key] = Reflect.get(value, key)
  return result
}

function recordList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error('expected array')
  return value.map(recordOf)
}

async function jsonOf(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json()
  return recordOf(value)
}

function setup(withProduced = true) {
  const db = openDatabase(':memory:')
  const cache = new ProducedCache(
    db,
    {
      readEvents: async () => (withProduced ? [assistantEvent(0, Date.UTC(2026, 11, 21, 9))] : []),
      statRevision: async () => undefined,
      isLive: () => false,
    },
    () => NOW,
  )
  return { db, routes: createRoutes(db, () => NOW, cache, new RunSeenCache()) }
}

function request(url: string, init?: RequestInit): Request {
  return new Request(`http://localhost${url}`, init)
}

describe('routes', () => {
  it('ingests a batch and returns aggregated stats with produced huks', async () => {
    const { routes } = setup()
    const response = await routes.ingest(
      request(`${INGEST_PATH}?day=2026-12-21&tz=Asia/Shanghai`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body()),
      }),
    )
    expect(response.status).toBe(200)
    const json = await jsonOf(response)
    expect(json['ok']).toBe(true)
    const stats = recordOf(json['stats'])
    expect(stats['producedHuks']).toBe(3)
    expect(stats['producedMessages']).toBe(1)
    expect(stats['producedComplete']).toBe(true)
    expect(recordOf(stats['total'])['readHuks']).toBe(5)
    expect(recordOf(stats['today'])['readHuks']).toBe(5)
    expect(recordList(stats['slots'])[0]?.['slot']).toBe(216)
  })

  it('updates an already-built stats cache on ingest', async () => {
    const { routes } = setup(false)
    const url = `${STATS_PATH}?day=2026-12-21&tz=UTC`
    const before = await jsonOf(await routes.stats(request(url)))
    expect(recordOf(recordOf(before['stats'])['today'])['readHuks']).toBe(0)
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body()),
    }
    await routes.ingest(request(`${INGEST_PATH}?day=2026-12-21&tz=UTC`, init))
    const after = await jsonOf(await routes.stats(request(url)))
    const stats = recordOf(after['stats'])
    expect(recordOf(stats['today'])['readHuks']).toBe(5)
    expect(recordList(stats['slots'])[0]?.['slot']).toBe(120)
  })
  it('deduplicates a replayed batch', async () => {
    const { routes } = setup(false)
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body()),
    }
    const url = `${INGEST_PATH}?day=2026-12-21&tz=UTC`
    await routes.ingest(request(url, init))
    const second = await routes.ingest(request(url, init))
    const json = await jsonOf(second)
    expect(recordOf(recordOf(json['stats'])['total'])['readHuks']).toBe(5)
  })

  it('serves stats and validates day/tz query parameters', async () => {
    const { routes } = setup()
    const ok = await routes.stats(request(`${STATS_PATH}?day=2026-12-21&tz=UTC`))
    expect(ok.status).toBe(200)
    const okJson = await jsonOf(ok)
    expect(okJson['stats']).toMatchObject({ day: '2026-12-21', timeZone: 'UTC' })
    expect((await routes.stats(request(`${STATS_PATH}?day=2026-12-21`))).status).toBe(400)
    expect((await routes.stats(request(`${STATS_PATH}?day=2026-12-21&tz=No%2FZone`))).status).toBe(
      400,
    )
    expect((await routes.stats(request(`${STATS_PATH}?day=2026-02-30&tz=UTC`))).status).toBe(400)
  })

  it('rejects malformed ingest bodies and out-of-range timestamps', async () => {
    const { routes } = setup(false)
    const url = `${INGEST_PATH}?day=2026-12-21&tz=UTC`
    expect((await routes.ingest(request(url, { method: 'POST', body: 'not json' }))).status).toBe(
      400,
    )
    const original = body()
    const badStart = {
      ...original,
      buckets: [{ ...original.buckets[0], bucketStartMs: 1 }],
    }
    expect(
      (
        await routes.ingest(
          request(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(badStart),
          }),
        )
      ).status,
    ).toBe(400)
    const tooFar = {
      ...original,
      buckets: [{ ...original.buckets[0], bucketStartMs: 8_640_000_000_300_000 }],
    }
    expect(
      (
        await routes.ingest(
          request(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(tooFar),
          }),
        )
      ).status,
    ).toBe(400)
    const future = {
      ...original,
      buckets: [{ ...original.buckets[0], bucketStartMs: NOW + 600_000 }],
    }
    expect(
      (
        await routes.ingest(
          request(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(future),
          }),
        )
      ).status,
    ).toBe(400)
    const overTime = {
      ...original,
      buckets: [
        {
          ...original.buckets[0],
          blocks: [{ ...original.buckets[0]!.blocks[0]!, exposedMs: 600_000 }],
        },
      ],
    }
    expect(
      (
        await routes.ingest(
          request(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(overTime),
          }),
        )
      ).status,
    ).toBe(400)
  })

  it('excludes viewed sessions whose last view is past the retention window', async () => {
    const { db, routes } = setup()
    db.prepare('INSERT INTO viewed_sessions (session_id, last_viewed_at) VALUES (?, ?)').run(
      'stale',
      NOW - VIEWED_SESSION_RETENTION_MS - 1,
    )
    db.prepare(
      'INSERT INTO block_read_states (session_id, message_key, block_index, huks, min_top, max_bottom, last_at, last_run_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('stale-block', 'm1', 0, 10, 0, 1, NOW - BLOCK_RETENTION_MS - 1, 'r1')
    const response = await routes.stats(request(`${STATS_PATH}?day=2026-12-21&tz=UTC`))
    const json = await jsonOf(response)
    const stats = recordOf(json['stats'])
    expect(stats['producedHuks']).toBe(0)
    expect(stats['producedComplete']).toBe(true)
    expect(recordList(stats['sessions'])).toEqual([])
  })
})
