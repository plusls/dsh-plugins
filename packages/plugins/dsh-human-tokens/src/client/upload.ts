/**
 * 上报：把采样器攒下的增量定期送到 Host。
 *
 * 三个约定决定了这里的结构：
 * 一，上报的是增量而不是累计值，所以浏览器不需要任何历史状态；
 * 二，同一批必须用固定的请求体和固定的 batchId 重发，否则 Host 的去重会把新增量一起丢掉；
 * 三，页面卸载时普通 fetch 会被取消，必须走 sendBeacon。
 *
 * @module client/upload
 */

import type { PendingReading } from './reader.ts'
import { projectOf } from './projects.ts'
import { dayKeyOf, slotOf } from './time.ts'

/** 每次出现正向输入增量时计入的活跃输入时间，对齐采样间隔。 */
export const TYPED_EVENT_MS = 500

/** Host 注册路径，始终是绝对路径名。 */
export const INGEST_PATH = '/api/human-tokens/ingest'

/** Host 注册路径，始终是绝对路径名。 */
export const STATS_PATH = '/api/human-tokens/stats'

/**
 * 浏览器请求用的地址。DSH 的 web 壳可能挂在子路径下，文档里只有一个 `<base href="./">`，
 * 所以浏览器侧一律用相对文档根的写法；绝对路径会跳出挂载点并丢掉该作用域的 cookie。
 */
export const INGEST_ROUTE = INGEST_PATH.slice(1)

/** 浏览器请求用的地址。 */
export const STATS_ROUTE = STATS_PATH.slice(1)

/** 一次上报请求体。 */
export interface IngestBody {
  readonly batchId: string
  readonly day: string
  readonly slot: number
  readonly blocks: readonly {
    key: string; message: string; sessionId: string; chars: number; progress: number; delta: number
    activeMs: number; firstProgress: boolean; project: string
  }[]
  readonly produced: readonly { message: string; chars: number }[]
  readonly typedChars: number
  readonly activeTypingMs: number
  readonly switches: number
}

/** 上报失败。status 决定它是否值得重试。 */
export class UploadError extends Error {
  /**
   * @param status - HTTP 状态码。
   */
  constructor(readonly status: number) {
    super(`上报失败：${status}`)
  }
}

/**
 * 生成一个批次标识。用 getRandomValues 而不是 randomUUID，
 * 后者只在安全上下文可用，而 DSH 常常通过局域网 HTTP 访问。
 * @returns 24 位十六进制字符串。
 */
export function randomId(): string {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

/** 待上报按段落、状态与会话区分。 */
function pendingEntryKey(block: { key: string; stateId: string; sessionId: string }): string {
  return `${block.key}\u0000${block.stateId}\u0000${block.sessionId}`
}
/**
 * 把两批增量合并。同一个段落的两条记录相加增量，进度与字符数取较大者。
 * @param left - 已有的一批。
 * @param right - 并入的一批。
 * @returns 合并结果，不修改入参。
 */
export function mergePending(left: PendingReading, right: PendingReading): PendingReading {
  const blocks = new Map(left.blocks.map(block => [pendingEntryKey(block), block]))
  for (const block of right.blocks) {
    const key = pendingEntryKey(block)
    const existing = blocks.get(key)
    blocks.set(key, existing === undefined
      ? block
      : {
          ...existing,
          chars: Math.max(existing.chars, block.chars),
          progress: Math.max(existing.progress, block.progress),
          delta: existing.delta + block.delta,
          activeMs: existing.activeMs + block.activeMs,
          firstProgress: existing.firstProgress || block.firstProgress,
        })
  }
  const produced = new Map(left.produced.map(entry => [entry.message, entry]))
  for (const entry of right.produced) {
    const existing = produced.get(entry.message)
    produced.set(entry.message, existing === undefined || entry.chars > existing.chars ? entry : existing)
  }
  return {
    blocks: [...blocks.values()].filter(block => block.delta > 0 || block.activeMs > 0),
    produced: [...produced.values()],
    switches: left.switches + right.switches,
  }
}

/**
 * 判断一批增量是否为空。
 * @param pending - 待上报增量。
 * @param typedChars - 累计的输入增量。
 * @returns 是否没有任何内容需要上报。
 */
export function isEmptyBatch(pending: PendingReading, typedChars: number): boolean {
  return pending.blocks.length === 0 && pending.produced.length === 0
    && pending.switches === 0 && typedChars === 0
}

/**
 * 组装请求体。日期与 5 分钟桶在这里固定下来，重试时不会因为跨天而改变归属。
 * @param batchId - 批次标识。
 * @param pending - 待上报增量。
 * @param typedChars - 输入增量。
 * @param activeTypingMs - 活跃输入时间增量。
 * @param now - 当前时刻。
 * @returns 请求体。
 */
export function buildBody(
  batchId: string,
  pending: PendingReading,
  typedChars: number,
  activeTypingMs: number,
  now: Date,
): IngestBody {
  return {
    batchId,
    day: dayKeyOf(now),
    slot: slotOf(now),
    blocks: pending.blocks.map(block => ({
      key: block.key,
      message: block.message,
      sessionId: block.sessionId,
      chars: block.chars,
      progress: block.progress,
      delta: block.delta,
      activeMs: block.activeMs,
      firstProgress: block.firstProgress,
      project: projectOf(block.sessionId),
    })),
    produced: pending.produced.map(entry => ({ message: entry.message, chars: entry.chars })),
    typedChars,
    activeTypingMs,

    switches: pending.switches,
  }
}

/** 上报器接口。 */
export interface Uploader {
  start(): void
  stop(): void
  /** 记一次输入净增长。 */
  addTyped(chars: number): void
  /** 立刻尝试上报，不等定时器。 */
  flush(): Promise<void>
  /** 页面即将卸载时的同步发送，不等待响应。 */
  flushSync(): void
}

/** 上报器的依赖。 */
export interface UploaderOptions {
  /** 取出可以发送的增量。发送成功前不会从采样器移除。 */
  takePending(): PendingReading
  /** 确认这一批已经送达。 */
  commit(taken: PendingReading): void
  /** 上报成功后的回调，参数是 Host 响应里的最新汇总。 */
  onStats(stats: unknown): void
  /** 上报失败时的回调，用于界面显示连接状态。 */
  onFailure(): void
  /** 发送请求的实现，测试可以注入。失败时抛 {@link UploadError}。 */
  send(body: IngestBody): Promise<unknown>
  /** 卸载时的兜底发送，返回是否被接受。默认用 sendBeacon。 */
  beacon?: (body: IngestBody) => boolean
  /** 上报间隔，默认 10 秒。 */
  readonly intervalMs?: number
  /** 当前时刻，默认取系统时间。 */
  readonly now?: () => Date
}

interface Inflight {
  readonly body: IngestBody
  readonly taken: PendingReading
  readonly typed: number
  readonly typedMs: number
}

/**
 * 建立上报器。
 * @param options - 平台能力与回调。
 * @returns 可启停的上报器。
 */
export function createUploader(options: UploaderOptions): Uploader {
  const { beacon, intervalMs = 10_000 } = options
  const now = options.now ?? (() => new Date())
  let typedChars = 0
  let typedMs = 0
  let lastTypingTick: number | undefined
  let batchId = randomId()
  let inflight: Inflight | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let busy = false

  // 结算必须幂等：beacon 可能在 fetch 还没返回时就把同一批发出去并结算，
  // 随后 fetch 再结算一次就会把期间新攒的增量多扣一份。
  const settle = (sent: Inflight): void => {
    if (inflight !== sent) return
    options.commit(sent.taken)
    typedChars = Math.max(0, typedChars - sent.typed)
    typedMs = Math.max(0, typedMs - sent.typedMs)
    batchId = randomId()
    inflight = undefined
  }

  const flush = async (): Promise<void> => {
    if (busy) return
    if (inflight === undefined) {
      const taken = options.takePending()
      const typed = typedChars
      if (isEmptyBatch(taken, typed)) return
      // 请求体在这里冻结：重试原样重发，期间新增的数据留到下一批。
      inflight = { body: buildBody(batchId, taken, typed, typedMs, now()), taken, typed, typedMs }
    }
    const sent = inflight
    busy = true
    try {
      const stats = await options.send(sent.body)
      options.onStats(stats)
      settle(sent)
    } catch (error) {
      // 4xx 说明这批数据本身不合法，重发永远不会成功；丢掉它，否则上报会永久卡在这里。
      if (error instanceof UploadError && error.status >= 400 && error.status < 500) settle(sent)
      options.onFailure()
    } finally {
      busy = false
    }
  }

  const flushSync = (): void => {
    if (beacon === undefined) return
    const taken = options.takePending()
    const typed = typedChars
    // 没有新内容时只补发在途冻结批次。
    if (isEmptyBatch(taken, typed)) {
      if (inflight === undefined) return
      if (beacon(inflight.body)) settle(inflight)
      return
    }
    // 读取器的待上报在确认前不会清零，因此新批已经包含冻结批次的内容；沿用同一个
    // batchId 让 Host 去重，避免多个 beacon 乱序被当成新的回读。
    const frozen = inflight?.body
    const built = buildBody(frozen?.batchId ?? batchId, taken, typed, typedMs, now())
    const body = frozen === undefined ? built : { ...built, day: frozen.day, slot: frozen.slot }
    if (!beacon(body)) return
    const sent: Inflight = { body, taken, typed, typedMs }
    inflight = sent
    settle(sent)
  }

  return {
    start: () => {
      if (timer !== undefined) return
      timer = setInterval(() => { void flush() }, intervalMs)
    },
    stop: () => {
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
      flushSync()
    },
    addTyped: chars => {
      if (chars <= 0) return
      typedChars += chars
      // 一次按键就是一次修订，不能每条修订都记一个采样间隔；按时间片去重，
      // 同一个 500ms 里无论改了几次只算一个活跃输入间隔。
      const tick = Math.floor(now().getTime() / TYPED_EVENT_MS)
      if (tick === lastTypingTick) return
      lastTypingTick = tick
      typedMs += TYPED_EVENT_MS
    },
    flush,
    flushSync,
  }
}