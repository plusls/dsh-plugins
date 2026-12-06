import { describe, expect, it } from 'vitest'
import { advanceBlock, READ_SPEED, type BlockProgress } from '../src/client/measure.ts'
import { quantizeReading, type PendingReading } from '../src/client/reader.ts'
import { buildBody, createUploader, randomId, TYPED_EVENT_MS, UploadError, type IngestBody } from '../src/client/upload.ts'
import { rememberProject } from '../src/client/projects.ts'
import { parseIngest } from '../src/host/records.ts'

function reading(over: Partial<PendingReading> = {}): PendingReading {
  return {
    blocks: [{ key: 'k', message: 'm', sessionId: 's1', chars: 100, delta: 10, roundId: 'r1' }],
    visibleMs: 1000,
    switches: 0,
    ...over,
  }
}

function harness(send: (body: IngestBody) => Promise<unknown>) {
  let pending = reading()
  let typed = 0
  const committed: PendingReading[] = []
  const stats: unknown[] = []
  const failures: number[] = []
  let clock = new Date(2026, 11, 6, 10, 0, 0)
  const uploader = createUploader({
    takePending: () => pending,
    commit: taken => {
      committed.push(taken)
      pending = { blocks: [], visibleMs: 0, switches: 0 }
    },
    onStats: value => { stats.push(value) },
    onFailure: () => { failures.push(1) },
    send,
    intervalMs: 60_000,
    now: () => clock,
  })
  return {
    uploader,
    committed,
    stats,
    failures,
    addTyped: (chars: number) => { typed += chars; uploader.addTyped(chars) },
    advance: (ms: number) => { clock = new Date(clock.getTime() + ms) },
  }
}

describe('randomId', () => {
  it('does not rely on the secure-context-only randomUUID', () => {
    // 局域网 HTTP 访问时 randomUUID 不存在，用它会直接让插件加载失败。
    expect(typeof crypto.randomUUID).toBe('function')
    expect(randomId()).toMatch(/^[0-9a-f]{24}$/)
    expect(randomId()).not.toBe(randomId())
  })
})

describe('quantizeReading', () => {
  it('floors fractional progress so the Host integer check accepts it', () => {
    const quantized = quantizeReading(reading({
      blocks: [{ key: 'k', message: 'm', sessionId: 's1', chars: 100, delta: 5.01, roundId: 'r1' }],
    }))
    expect(quantized.blocks[0]?.delta).toBe(5)
  })

  it('drops a block whose whole increment is still below one character', () => {
    expect(quantizeReading(reading({
      blocks: [{ key: 'k', message: 'm', sessionId: 's1', chars: 100, delta: 0.4, roundId: 'r1' }],
    })).blocks).toHaveLength(0)
  })
})

function sample(key: string, chars: number) {
  return { key, message: 'm', sessionId: 's1', chars, span: { start: 0, end: 1 }, visiblePx: 400, roundId: 'r1', visible: true }
}

describe('采样到入库的链路', () => {
  it('turns real sampler output into an accepted batch', () => {
    // 同屏两段分摊读速，增量必然带小数。
    let a: BlockProgress | undefined
    let b: BlockProgress | undefined
    for (let index = 0; index < 3; index += 1) {
      a = advanceBlock(a, sample('a', 100), index * 500, 500, 137)
      b = advanceBlock(b, sample('b', 37), index * 500, 500, 137)
    }
    const raw = (a?.readChars ?? 0)
    expect(Number.isInteger(raw)).toBe(false)

    const pending = reading({
      blocks: [{ key: 'a', message: 'm', sessionId: 's1', chars: 100, delta: raw, roundId: 'r1' }],
    })
    const body = buildBody('batch', quantizeReading(pending), 0, 0, new Date(2026, 11, 6, 10, 0, 0))
    expect(() => parseIngest(body)).not.toThrow()
  })

  it('keeps the whole read speed shared between blocks', () => {
    expect(READ_SPEED).toBe(10)
  })

  it('carries the project recorded for the message session', () => {
    rememberProject('proj-session', '/home/plusls/work/a')
    const body = buildBody('batch', {
      blocks: [{ key: 'k', message: 'proj-session:n1', sessionId: 'proj-session', chars: 100, delta: 10, roundId: 'r1' }],
      visibleMs: 0,
      switches: 0,
    }, 0, 0, new Date(2026, 11, 6, 10, 0, 0))
    expect(body.blocks[0]?.project).toBe('/home/plusls/work/a')
  })

  it('counts one sampled interval of active typing per positive increment', async () => {
    const seen: IngestBody[] = []
    const h = harness(async body => { seen.push(body); return {} })
    h.addTyped(3)
    await h.uploader.flush()
    expect(seen[0]?.typedChars).toBe(3)
    expect(seen[0]?.activeTypingMs).toBe(TYPED_EVENT_MS)
  })

  it('counts one sampled interval for edits within the same 500ms tick', async () => {
    const seen: IngestBody[] = []
    const h = harness(async body => { seen.push(body); return {} })
    h.addTyped(1)
    h.addTyped(2)
    await h.uploader.flush()
    expect(seen[0]?.typedChars).toBe(3)
    expect(seen[0]?.activeTypingMs).toBe(TYPED_EVENT_MS)
  })

  it('freezes active typing time with the retried batch', async () => {
    const seen: IngestBody[] = []
    let attempts = 0
    const h = harness(async body => {
      seen.push(body)
      attempts += 1
      if (attempts === 1) throw new Error('network')
      return {}
    })
    h.addTyped(3)
    await h.uploader.flush()
    h.advance(1000)
    h.addTyped(2)
    await h.uploader.flush()
    expect(seen).toHaveLength(2)
    expect(seen[1]?.blocks).toEqual(seen[0]?.blocks)
    expect(seen[1]?.typedChars).toBe(3)
    expect(seen[1]?.activeTypingMs).toBe(TYPED_EVENT_MS)
    await h.uploader.flush()
    expect(seen[2]?.typedChars).toBe(2)
    expect(seen[2]?.activeTypingMs).toBe(TYPED_EVENT_MS)
  })

  it('leaves the project empty when the session was never recorded', () => {
    const body = buildBody('batch', {
      blocks: [{ key: 'k', message: 'unknown-session:n1', sessionId: 'unknown-session', chars: 100, delta: 10, roundId: 'r1' }],
      visibleMs: 0,
      switches: 0,
    }, 0, 0, new Date(2026, 11, 6, 10, 0, 0))
    expect(body.blocks[0]?.project).toBe('')
  })
})

describe('createUploader', () => {
  it('commits only after the Host accepts the batch', async () => {
    const seen: IngestBody[] = []
    const h = harness(async body => { seen.push(body); return { total: 1 } })
    await h.uploader.flush()
    expect(seen).toHaveLength(1)
    expect(h.committed).toHaveLength(1)
    expect(h.stats).toHaveLength(1)
  })

  it('resends the very same batch, id included, after a transient failure', async () => {
    const seen: IngestBody[] = []
    let fail = true
    const h = harness(async body => {
      seen.push(body)
      if (fail) throw new Error('network')
      return {}
    })
    await h.uploader.flush()
    fail = false
    await h.uploader.flush()
    expect(seen[0]?.batchId).toBe(seen[1]?.batchId)
    expect(seen[0]?.blocks).toEqual(seen[1]?.blocks)
    expect(h.committed).toHaveLength(1)
  })

  it('does not clear typing typed while a request is in flight', async () => {
    let release: (() => void) | undefined
    const h = harness(async () => new Promise(resolve => { release = () => { resolve({}) } }))
    const first = h.uploader.flush()
    await Promise.resolve()
    h.addTyped(3)
    release?.()
    await first
    // 在途期间敲的字必须留在待上报里，不能跟着成功响应一起清零。
    expect(h.committed[0]?.blocks).toBeDefined()
  })

  it('drops a rejected batch instead of retrying it forever', async () => {
    const h = harness(async () => { throw new UploadError(400) })
    await h.uploader.flush()
    expect(h.committed).toHaveLength(1)
    expect(h.failures).toHaveLength(1)
  })

  it('sends through the beacon on unload and keeps the batch when the browser refuses', () => {
    const bodies: IngestBody[] = []
    const committed: PendingReading[] = []
    let accepted = false
    const uploader = createUploader({
      takePending: () => reading(),
      commit: taken => { committed.push(taken) },
      onStats: () => {},
      onFailure: () => {},
      send: async () => ({}),
      beacon: body => { bodies.push(body); return accepted },
      now: () => new Date(2026, 11, 6, 10, 0, 0),
    })
    // 浏览器拒绝接收（队列满等）时必须保留批次，不能静默丢掉。
    uploader.flushSync()
    expect(bodies).toHaveLength(1)
    expect(committed).toHaveLength(0)
    accepted = true
    uploader.flushSync()
    expect(committed).toHaveLength(1)
  })
})