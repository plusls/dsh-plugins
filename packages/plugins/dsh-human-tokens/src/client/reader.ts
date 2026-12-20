/**
 * DOM 采样器：每 500 毫秒读一次聊天区的几何与文字长度，推进各段落的进度条。
 *
 * 它只认三件事：段落可见多久、露出多大范围、这一轮是否在活跃阅读。段落进度与活跃时间都来自
 * 同一份按可见字符分摊的活跃时间，但进度只给通过门槛且有空间的段落；只要没有任何段落
 * 还有空间，整轮冻结。消息内容身份在客户端用哈希生成，首读与回读的归类在 Host。
 *
 * @module client/reader
 */

import {
  advanceBlock,
  attentionOf,
  BLOCK_SELECTOR,
  blockUnits,
  countsAsReading,
  countsBlockUnit,
  countsSubtree,
  FORGET_AFTER_MS,
  hasProgressRoom,
  IDLE_MS,
  isElementNode,
  messageKeyOf,
  MIN_VISIBLE_PX,
  poolWeightOf,
  rowIdentity,
  TEXT_NODE,
  type BlockProgress,
  type BlockSample,
  type Interval,
  type SampledElement,
  type SubtreeFacts,
} from './measure.ts'

/** 单批最多带多少条消息产出记录，与 Host 的校验上限一致；剩下的留到下一批。 */
const MAX_PRODUCED_PER_BATCH = 2000

/** 计入活跃操作的事件类型。它们只用于刷新最后操作时间。 */
// 不监听 scroll：DSH 的自动跟随滚动由程序改写 scrollTop 触发，会冒充用户操作，让挂机永不空闲。
const ACTIVITY_EVENTS = [
  'keydown',
  'pointerdown',
  'pointermove',
  'wheel',
  'touchstart',
  'touchmove',
  'input',
  'compositionupdate',
] as const

/** 一个段落在待上报批次里的样子。 */
export interface PendingBlock {
  readonly key: string
  readonly stateId: string
  readonly message: string
  readonly sessionId: string
  readonly chars: number
  /** 本段当前状态的累计进度绝对值，Host 用它取历史最大值。 */
  readonly progress: number
  /** 这次上报相对上一次的进度增量。 */
  readonly delta: number
  /** 分摊到这一段的活跃毫秒数。 */
  readonly activeMs: number
  /** 本状态第一次产生正进度，用于 Host 判断重读。 */
  readonly firstProgress: boolean
}

/** 一条被观察到的 AI 回复产出量。 */
export interface PendingProduced {
  readonly message: string
  readonly chars: number
}

/** 攒着等上报的增量。 */
export interface PendingReading {
  readonly blocks: readonly PendingBlock[]
  readonly produced: readonly PendingProduced[]
  readonly switches: number
}

/**
 * 把待上报增量整理成可发送的形式。进度条与时间是浮点估算，这里只取整数部分，
 * 小数留到下一轮；否则 Host 的整数校验会把整批上报拒掉。
 * @param pending - 原始待上报增量。
 * @returns 只含整数增量的批次。
 */
export function quantizeReading(pending: PendingReading): PendingReading {
  const blocks: PendingBlock[] = []
  for (const block of pending.blocks) {
    const delta = Math.floor(block.delta)
    const activeMs = Math.floor(block.activeMs)
    if (delta > 0 || activeMs > 0) {
      blocks.push({
        ...block,
        progress: Math.floor(block.progress),
        delta,
        activeMs,
        firstProgress: block.firstProgress && delta > 0,
      })
    }
  }
  const produced: PendingProduced[] = []
  for (const entry of pending.produced.slice(0, MAX_PRODUCED_PER_BATCH)) {
    const chars = Math.floor(entry.chars)
    if (chars > 0) produced.push({ message: entry.message, chars })
  }
  return { blocks, produced, switches: pending.switches }
}

/** 采样器接口。 */
export interface Reader {
  start: () => void
  stop: () => void
  /**
   * 取出可以发送的增量。进度条是浮点，这里取整数部分，小数留到下一轮，
   * 所以调用后内部不清零；发送成功时必须调用 {@link commit} 扣除已发送的部分。
   * @returns 待上报的增量。
   */
  takePending: () => PendingReading
  /**
   * 扣除已经成功上报的部分。只在发送成功后调用。
   * @param taken - 上报成功的那一批。
   */
  commit: (taken: PendingReading) => void
  /** 导出当前所有段落的进度，供刷新后接着算。 */
  snapshot: () => readonly BlockProgress[]
  /** 恢复进度。已经存在的 key 不覆盖，避免把新采到的数据冲掉。 */
  restoreProgress: (rows: readonly BlockProgress[]) => void
}

/** 事件监听需要的最小接口。 */
export interface SampledEventTarget {
  addEventListener: (
    type: string,
    listener: () => void,
    options?: { capture?: boolean; passive?: boolean },
  ) => void
  removeEventListener: (type: string, listener: () => void, options?: { capture?: boolean }) => void
}

/** 采样器读到的文档能力。 */
export interface SampledDocument extends SampledEventTarget {
  readonly documentElement: { readonly clientHeight: number }
  readonly visibilityState: string
  hasFocus: () => boolean
  querySelectorAll: (selector: string) => Iterable<SampledElement>
}

/** 采样器读到的窗口能力。 */
export interface SampledWindow extends SampledEventTarget {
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
function clampForComposer(
  document: SampledDocument,
  band: Interval,
  portRect: DOMRectLike,
): Interval {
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
 * 判断一个元素是否被 CSS 隐藏。测试替身没有这个方法时当作可见。
 * @param element - 待检查元素。
 * @returns 是否不可见。
 */
function cssHidden(element: SampledElement): boolean {
  if (element.checkVisibility === undefined) return false
  return !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
}

/**
 * 读一个子元素里的可见文字长度。隐藏分支、公式、表格、CSS 隐藏元素都不计。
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
      cssHidden: cssHidden(node),
    }
    if (!countsSubtree(facts)) continue
    total += visibleTextLength(node)
  }
  return total
}

interface PendingState {
  blocks: Map<string, PendingBlock>
  switches: number
}

function emptyPending(): PendingState {
  return { blocks: new Map(), switches: 0 }
}

/** 脚注标题等只给读屏用的界面块既不计字也不进内容身份，避免随界面语言改变。 */
function isUiOnlyBlock(block: SampledElement): boolean {
  if (block.getAttribute('id') === 'footnote-label') return true
  const classes = block.getAttribute('class') ?? ''
  return classes.split(/\s+/).includes('sr-only')
}

/** 读取一行里参与统计的段落；流式回复返回 undefined。 */
function rowBasics(
  row: SampledElement,
): { units: SampledElement[]; owner: string; nodeKey: string } | undefined {
  const identity = rowIdentity(row)
  if (identity === undefined || !countsAsReading(identity)) return undefined
  if (row.querySelector('[data-streaming]') !== null) return undefined
  const units = blockUnits([...row.querySelectorAll(BLOCK_SELECTOR)], row).filter(
    (block) => !isUiOnlyBlock(block),
  )
  const nodeKey = row.getAttribute('data-chat-node-key') ?? identity.key
  const owner =
    row.closest('[data-conversation-session]')?.getAttribute('data-conversation-session') ?? ''
  return { units, owner, nodeKey }
}
/** 取一行的内容身份；正文原位变化也必须换身份，所以每次重新计算。 */
function identityOf(basics: { units: SampledElement[]; nodeKey: string }): string {
  return messageKeyOf(
    basics.nodeKey,
    basics.units.map((unit) => unit.textContent ?? ''),
  )
}
/** 每个本地段落状态一个标识，状态重建时更换。 */
function nextStateId(): string {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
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
  /** 已经发出过首次进度标记的状态，按状态标识记录。 */
  const progressed = new Set<string>()
  /** Host 已经收到的产出字符数。 */
  const producedKnown = new Map<string, number>()
  /** 等下一次上报的产出变化。 */
  const producedPending = new Map<string, number>()
  let pending = emptyPending()
  let session: string | undefined
  let lastTick = 0
  let timer: ReturnType<typeof setInterval> | undefined
  /** 页面隐藏、失焦或冻结期间不推进丢弃计时。 */
  let pausedAt: number | undefined
  /** 最后一次操作的时间，用于空闲判定。 */
  let lastInteraction = clock()
  let listening = false

  /** 把仍标记为可见的段落全部转为不可见，用于页面暂停与停止。 */
  const markAllHidden = (now: number): void => {
    for (const [key, progress] of totals) {
      if (!progress.visible) continue
      totals.set(
        key,
        advanceBlock(
          progress,
          {
            key: progress.key,
            message: progress.message,
            sessionId: progress.sessionId,
            chars: progress.chars,
            span: { start: 0, end: 0 },
            visiblePx: 0,
            visible: false,
          },
          now,
          { elapsedMs: 0, attentionMs: 0, active: false },
        ),
      )
    }
  }

  const pause = (): void => {
    const now = clock()
    if (pausedAt === undefined) pausedAt = now
    lastTick = 0
    markAllHidden(now)
  }

  // 事件处理器集中刷新时间戳，不读 DOM、不做分配，所以高频 pointermove 的开销可以忽略。
  const onActivity = (): void => {
    lastInteraction = clock()
  }
  // 回到前台或重新聚焦与上一次采样之间可能隔着冻结的整段墙钟，重置计时基线避免补记。
  const onResume = (): void => {
    lastInteraction = clock()
    lastTick = 0
  }
  const onVisibility = (): void => {
    if (document.visibilityState === 'visible') onResume()
    else pause()
  }
  const listen = (): void => {
    if (listening) return
    listening = true
    lastInteraction = clock()
    document.addEventListener('visibilitychange', onVisibility)
    for (const type of ACTIVITY_EVENTS)
      window.addEventListener(type, onActivity, { capture: true, passive: true })
    window.addEventListener('focus', onResume, { capture: true })
    window.addEventListener('blur', pause, { capture: true })
  }
  const unlisten = (): void => {
    if (!listening) return
    listening = false
    document.removeEventListener('visibilitychange', onVisibility)
    for (const type of ACTIVITY_EVENTS)
      window.removeEventListener(type, onActivity, { capture: true })
    window.removeEventListener('focus', onResume, { capture: true })
    window.removeEventListener('blur', pause, { capture: true })
  }

  const collect = (band: Interval, viewportWidth: number): BlockSample[] => {
    const samples: BlockSample[] = []
    // 输入区遮挡按容器缓存：同一屏的所有行通常共用一个滚动容器。
    const composerBand = new Map<SampledElement, Interval>()
    for (const row of document.querySelectorAll('[data-chat-node-key]')) {
      const basics = rowBasics(row)
      if (basics === undefined) continue
      const port = row.closest('[data-conversation-scroll]')
      if (port === null) continue
      const portRect = port.getBoundingClientRect()
      let inner = composerBand.get(port)
      if (inner === undefined) {
        inner = clampForComposer(document, band, portRect)
        composerBand.set(port, inner)
      }
      const visible: Array<{ key: string; chars: number; span: Interval; visiblePx: number }> = []
      for (const [index, block] of basics.units.entries()) {
        if (!countsBlockUnit({ tag: block.tagName.toLowerCase(), streaming: false })) continue
        const rect = block.getBoundingClientRect()
        if (rect.height <= 0 || rect.width <= 0) continue
        if (cssHidden(block)) continue
        if (rect.right <= 0 || rect.left >= viewportWidth) continue
        const top = Math.max(inner.start, portRect.top, rect.top)
        const bottom = Math.min(inner.end, portRect.bottom, rect.bottom)
        const visiblePx = bottom - top
        if (visiblePx <= 0) continue
        const chars = visibleTextLength(block)
        if (chars === 0) continue
        // 整行兜底（消息里没有任何块级元素）用独立后缀，避免与展开后的首个段落撞 key。
        const suffix = block === row ? 'row' : String(index)
        visible.push({
          key: suffix,
          chars,
          span: spanOf(rect.top, rect.height, { start: top, end: bottom }),
          visiblePx,
        })
      }
      if (visible.length === 0) continue
      const messageKey = identityOf(basics)
      for (const item of visible) {
        samples.push({
          key: `${messageKey}:${item.key}`,
          message: messageKey,
          sessionId: basics.owner,
          chars: item.chars,
          span: item.span,
          visiblePx: item.visiblePx,
          visible: true,
        })
      }
    }
    // 同屏出现的相同内容共用一条状态与一次注意力，避免重复样本。
    return [...new Map(samples.map((sample) => [sample.key, sample])).values()]
  }
  /** 扫描已完成回复的全文产出量，视野外的内容也算，因为「产出」和「读没读到」是两回事。 */
  const scanProduced = (): void => {
    for (const row of document.querySelectorAll('[data-chat-node-key]')) {
      const basics = rowBasics(row)
      if (basics === undefined) continue
      let chars = 0
      for (const block of basics.units) {
        if (!countsBlockUnit({ tag: block.tagName.toLowerCase(), streaming: false })) continue
        if (cssHidden(block)) continue
        chars += visibleTextLength(block)
      }
      if (chars === 0) continue
      const message = identityOf(basics)
      // 只在新值更大时排队：文本变短时既不上报，也不能覆盖更大的待上报值。
      const seen = Math.max(producedKnown.get(message) ?? 0, producedPending.get(message) ?? 0)
      if (chars <= seen) continue
      producedPending.set(message, chars)
    }
  }
  /** 可见面积最大的聊天区即当前会话；换一个就算一次切换。 */
  const observeSession = (band: Interval, viewportWidth: number): void => {
    let best: string | undefined
    let bestArea = 0
    for (const root of document.querySelectorAll('[data-conversation-session]')) {
      const id = root.getAttribute('data-conversation-session')
      if (id === null || id === '') continue
      const area = visibleArea(root.getBoundingClientRect(), band, viewportWidth)
      if (area > bestArea) {
        bestArea = area
        best = id
      }
    }
    if (best === undefined) return
    if (session !== undefined && session !== best) pending.switches += 1
    session = best
  }

  const addPending = (
    sample: BlockSample,
    stateId: string,
    progress: number,
    delta: number,
    activeMs: number,
  ): void => {
    const pendingKey = `${sample.key}\u0000${stateId}\u0000${sample.sessionId}`
    const existing = pending.blocks.get(pendingKey)
    const first = delta > 0 && !progressed.has(stateId)
    if (first) progressed.add(stateId)
    if (existing === undefined) {
      pending.blocks.set(pendingKey, {
        key: sample.key,
        stateId,
        message: sample.message,
        sessionId: sample.sessionId,
        chars: sample.chars,
        progress,
        delta,
        activeMs,
        firstProgress: first,
      })
      return
    }
    pending.blocks.set(pendingKey, {
      ...existing,
      chars: sample.chars,
      progress: Math.max(existing.progress, progress),
      delta: existing.delta + delta,
      activeMs: existing.activeMs + activeMs,
      firstProgress: existing.firstProgress || first,
    })
  }
  const sample = (): void => {
    const now = clock()
    if (pausedAt !== undefined) {
      const idle = now - pausedAt
      if (idle > 0) {
        for (const [key, progress] of totals)
          totals.set(key, { ...progress, lastSeen: progress.lastSeen + idle })
      }
      pausedAt = undefined
    }
    // 休眠或冻结后的第一个回调会带着整段时长；超出可计部分不能算作离开视口的时长。
    const raw = lastTick === 0 ? 0 : Math.max(0, now - lastTick)
    const elapsed = Math.min(raw, intervalMs * 3)
    lastTick = now
    if (raw > elapsed) {
      for (const [key, progress] of totals)
        totals.set(key, { ...progress, lastSeen: progress.lastSeen + raw - elapsed })
    }
    if (elapsed <= 0) return

    const band = screenBand(document, window)
    const viewportWidth = window.innerWidth
    observeSession(band, viewportWidth)
    const samples = collect(band, viewportWidth)

    // 先淘汰过期的段落状态。页面暂停期间已经平移 lastSeen，不会因为失焦被当成离开。
    for (const block of samples) {
      const previous = totals.get(block.key)
      if (previous === undefined || now - previous.lastSeen <= FORGET_AFTER_MS) continue
      // 只丢弃进度，保留待上报增量：上报一旦积压，删掉它们等于直接丢数据。
      totals.delete(block.key)
      progressed.delete(previous.stateId)
    }

    // 只有至少一个可见段落还有推进空间时才计时；全部读满时盯着屏幕不算阅读，本轮冻结。
    const potential = samples.some(
      (block) => block.visiblePx >= MIN_VISIBLE_PX && hasProgressRoom(totals.get(block.key), block),
    )
    const active = potential && now - lastInteraction <= IDLE_MS
    let totalWeight = 0
    for (const block of samples) totalWeight += poolWeightOf(block)

    for (const block of samples) {
      const previous = totals.get(block.key)
      const attentionMs = active ? attentionOf(block, elapsed, totalWeight) : 0
      const advanced = advanceBlock(previous, block, now, {
        elapsedMs: elapsed,
        attentionMs,
        active,
      })
      const next = { ...advanced, stateId: previous?.stateId ?? nextStateId() }
      totals.set(block.key, next)
      if (!active) continue
      const delta = next.readChars - (previous?.readChars ?? 0)
      if (delta > 0 || attentionMs > 0)
        addPending(block, next.stateId, next.readChars, delta, attentionMs)
    }
    // 离开视口的段落标记为不可见，超过丢弃时长就从内存里删掉。
    const seen = new Set(samples.map((block) => block.key))
    for (const [key, progress] of totals) {
      if (seen.has(key)) continue
      if (now - progress.lastSeen > FORGET_AFTER_MS) {
        totals.delete(key)
        progressed.delete(progress.stateId)
        continue
      }
      if (!progress.visible) continue
      totals.set(
        key,
        advanceBlock(
          progress,
          {
            key: progress.key,
            message: progress.message,
            chars: progress.chars,
            span: { start: 0, end: 0 },
            visiblePx: 0,
            sessionId: progress.sessionId,
            visible: false,
          },
          now,
          { elapsedMs: 0, attentionMs: 0, active: false },
        ),
      )
    }
  }
  return {
    start: () => {
      if (timer !== undefined) return
      listen()
      lastTick = 0
      timer = setInterval(() => {
        if (document.visibilityState !== 'visible' || !document.hasFocus()) {
          pause()
          return
        }
        sample()
      }, intervalMs)
    },
    stop: () => {
      if (timer === undefined) return
      clearInterval(timer)
      timer = undefined
      unlisten()
      markAllHidden(clock())
    },
    takePending: () => {
      // 产出只需要在上报前更新，避免每 500 毫秒遍历整段会话的 DOM。
      scanProduced()
      return quantizeReading({
        blocks: [...pending.blocks.values()],
        produced: [...producedPending].map(([message, chars]) => ({ message, chars })),
        switches: pending.switches,
      })
    },
    commit: (taken) => {
      for (const block of taken.blocks) {
        const pendingKey = `${block.key}\u0000${block.stateId}\u0000${block.sessionId}`
        const existing = pending.blocks.get(pendingKey)
        if (existing === undefined) continue
        const deltaLeft = existing.delta - block.delta
        const msLeft = existing.activeMs - block.activeMs
        const first = existing.firstProgress && !(block.firstProgress && block.delta > 0)
        if (deltaLeft > 0 || msLeft > 0) {
          pending.blocks.set(pendingKey, {
            ...existing,
            delta: Math.max(0, deltaLeft),
            activeMs: Math.max(0, msLeft),
            firstProgress: first,
          })
        } else {
          pending.blocks.delete(pendingKey)
        }
      }
      for (const entry of taken.produced) {
        const current = producedPending.get(entry.message)
        if (current === entry.chars) producedPending.delete(entry.message)
        const known = producedKnown.get(entry.message) ?? 0
        if (entry.chars > known) producedKnown.set(entry.message, entry.chars)
      }
      pending.switches = Math.max(0, pending.switches - taken.switches)
    },
    snapshot: () => [...totals.values()],
    restoreProgress: (rows) => {
      for (const row of rows) {
        if (totals.has(row.key)) continue
        const stateId = row.stateId === '' ? nextStateId() : row.stateId
        totals.set(row.key, { ...row, stateId })
        // 恢复的状态已经产生过进度，首次标记不应在本页重新发送。
        if (row.readChars > 0) progressed.add(stateId)
      }
    },
  }
}
