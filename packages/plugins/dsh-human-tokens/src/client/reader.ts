/**
 * DOM 采样器：每 500 毫秒读一次聊天区的几何与文字，只记录段落的覆盖范围、
 * 停留和加权活跃时间。段落达到门槛前不更新 minTop/maxBottom、不计阅读时间。
 *
 * @module client/reader
 */

import { BUCKET_MS, bucketStartOf } from '../buckets.ts'
import { FORGET_AFTER_MS } from '../limits.ts'
import {
  BLOCK_SELECTOR,
  blockUnits,
  countsAsReading,
  countsBlockUnit,
  DWELL_MS,
  EDIT_GRACE_MS,
  IDLE_MS,
  messageKeyOf,
  MIN_VISIBLE_PX,
  ratioOf,
  rowIdentity,
  visibleHuksOf,
  type BlockSample,
  type Interval,
  type SampledElement,
  type VisitState,
} from './measure.ts'

/** 计入活跃操作的窗口事件。scroll 不在其中，避免程序自动跟随滚动冒充操作。 */
const ACTIVITY_EVENTS = [
  'keydown',
  'pointerdown',
  'pointermove',
  'wheel',
  'touchstart',
  'touchmove',
  'input',
  'compositionstart',
  'compositionupdate',
  'compositionend',
  'paste',
] as const

/** 会暂停阅读时间的事件。输入事件仍刷新活跃判定，但不计入阅读时间。 */
const EDITING_EVENTS = new Set<string>(['input', 'compositionstart', 'compositionupdate', 'paste'])

/** 一个段落在待上报桶里的样子。 */
export interface PendingBlock {
  /** 本地待上报条目标识，只在浏览器与 commit 内部使用。 */
  readonly key: string
  readonly message: string
  readonly blockIndex: number
  readonly sessionId: string
  readonly runId: string
  readonly huks: number
  readonly minTop: number
  readonly maxBottom: number
  readonly exposedMs: number
  readonly weightedActiveMs: number
}

/** 一个 UTC 5 分钟桶里的待上报增量。 */
export interface PendingBucket {
  readonly bucketStartMs: number
  readonly blocks: readonly PendingBlock[]
  readonly switches: number
}

/** 浏览器实际展示过的会话。 */
export interface PendingViewedSession {
  readonly sessionId: string
  readonly lastViewedAt: number
}

/** 攒着等上报的增量。 */
export interface PendingReading {
  readonly buckets: readonly PendingBucket[]
  readonly viewedSessions: readonly PendingViewedSession[]
}

/** 采样器接口。 */
export interface Reader {
  start: () => void
  stop: () => void
  takePending: () => PendingReading
  commit: (taken: PendingReading) => void
  snapshot: () => readonly VisitState[]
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

interface MutablePendingBucket {
  readonly bucketStartMs: number
  readonly blocks: Map<string, MutablePendingBlock>
  switches: number
}

interface MutablePendingBlock {
  key: string
  message: string
  blockIndex: number
  sessionId: string
  runId: string
  huks: number
  minTop: number
  maxBottom: number
  exposedMs: number
  weightedActiveMs: number
}

function screenBand(document: SampledDocument, window: SampledWindow): Interval {
  const layout = document.documentElement.clientHeight
  const visual = window.visualViewport?.height
  const height = visual === undefined ? layout : Math.min(layout, visual)
  const top = window.visualViewport?.offsetTop ?? 0
  return { start: Math.max(0, top), end: Math.max(0, top) + height }
}

function spanOf(top: number, height: number, band: Interval): Interval {
  const start = (Math.max(band.start, top) - top) / height
  const end = (Math.min(band.end, top + height) - top) / height
  return { start: Math.max(0, Math.min(1, start)), end: Math.max(0, Math.min(1, end)) }
}

function visibleArea(rect: DOMRectLike, band: Interval, width: number): number {
  const top = Math.max(band.start, rect.top)
  const bottom = Math.min(band.end, rect.bottom)
  const left = Math.max(0, rect.left)
  const right = Math.min(width, rect.right)
  return Math.max(0, bottom - top) * Math.max(0, right - left)
}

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

function cssHidden(element: SampledElement): boolean {
  if (element.checkVisibility === undefined) return false
  return !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
}

function isUiOnlyBlock(block: SampledElement): boolean {
  if (block.getAttribute('id') === 'footnote-label') return true
  const classes = block.getAttribute('class') ?? ''
  return classes.split(/\s+/).includes('sr-only')
}

function rowBasics(row: SampledElement): { units: SampledElement[]; owner: string } | undefined {
  const identity = rowIdentity(row)
  if (identity === undefined || !countsAsReading(identity)) return undefined
  if (row.querySelector('[data-streaming]') !== null) return undefined
  const ownerValue =
    row.closest('[data-conversation-session]')?.getAttribute('data-conversation-session') ?? ''
  // 段落按会话独立计量，没有会话标识的行无法归属，跳过。
  if (ownerValue === '') return undefined
  const units = blockUnits([...row.querySelectorAll(BLOCK_SELECTOR)], row).filter(
    (block) => !isUiOnlyBlock(block),
  )
  return { units, owner: ownerValue }
}

function identityOf(basics: { units: SampledElement[] }): string {
  return messageKeyOf(basics.units.map((unit) => unit.textContent ?? ''))
}

function nextRandomId(): string {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** 本地状态键按会话、消息和段号区分，同一段内容在两个可见会话里各自维护状态。 */
function stateKeyOf(sample: { sessionId: string; message: string; blockIndex: number }): string {
  return `${sample.sessionId}\u0000${sample.message}\u0000${sample.blockIndex}`
}

interface BucketSegment {
  readonly bucketStartMs: number
  readonly durationMs: number
}

function splitAcrossBuckets(startMs: number, endMs: number): BucketSegment[] {
  const segments: BucketSegment[] = []
  let cursor = startMs
  while (cursor < endMs) {
    const bucketStartMs = bucketStartOf(cursor)
    const next = Math.min(endMs, bucketStartMs + BUCKET_MS)
    segments.push({ bucketStartMs, durationMs: next - cursor })
    cursor = next
  }
  return segments
}

/**
 * 建立 DOM 采样器。
 * @param options - 文档、窗口与采样间隔。
 * @returns 可启停的采样器。
 */
export function createReader(options: ReaderOptions): Reader {
  const { document, window, intervalMs = 500 } = options
  const clock = options.now ?? ((): number => Date.now())
  const states = new Map<string, VisitState>()
  const pendingBuckets = new Map<number, MutablePendingBucket>()
  const pendingViewedSessions = new Map<string, number>()
  let currentSession: string | undefined
  let lastTick = 0
  let timer: ReturnType<typeof setInterval> | undefined
  let pausedAt: number | undefined
  let lastInteraction = clock()
  let editingUntil = 0
  let composing = false
  let listening = false
  const activityListeners: Array<[string, () => void]> = []

  const markAllHidden = (): void => {
    for (const [key, state] of states) {
      if (!state.visible) continue
      states.set(key, { ...state, visible: false, lastActiveAt: null })
    }
  }

  const pause = (): void => {
    const now = clock()
    if (pausedAt === undefined) pausedAt = now
    lastTick = 0
    markAllHidden()
  }

  const onActivity = (type: string): void => {
    const now = clock()
    lastInteraction = now
    if (type === 'compositionstart') composing = true
    if (type === 'compositionend') {
      composing = false
      editingUntil = Math.max(editingUntil, now + EDIT_GRACE_MS)
      return
    }
    if (EDITING_EVENTS.has(type)) editingUntil = Math.max(editingUntil, now + EDIT_GRACE_MS)
  }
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
    window.addEventListener('focus', onResume, { capture: true })
    window.addEventListener('blur', pause, { capture: true })
    for (const type of ACTIVITY_EVENTS) {
      const listener = (): void => {
        onActivity(type)
      }
      activityListeners.push([type, listener])
      window.addEventListener(type, listener, { capture: true, passive: true })
    }
  }
  const unlisten = (): void => {
    if (!listening) return
    listening = false
    document.removeEventListener('visibilitychange', onVisibility)
    window.removeEventListener('focus', onResume, { capture: true })
    window.removeEventListener('blur', pause, { capture: true })
    for (const [type, listener] of activityListeners) {
      window.removeEventListener(type, listener, { capture: true })
    }
    activityListeners.length = 0
  }

  const pendingBucketOf = (bucketStartMs: number): MutablePendingBucket => {
    let bucket = pendingBuckets.get(bucketStartMs)
    if (bucket === undefined) {
      bucket = { bucketStartMs, blocks: new Map(), switches: 0 }
      pendingBuckets.set(bucketStartMs, bucket)
    }
    return bucket
  }

  const observeSession = (band: Interval, viewportWidth: number, now: number): void => {
    let best: string | undefined
    let bestArea = 0
    for (const root of document.querySelectorAll('[data-conversation-session]')) {
      const id = root.getAttribute('data-conversation-session')
      if (id === null || id === '') continue
      const area = visibleArea(root.getBoundingClientRect(), band, viewportWidth)
      if (area <= 0) continue
      // /side 可以同时展示两个会话，两个都会产生阅读量和产出，都需要记录为看过。
      const previousViewed = pendingViewedSessions.get(id)
      if (previousViewed === undefined || now > previousViewed) pendingViewedSessions.set(id, now)
      if (area > bestArea) {
        bestArea = area
        best = id
      }
    }
    if (best !== undefined) {
      const previous = currentSession
      if (previous !== undefined && previous !== best) {
        pendingBucketOf(bucketStartOf(now)).switches += 1
      }
      currentSession = best
    }
  }

  const collect = (band: Interval, viewportWidth: number): BlockSample[] => {
    const samples: BlockSample[] = []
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
      const created: Array<{
        blockIndex: number
        huks: number
        span: Interval
        visiblePx: number
      }> = []
      for (const [blockIndex, block] of basics.units.entries()) {
        if (!countsBlockUnit({ tag: block.tagName.toLowerCase(), streaming: false })) continue
        const rect = block.getBoundingClientRect()
        if (rect.height <= 0 || rect.width <= 0) continue
        if (cssHidden(block)) continue
        if (rect.right <= 0 || rect.left >= viewportWidth) continue
        const top = Math.max(inner.start, portRect.top, rect.top)
        const bottom = Math.min(inner.end, portRect.bottom, rect.bottom)
        const visiblePx = bottom - top
        if (visiblePx <= 0) continue
        const huks = visibleHuksOf(block)
        if (huks === 0) continue
        created.push({
          blockIndex,
          huks,
          span: spanOf(rect.top, rect.height, { start: top, end: bottom }),
          visiblePx,
        })
      }
      if (created.length === 0) continue
      const messageKey = identityOf(basics)
      for (const item of created) {
        samples.push({
          message: messageKey,
          blockIndex: item.blockIndex,
          sessionId: basics.owner,
          huks: item.huks,
          span: item.span,
          visiblePx: item.visiblePx,
        })
      }
    }
    const bestByKey = new Map<string, BlockSample>()
    for (const sample of samples) {
      const key = stateKeyOf(sample)
      const previous = bestByKey.get(key)
      if (previous === undefined || sample.visiblePx > previous.visiblePx) {
        bestByKey.set(key, sample)
      }
    }
    return [...bestByKey.values()]
  }

  const upsertBlock = (
    state: VisitState,
    item: BlockSample,
    minTop: number,
    maxBottom: number,
    bucketStartMs: number,
    exposedMs: number,
    weightedActiveMs: number,
  ): void => {
    const bucket = pendingBucketOf(bucketStartMs)
    const pendingKey = `${state.key}\u0000${state.runId}`
    let entry = bucket.blocks.get(pendingKey)
    if (entry === undefined) {
      entry = {
        key: pendingKey,
        message: item.message,
        blockIndex: item.blockIndex,
        sessionId: item.sessionId,
        runId: state.runId,
        huks: item.huks,
        minTop,
        maxBottom,
        exposedMs,
        weightedActiveMs,
      }
      bucket.blocks.set(pendingKey, entry)
      return
    }
    entry.huks = Math.max(entry.huks, item.huks)
    entry.minTop = Math.min(entry.minTop, minTop)
    entry.maxBottom = Math.max(entry.maxBottom, maxBottom)
    entry.exposedMs += exposedMs
    entry.weightedActiveMs += weightedActiveMs
  }

  const sample = (): void => {
    const now = clock()
    if (pausedAt !== undefined) {
      const idle = now - pausedAt
      if (idle > 0) {
        for (const [key, state] of states)
          states.set(key, { ...state, lastSeen: state.lastSeen + idle })
      }
      pausedAt = undefined
    }
    const raw = lastTick === 0 ? 0 : Math.max(0, now - lastTick)
    const elapsed = Math.min(raw, intervalMs * 3)
    lastTick = now
    if (elapsed <= 0) return

    const band = screenBand(document, window)
    const viewportWidth = window.innerWidth
    observeSession(band, viewportWidth, now)
    const samples = collect(band, viewportWidth)
    const sampleKeys = new Set(samples.map((item) => stateKeyOf(item)))
    // 定时器被长时间节流时，只有本轮仍在视口里的段落才能把这段间隔算作持续可见。
    if (raw > elapsed) {
      const gap = raw - elapsed
      for (const [key, state] of states) {
        if (sampleKeys.has(key)) states.set(key, { ...state, lastSeen: state.lastSeen + gap })
      }
    }
    for (const [key, state] of states) {
      if (now - state.lastSeen > FORGET_AFTER_MS) states.delete(key)
    }

    const readingActive = now - lastInteraction <= IDLE_MS && now >= editingUntil && !composing
    const activeItems: Array<{
      readonly state: VisitState
      readonly item: BlockSample
      readonly minTop: number
      readonly maxBottom: number
      readonly weight: number
    }> = []
    for (const item of samples) {
      const key = stateKeyOf(item)
      let state = states.get(key)
      if (state === undefined) {
        state = {
          key,
          runId: nextRandomId(),
          message: item.message,
          blockIndex: item.blockIndex,
          sessionId: item.sessionId,
          huks: item.huks,
          minTop: 0,
          maxBottom: 0,
          dwellMs: 0,
          qualified: false,
          lastActiveAt: null,
          visible: true,
          lastSeen: now,
        }
      }
      const eligible = item.visiblePx >= MIN_VISIBLE_PX && item.huks > 0
      let next: VisitState = {
        ...state,
        huks: Math.max(state.huks, item.huks),
        visible: true,
        lastSeen: now,
      }
      if (!readingActive || !eligible) {
        states.set(key, { ...next, lastActiveAt: null })
        continue
      }
      // 只把上一轮也持续活跃且露出达标的时段计入；本轮才出现或中断过的段落从 0 起算。
      const credited =
        state.lastActiveAt === null ? 0 : Math.max(0, Math.min(now - state.lastActiveAt, elapsed))
      next = { ...next, lastActiveAt: now }
      const dwellMs = state.dwellMs + credited
      let qualified = state.qualified
      let minTop = state.minTop
      let maxBottom = state.maxBottom
      if (!qualified && dwellMs >= DWELL_MS) {
        qualified = true
        minTop = item.span.start
        maxBottom = item.span.end
      }
      if (!qualified) {
        next = { ...next, dwellMs, qualified: false }
        states.set(key, next)
        continue
      }
      if (state.qualified) {
        minTop = Math.min(minTop, item.span.start)
        maxBottom = Math.max(maxBottom, item.span.end)
      }
      next = { ...next, dwellMs, qualified: true, minTop, maxBottom }
      states.set(key, next)
      upsertBlock(next, item, minTop, maxBottom, bucketStartOf(now), 0, 0)
      const creditSegments = credited > 0 ? splitAcrossBuckets(now - credited, now) : []
      for (const segment of creditSegments) {
        upsertBlock(next, item, minTop, maxBottom, segment.bucketStartMs, segment.durationMs, 0)
      }
      if (credited > 0) {
        activeItems.push({
          state: next,
          item,
          minTop,
          maxBottom,
          weight: item.huks * ratioOf(item.span),
        })
      }
    }
    const totalWeight = activeItems.reduce((sum, item) => sum + item.weight, 0)
    if (totalWeight > 0) {
      const segments = splitAcrossBuckets(now - elapsed, now)
      for (const active of activeItems) {
        for (const segment of segments) {
          const weightedActiveMs = (active.weight * segment.durationMs) / totalWeight
          upsertBlock(
            active.state,
            active.item,
            active.minTop,
            active.maxBottom,
            segment.bucketStartMs,
            0,
            weightedActiveMs,
          )
        }
      }
    }
    for (const [key, state] of states) {
      if (sampleKeys.has(key)) continue
      if (state.visible || state.lastActiveAt !== null) {
        states.set(key, { ...state, visible: false, lastActiveAt: null })
      }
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
      markAllHidden()
    },
    takePending: () => {
      const buckets: PendingBucket[] = []
      for (const bucket of [...pendingBuckets.values()].toSorted(
        (a, b) => a.bucketStartMs - b.bucketStartMs,
      )) {
        const blocks = [...bucket.blocks.values()].map((block) => ({
          ...block,
          exposedMs: Math.floor(block.exposedMs),
          weightedActiveMs: Math.floor(block.weightedActiveMs),
        }))
        if (blocks.length === 0 && bucket.switches === 0) {
          continue
        }
        buckets.push({
          bucketStartMs: bucket.bucketStartMs,
          blocks,
          switches: bucket.switches,
        })
      }
      const viewed = new Map(pendingViewedSessions)
      if (currentSession !== undefined && (buckets.length > 0 || viewed.size > 0)) {
        viewed.set(currentSession, Math.max(viewed.get(currentSession) ?? 0, clock()))
      }
      return {
        buckets,
        viewedSessions: [...viewed.entries()].map(([sessionId, lastViewedAt]) => ({
          sessionId,
          lastViewedAt,
        })),
      }
    },
    commit: (taken) => {
      for (const sent of taken.buckets) {
        const bucket = pendingBuckets.get(sent.bucketStartMs)
        if (bucket === undefined) continue
        for (const sentBlock of sent.blocks) {
          const entry = bucket.blocks.get(sentBlock.key)
          if (entry === undefined) continue
          entry.exposedMs = Math.max(0, entry.exposedMs - sentBlock.exposedMs)
          entry.weightedActiveMs = Math.max(0, entry.weightedActiveMs - sentBlock.weightedActiveMs)
          const unchanged =
            entry.minTop === sentBlock.minTop &&
            entry.maxBottom === sentBlock.maxBottom &&
            entry.huks === sentBlock.huks
          if (unchanged && entry.exposedMs < 1 && entry.weightedActiveMs < 1) {
            bucket.blocks.delete(sentBlock.key)
          }
        }
        bucket.switches = Math.max(0, bucket.switches - sent.switches)
        if (bucket.blocks.size === 0 && bucket.switches === 0) {
          pendingBuckets.delete(sent.bucketStartMs)
        }
      }
      for (const viewed of taken.viewedSessions) {
        const pending = pendingViewedSessions.get(viewed.sessionId)
        if (pending !== undefined && pending <= viewed.lastViewedAt) {
          pendingViewedSessions.delete(viewed.sessionId)
        }
      }
    },
    snapshot: () => [...states.values()],
  }
}
