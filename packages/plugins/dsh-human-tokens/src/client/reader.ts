/**
 * DOM 采样器：每 500 毫秒读一次聊天区的几何与文字长度，推进各段落的进度条。
 *
 * 它只认两件事：段落可见多久、露出多大范围。任何「这是第几次读」的语义判断都在 Host 端。
 *
 * @module client/reader
 */

import {
  advanceBlock, BLOCK_SELECTOR, blockUnits, canAdvance, countsAsReading, countsBlockUnit, countsSubtree,
  FORGET_AFTER_MS, isElementNode, poolWeightOf, rowIdentity, TEXT_NODE,
  type BlockProgress, type BlockSample, type Interval, type SampledElement, type SubtreeFacts,
} from './measure.ts'

/** 一个段落在待上报批次里的样子。 */
export interface PendingBlock {
  readonly key: string
  readonly message: string
  readonly sessionId: string
  readonly chars: number
  readonly delta: number
  readonly roundId: string
}

/** 攒着等上报的增量。 */
export interface PendingReading {
  readonly blocks: readonly PendingBlock[]
  readonly visibleMs: number
  readonly switches: number
}

/**
 * 把待上报增量整理成可发送的形式。进度条是浮点估算，这里只取整数部分，
 * 小数留到下一轮；否则 Host 的整数校验会把整批上报拒掉。
 * @param pending - 原始待上报增量。
 * @returns 只含整数增量的批次。
 */
export function quantizeReading(pending: PendingReading): PendingReading {
  const blocks: PendingBlock[] = []
  for (const block of pending.blocks) {
    const delta = Math.floor(block.delta)
    if (delta > 0) blocks.push({ ...block, delta })
  }
  return { blocks, visibleMs: Math.floor(pending.visibleMs), switches: pending.switches }
}

/** 采样器接口。 */
export interface Reader {
  start(): void
  stop(): void
  /**
   * 取出可以发送的增量。进度条是浮点，这里只取整数部分，小数留到下一轮，
   * 所以调用后内部不清零；发送成功时必须调用 {@link commit} 扣除已发送的部分。
   * @returns 待上报的增量。
   */
  takePending(): PendingReading
  /**
   * 扣除已经成功上报的部分。只在发送成功后调用。
   * @param taken - 上报成功的那一批。
   */
  commit(taken: PendingReading): void
  /** 导出当前所有段落的进度，供刷新后接着算。 */
  snapshot(): readonly BlockProgress[]
  /** 恢复进度。已经存在的 key 不覆盖，避免把新采到的数据冲掉。 */
  restoreProgress(rows: readonly BlockProgress[]): void
}

/** 采样器读到的文档能力。 */
export interface SampledDocument {
  readonly documentElement: { readonly clientHeight: number }
  readonly visibilityState: string
  hasFocus(): boolean
  querySelectorAll(selector: string): Iterable<SampledElement>
}

/** 采样器读到的窗口能力。 */
export interface SampledWindow {
  readonly innerWidth: number
  readonly visualViewport?: { readonly height: number; readonly offsetTop: number } | null
}

/** 矩形的最小形状。 */
export interface DOMRectLike {
  readonly top: number
  readonly bottom: number
  readonly left: number
  readonly right: number
  readonly height: number
  readonly width: number
}

/** 采样器的依赖。 */
export interface ReaderOptions {
  readonly document: SampledDocument
  readonly window: SampledWindow
  /** 采样间隔，默认 500 毫秒。 */
  readonly intervalMs?: number
  /** 当前时刻，默认取系统时间。副作用从边界注入，便于测试。 */
  readonly now?: () => number
}

/**
 * 屏幕可见的纵向范围。手机浏览器地址栏伸缩、缩放都会改变它，所以取窗口和可视视口里更小的那个。
 * @param document - 文档。
 * @param window - 窗口，可能带 visualViewport。
 * @returns 以窗口坐标表示的可视上下边界。
 */
function screenBand(document: SampledDocument, window: SampledWindow): Interval {
  const layout = document.documentElement.clientHeight
  const visual = window.visualViewport?.height
  const height = visual === undefined ? layout : Math.min(layout, visual)
  const top = window.visualViewport?.offsetTop ?? 0
  return { start: Math.max(0, top), end: Math.max(0, top) + height }
}

/** 把一段绝对纵坐标换算成段内归一化区间。 */
function spanOf(top: number, height: number, band: Interval): Interval {
  const start = (Math.max(band.start, top) - top) / height
  const end = (Math.min(band.end, top + height) - top) / height
  return { start: Math.max(0, Math.min(1, start)), end: Math.max(0, Math.min(1, end)) }
}

/**
 * 二维可见面积。横向也要与视口求交，否则放大并横移后，屏幕外的分屏仍会被算成可见。
 * @param rect - 元素矩形。
 * @param band - 可视纵向范围。
 * @param width - 视口宽度。
 * @returns 交集面积。
 */
function visibleArea(rect: DOMRectLike, band: Interval, width: number): number {
  const top = Math.max(band.start, rect.top)
  const bottom = Math.min(band.end, rect.bottom)
  const left = Math.max(0, rect.left)
  const right = Math.min(width, rect.right)
  return Math.max(0, bottom - top) * Math.max(0, right - left)
}

/**
 * 把可视下边界收到常驻输入区之上。DSH 的 composer 是 sticky 定位，会盖住聊天区底部，
 * 那段文字其实看不到，不做裁剪会把覆盖与停留时间算高。
 * @param document - 文档。
 * @param band - 可视纵向范围。
 * @param portRect - 聊天区滚动容器的矩形。
 * @returns 裁掉输入区之后的纵向范围。
 */
function clampForComposer(document: SampledDocument, band: Interval, portRect: DOMRectLike): Interval {
  let end = band.end
  for (const seat of document.querySelectorAll('[data-composer-seat]')) {
    const rect = seat.getBoundingClientRect()
    if (rect.height <= 0 || rect.top >= end || rect.bottom <= band.start) continue
    if (rect.right <= portRect.left || rect.left >= portRect.right) continue
    end = Math.min(end, rect.top)
  }
  return { start: band.start, end }
}

/**
 * 读一个子元素里的可见文字长度。隐藏分支、公式、表格都不计。
 * 只做属性与标签判断，不触发样式计算，因此可以每轮对可见段各走一遍。
 * @param element - 待统计的元素。
 * @returns 字符数。
 */
function visibleTextLength(element: SampledElement): number {
  let total = 0
  for (const node of element.childNodes) {
    if (node.nodeType === TEXT_NODE) {
      total += node.textContent?.length ?? 0
      continue
    }
    if (!isElementNode(node)) continue
    const tag = node.tagName.toLowerCase()
    const facts: SubtreeFacts = {
      ariaHidden: node.getAttribute('aria-hidden') === 'true',
      formula: node.closest('.katex') !== null,
      hidden: node.hasAttribute('hidden'),
      closedDetails: tag !== 'summary' && node.closest('details:not([open])') !== null,
      table: node.closest('table') !== null,
    }
    if (!countsSubtree(facts)) continue
    total += visibleTextLength(node)
  }
  return total
}

function emptyPending(): { blocks: Map<string, PendingBlock>; visibleMs: number; switches: number } {
  return { blocks: new Map(), visibleMs: 0, switches: 0 }
}

/** 每个段落状态实例一个标识，状态被丢弃后重建会换新值。 */
function nextRoundId(): string {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * 建立 DOM 采样器。
 * @param options - 文档、窗口与采样间隔。
 * @returns 可启停的采样器。
 */
export function createReader(options: ReaderOptions): Reader {
  const { document, window, intervalMs = 500 } = options
  const clock = options.now ?? ((): number => Date.now())
  const totals = new Map<string, BlockProgress>()
  let pending = emptyPending()
  let session: string | undefined
  let lastTick = 0
  let timer: ReturnType<typeof setInterval> | undefined

  const collect = (band: Interval, viewportWidth: number): BlockSample[] => {
    const samples: BlockSample[] = []
    // 输入区遮挡按容器缓存：同一屏的所有行通常共用一个滚动容器，
    // 每行都重算一次会在长会话里变成固定开销。
    const composerBand = new Map<SampledElement, Interval>()
    for (const row of document.querySelectorAll('[data-chat-node-key]')) {
      const identity = rowIdentity(row)
      if (identity === undefined || !countsAsReading(identity)) continue
      const port = row.closest('[data-conversation-scroll]')
      if (port === null) continue
      const portRect = port.getBoundingClientRect()
      let inner = composerBand.get(port)
      if (inner === undefined) {
        inner = clampForComposer(document, band, portRect)
        composerBand.set(port, inner)
      }
      const streaming = row.querySelector('[data-streaming]') !== null
      // 会话标识挂在聊天区根节点上，跨会话的消息因此不会撞 key。
      const owner = row.closest('[data-conversation-session]')?.getAttribute('data-conversation-session') ?? ''
      const message = `${owner}:${identity.key}`
      const units = blockUnits([...row.querySelectorAll(BLOCK_SELECTOR)], row)
      for (const [index, block] of units.entries()) {
        if (!countsBlockUnit({ tag: block.tagName.toLowerCase(), streaming })) continue
        const rect = block.getBoundingClientRect()
        if (rect.height <= 0 || rect.width <= 0) continue
        if (rect.right <= 0 || rect.left >= viewportWidth) continue
        const top = Math.max(inner.start, portRect.top, rect.top)
        const bottom = Math.min(inner.end, portRect.bottom, rect.bottom)
        const visiblePx = bottom - top
        if (visiblePx <= 0) continue
        const chars = visibleTextLength(block)
        if (chars === 0) continue
        // 整行兜底（消息里没有任何块级元素）用独立后缀，避免与展开后的首个段落撞 key。
        const suffix = block === row ? 'row' : String(index)
        samples.push({
          key: `${message}:${suffix}`,
          message,
          sessionId: owner,
          chars,
          span: spanOf(rect.top, rect.height, { start: top, end: bottom }),
          visiblePx,
          visible: true,
        })
      }
    }
    return samples
  }

  /** 可见面积最大的聊天区即当前会话；换一个就算一次切换。 */
  const observeSession = (band: Interval, viewportWidth: number): void => {
    let best: string | undefined
    let bestArea = 0
    for (const root of document.querySelectorAll('[data-conversation-session]')) {
      const id = root.getAttribute('data-conversation-session')
      if (id === null || id === '') continue
      const area = visibleArea(root.getBoundingClientRect(), band, viewportWidth)
      if (area > bestArea) { bestArea = area; best = id }
    }
    if (best === undefined) return
    if (session !== undefined && session !== best) pending.switches += 1
    session = best
  }

  const addPending = (sample: BlockSample & { roundId: string }, delta: number): void => {
    const existing = pending.blocks.get(sample.key)
    if (existing === undefined) {
      pending.blocks.set(sample.key, {
        key: sample.key, message: sample.message, sessionId: sample.sessionId,
        chars: sample.chars, delta, roundId: sample.roundId,
      })
      return
    }
    pending.blocks.set(sample.key, { ...existing, chars: sample.chars, delta: existing.delta + delta })
  }

  const sample = (): void => {
    const now = clock()
    // 休眠或冻结后的第一个回调会带着整段时长，封顶避免一次把进度拉满。
    const elapsed = lastTick === 0 ? 0 : Math.min(now - lastTick, intervalMs * 3)
    lastTick = now
    if (elapsed <= 0) return

    const band = screenBand(document, window)
    const viewportWidth = window.innerWidth
    observeSession(band, viewportWidth)
    const samples = collect(band, viewportWidth)

    // 先淘汰过期的段落状态，再算分配池。否则页面从后台回来时，同一个段落会沿用
    // 离开前的满进度，既不分到读速，也永远不再产生增量，也就不会被判成新的一轮。
    for (const block of samples) {
      const previous = totals.get(block.key)
      if (previous === undefined || now - previous.lastSeen <= FORGET_AFTER_MS) continue
      // 只丢弃进度，保留待上报增量：上报一旦积压，删掉它们等于直接丢数据。
      totals.delete(block.key)
    }

    // 分配池只算这一轮真能推进的段落，到顶的段落不占预算。
    let poolChars = 0
    for (const block of samples) {
      if (!canAdvance(totals.get(block.key), block)) continue
      poolChars += poolWeightOf(block)
    }

    // 阅读时长按轮计一次：同屏十个段落不代表看了十倍的时间。
    let creditedMs = 0
    for (const block of samples) {
      const previous = totals.get(block.key)
      // 轮次标识跟着段落状态走：第一次创建时生成，状态被丢弃重建时换新值。
      // 采样读数本身不携带它，否则每轮都会把已有的标识冲掉。
      const roundId = previous?.roundId ?? nextRoundId()
      const advanced = advanceBlock(previous, block, now, elapsed, poolChars)
      const next = { ...advanced, roundId }
      totals.set(block.key, next)
      const delta = next.readChars - (previous?.readChars ?? 0)
      if (delta > 0) addPending({ ...block, roundId }, delta)
      if (next.visibleMs > (previous?.visibleMs ?? 0)) creditedMs = elapsed
    }
    pending.visibleMs += creditedMs

    // 离开视口的段落标记为不可见，超过丢弃时长就从内存里删掉。
    const seen = new Set(samples.map(block => block.key))
    for (const [key, progress] of totals) {
      if (seen.has(key)) continue
      if (now - progress.lastSeen > FORGET_AFTER_MS) {
        totals.delete(key)
        continue
      }
      if (!progress.visible) continue
      totals.set(key, advanceBlock(progress, {
        key: progress.key,
        message: progress.message,
        chars: progress.chars,
        span: { start: 0, end: 0 },
        visiblePx: 0,
        sessionId: progress.sessionId,
        visible: false,
      }, now, 0, 0))
    }
  }

  /** 把仍标记为可见的段落全部转为不可见，用于页面隐藏与停止。 */
  const markAllHidden = (now: number): void => {
    for (const [key, progress] of totals) {
      if (!progress.visible) continue
      totals.set(key, advanceBlock(progress, {
        key: progress.key,
        message: progress.message,
        sessionId: progress.sessionId,
        chars: progress.chars,
        span: { start: 0, end: 0 },
        visiblePx: 0,
        visible: false,
      }, now, 0, 0))
    }
  }

  return {
    start: () => {
      if (timer !== undefined) return
      lastTick = 0
      timer = setInterval(() => {
        if (document.visibilityState !== 'visible' || !document.hasFocus()) {
          markAllHidden(clock())
          lastTick = 0
          return
        }
        sample()
      }, intervalMs)
    },
    stop: () => {
      if (timer === undefined) return
      clearInterval(timer)
      timer = undefined
      markAllHidden(clock())
    },
    takePending: () => quantizeReading({
      blocks: [...pending.blocks.values()],
      visibleMs: pending.visibleMs,
      switches: pending.switches,
    }),
    commit: taken => {
      for (const block of taken.blocks) {
        const existing = pending.blocks.get(block.key)
        if (existing === undefined) continue
        const left = existing.delta - block.delta
        if (left > 0) pending.blocks.set(block.key, { ...existing, delta: left })
        else pending.blocks.delete(block.key)
      }
      pending.visibleMs = Math.max(0, pending.visibleMs - taken.visibleMs)
      pending.switches = Math.max(0, pending.switches - taken.switches)
    },
    snapshot: () => [...totals.values()],
    restoreProgress: rows => {
      for (const row of rows) {
        if (totals.has(row.key)) continue
        totals.set(row.key, row)
      }
    },
  }
}