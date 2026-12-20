import { describe, expect, it } from 'vitest'
import { openDatabase } from '../src/host/db.ts'
import { createRoutes, INGEST_PATH, STATS_PATH } from '../src/host/routes.ts'

const NOW = 1_000_000

function setup() {
  const db = openDatabase(':memory:')
  return createRoutes(db, () => NOW)
}

function request(path: string, body?: unknown): Request {
  return new Request(
    `http://localhost${path}`,
    body === undefined
      ? { method: 'GET' }
      : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
  )
}

function valid(batchId = 'b1') {
  return {
    batchId,
    day: '2026-12-06',
    slot: 0,
    blocks: [
      {
        key: 'k',
        message: 'm',
        chars: 100,
        progress: 100,
        delta: 100,
        activeMs: 1000,
        firstProgress: false,
        project: '',
      },
    ],
    produced: [{ message: 'm-out', chars: 50 }],
    typedChars: 4,
    activeTypingMs: 0,
    switches: 1,
  }
}

describe('ingest 路由', () => {
  it('answers with the fresh summary', async () => {
    const routes = setup()
    const response = await routes.ingest(request(INGEST_PATH, valid()))
    const body = await response.json()
    expect(response.status).toBe(200)
    expect(body.ok).toBe(true)
    expect(body.stats.total.readChars).toBe(100)
    expect(body.stats.today.activeReadMs).toBe(1000)
    expect(body.stats.today.activeRereadMs).toBe(0)
    expect(body.stats.producedChars).toBe(50)
    // 汇总的日期跟随这批上报归属的日期，跨时区或跨午夜时客户端才知道自己在看哪一天。
    expect(body.stats.day).toBe('2026-12-06')
  })

  it('rejects a body that is not JSON', async () => {
    const routes = setup()
    const response = await routes.ingest(
      new Request(`http://localhost${INGEST_PATH}`, { method: 'POST', body: 'oops' }),
    )
    expect(response.status).toBe(400)
  })

  it('rejects a malformed batch with a reason', async () => {
    const routes = setup()
    const response = await routes.ingest(request(INGEST_PATH, { ...valid(), slot: 999 }))
    const body = await response.json()
    expect(response.status).toBe(400)
    expect(typeof body.message).toBe('string')
  })

  it('does not double count a resent batch', async () => {
    const routes = setup()
    await routes.ingest(request(INGEST_PATH, valid()))
    const again = await routes.ingest(request(INGEST_PATH, valid()))
    const body = await again.json()
    expect(body.stats.total.readChars).toBe(100)
  })
})

describe('stats 路由', () => {
  it('defaults to the day the clock reports', async () => {
    const routes = setup()
    await routes.ingest(request(INGEST_PATH, valid()))
    const response = await routes.stats(request(STATS_PATH))
    const body = await response.json()
    expect(response.status).toBe(200)
    expect(body.stats.total.readChars).toBe(100)
  })

  it('queries the day the caller names and reports it back', async () => {
    const routes = setup()
    await routes.ingest(request(INGEST_PATH, valid()))
    const body = await (await routes.stats(request(`${STATS_PATH}?day=2026-12-06`))).json()
    expect(body.stats.day).toBe('2026-12-06')
    expect(body.stats.today.readChars).toBe(100)
  })

  it('rejects a day that is not a real date', async () => {
    const routes = setup()
    const response = await routes.stats(request(`${STATS_PATH}?day=2026-99-99`))
    expect(response.status).toBe(400)
  })

  it('rejects a day that is not a real date instead of falling back to today', async () => {
    const routes = setup()
    expect((await routes.stats(request(`${STATS_PATH}?day=oops`))).status).toBe(400)
  })
})
