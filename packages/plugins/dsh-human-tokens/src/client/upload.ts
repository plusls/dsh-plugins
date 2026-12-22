/**
 * 上报：把采样器攒下的增量定期送到 Host。
 *
 * 上报的是按观测时间归到 UTC 5 分钟桶的增量；同一批重试用固定请求体和固定 batchId。
 * 页面卸载时普通 fetch 会被取消，必须走 sendBeacon。
 *
 * @module client/upload
 */

import { bucketStartOf } from '../buckets.ts'
import { MAX_BLOCKS_PER_BUCKET, MAX_BUCKETS_PER_BATCH, MAX_VIEWED_SESSIONS } from '../limits.ts'
import type { IngestBatch, IngestBlock } from '../host/records.ts'
import type { StatsResponse } from '../stats-contract.ts'
import type { PendingReading } from './reader.ts'

/** 每次出现正向输入增量时计入的活跃输入时间，对齐采样间隔。 */
export const TYPED_EVENT_MS = 500

/** Host 注册路径，始终是绝对路径名。 */
export const INGEST_PATH = '/api/human-tokens/ingest'

/** Host 注册路径。 */
export const STATS_PATH = '/api/human-tokens/stats'

/**
 * 浏览器请求用的地址。DSH 的 web 壳可能挂在子路径下，文档里只有一个 `<base href="./">`，
 * 所以浏览器侧一律用相对文档根的写法；绝对路径会跳出挂载点并丢掉该作用域的 cookie。
 */
export const INGEST_ROUTE = INGEST_PATH.slice(1)

/** 浏览器请求用的地址。 */
export const STATS_ROUTE = STATS_PATH.slice(1)

/** 一次上报请求体，与 Host 的入站协议共用一份类型。 */
export type IngestBody = IngestBatch

/** 上报失败。status 决定它是否值得重试。 */
export class UploadError extends Error {
  /**
   * @param status - HTTP 状态码。
   */
  constructor(readonly status: number) {
    super(`上报失败：${status}`)
  }
}

function randomId(): string {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

interface TypedEntry {
  typedHuks: number
  typingMs: number
}

interface TypedSnapshot {
  readonly bucketStartMs: number
  readonly typedHuks: number
  readonly typingMs: number
}

/** 组装请求体，合并采样器的桶增量和输入统计。 */
export function buildBody(
  batchId: string,
  pending: PendingReading,
  typed: readonly TypedSnapshot[],
): IngestBody {
  const buckets = new Map<
    number,
    {
      bucketStartMs: number
      blocks: IngestBlock[]
      typedHuks: number
      typingMs: number
      switches: number
    }
  >()
  const getBucket = (bucketStartMs: number) => {
    let bucket = buckets.get(bucketStartMs)
    if (bucket === undefined) {
      bucket = {
        bucketStartMs,
        blocks: [],
        typedHuks: 0,
        typingMs: 0,
        switches: 0,
      }
      buckets.set(bucketStartMs, bucket)
    }
    return bucket
  }
  for (const bucket of pending.buckets) {
    const target = getBucket(bucket.bucketStartMs)
    target.switches += bucket.switches
    for (const block of bucket.blocks.slice(0, MAX_BLOCKS_PER_BUCKET)) {
      target.blocks.push({
        message: block.message,
        blockIndex: block.blockIndex,
        sessionId: block.sessionId,
        runId: block.runId,
        huks: block.huks,
        minTop: block.minTop,
        maxBottom: block.maxBottom,
        exposedMs: block.exposedMs,
        weightedActiveMs: block.weightedActiveMs,
      })
    }
  }
  for (const entry of typed) {
    const target = getBucket(entry.bucketStartMs)
    target.typedHuks += entry.typedHuks
    target.typingMs += entry.typingMs
  }
  return {
    batchId,
    buckets: [...buckets.values()]
      .toSorted((a, b) => a.bucketStartMs - b.bucketStartMs)
      .slice(0, MAX_BUCKETS_PER_BATCH),
    viewedSessions: pending.viewedSessions.slice(0, MAX_VIEWED_SESSIONS),
  }
}

/** 判断一批增量是否为空。 */
export function isEmptyReading(pending: PendingReading, typed: readonly TypedSnapshot[]): boolean {
  return pending.buckets.length === 0 && pending.viewedSessions.length === 0 && typed.length === 0
}

/** 上报器接口。 */
export interface Uploader {
  start: () => void
  stop: () => void
  /** 记一次输入新增的 huk 数。 */
  addTyped: (huks: number) => void
  flush: () => Promise<void>
  flushSync: () => void
}

/** 上报器的依赖。 */
export interface UploaderOptions {
  takePending: () => PendingReading
  commit: (taken: PendingReading) => void
  onStats: (stats: StatsResponse) => void
  onFailure: () => void
  send: (body: IngestBody) => Promise<StatsResponse>
  beacon?: (body: IngestBody) => boolean
  readonly intervalMs?: number
  readonly now?: () => Date
}

interface Inflight {
  readonly body: IngestBody
  readonly taken: PendingReading
  readonly typed: readonly TypedSnapshot[]
}

interface OutgoingSelection {
  readonly body: IngestBody
  readonly taken: PendingReading
  readonly typed: readonly TypedSnapshot[]
}

/**
 * 按协议上限截出一批要发送的数据；没选中的增量留在待上报里，由下一批新 batchId 发送。
 */
function selectOutgoing(
  takenAll: PendingReading,
  typedAll: readonly TypedSnapshot[],
  batchId: string,
): OutgoingSelection | undefined {
  if (isEmptyReading(takenAll, typedAll)) return undefined
  const planned = buildBody(batchId, takenAll, typedAll)
  if (planned.buckets.length === 0 && planned.viewedSessions.length === 0) return undefined
  const allowed = new Set(planned.buckets.map((bucket) => bucket.bucketStartMs))
  const taken: PendingReading = {
    buckets: takenAll.buckets
      .filter((bucket) => allowed.has(bucket.bucketStartMs))
      .map((bucket) => ({ ...bucket, blocks: bucket.blocks.slice(0, MAX_BLOCKS_PER_BUCKET) })),
    viewedSessions: planned.viewedSessions,
  }
  const typed = typedAll.filter((entry) => allowed.has(entry.bucketStartMs))
  return { body: planned, taken, typed }
}

/**
 * 建立上报器。
 * @param options - 平台能力与回调。
 * @returns 可启停的上报器。
 */
export function createUploader(options: UploaderOptions): Uploader {
  const { beacon, intervalMs = 10_000 } = options
  const now = options.now ?? ((): Date => new Date())
  const typedBuckets = new Map<number, TypedEntry>()
  let lastTypingTick: number | undefined
  let batchId = randomId()
  let inflight: Inflight | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let busy = false

  const typedSnapshot = (): TypedSnapshot[] =>
    [...typedBuckets.entries()].map(([bucketStartMs, entry]) => ({
      bucketStartMs,
      typedHuks: Math.floor(entry.typedHuks),
      typingMs: Math.floor(entry.typingMs),
    }))

  const subtractTyped = (sent: readonly TypedSnapshot[]): void => {
    for (const entry of sent) {
      const current = typedBuckets.get(entry.bucketStartMs)
      if (current === undefined) continue
      current.typedHuks = Math.max(0, current.typedHuks - entry.typedHuks)
      current.typingMs = Math.max(0, current.typingMs - entry.typingMs)
      if (current.typedHuks < 1 && current.typingMs < 1) {
        typedBuckets.delete(entry.bucketStartMs)
      }
    }
  }

  const settle = (sent: Inflight): void => {
    if (inflight !== sent) return
    options.commit(sent.taken)
    subtractTyped(sent.typed)
    batchId = randomId()
    inflight = undefined
  }

  const flush = async (): Promise<void> => {
    if (busy) return
    if (inflight === undefined) {
      const selected = selectOutgoing(options.takePending(), typedSnapshot(), batchId)
      if (selected === undefined) return
      inflight = selected
    }
    const sent = inflight
    busy = true
    try {
      const stats = await options.send(sent.body)
      if (inflight !== sent) return
      options.onStats(stats)
      settle(sent)
    } catch (error) {
      if (inflight !== sent) return
      if (error instanceof UploadError && error.status >= 400 && error.status < 500) settle(sent)
      options.onFailure()
    } finally {
      busy = false
    }
  }

  const flushSync = (): void => {
    if (beacon === undefined) return
    if (inflight !== undefined) {
      // 在途批次已经发送过同一份请求体，补发时必须原样重发并用它结算；
      // 新产生的增量留在待上报里，下一批用新的 batchId 发送，避免命中幂等记录后被丢弃。
      const sent = inflight
      if (beacon(sent.body)) settle(sent)
      return
    }
    const selected = selectOutgoing(options.takePending(), typedSnapshot(), batchId)
    if (selected === undefined) return
    if (!beacon(selected.body)) return
    const sent: Inflight = selected
    inflight = sent
    settle(sent)
  }

  return {
    start: () => {
      if (timer !== undefined) return
      timer = setInterval(() => {
        void flush()
      }, intervalMs)
    },
    stop: () => {
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
      flushSync()
    },
    addTyped: (huks) => {
      if (huks <= 0) return
      const nowMs = now().getTime()
      const bucketStartMs = bucketStartOf(nowMs)
      let entry = typedBuckets.get(bucketStartMs)
      if (entry === undefined) {
        entry = { typedHuks: 0, typingMs: 0 }
        typedBuckets.set(bucketStartMs, entry)
      }
      entry.typedHuks += huks
      const tick = Math.floor(nowMs / TYPED_EVENT_MS)
      if (tick === lastTypingTick) return
      lastTypingTick = tick
      entry.typingMs += TYPED_EVENT_MS
    },
    flush,
    flushSync,
  }
}
