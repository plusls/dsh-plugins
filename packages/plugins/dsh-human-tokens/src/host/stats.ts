/**
 * 汇总查询：从 UTC 5 分钟桶按请求时区聚合今日、最近若干天、今日 5 分钟桶和会话排行。
 * 产出量由 ProducedCache 传入，按同时保留的 180 天窗口计算阅读比例。
 *
 * StatsCache 统一维护三个由 SQLite 派生的滑动窗口视图：180 天桶总量、14 天会话块状态和
 * 当前时区的天/槽聚合（只保留最近一次请求的今天窗口）。三个视图共享数据版本、时钟和
 * mergeBatch 增量；历史日期只额外加载对应日期的天/槽窗口，不替换今日窗口。
 *
 * @module host/stats
 */

import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { effectiveSpan } from '../limits.ts'
import {
  EMPTY_DAY,
  type DayStats,
  type DatedStats,
  type SessionStats,
  type SlotStats,
  type StatsResponse,
} from '../stats-contract.ts'
import type { AppliedBlock, AppliedBucket } from './merge.ts'
import type { ProducedSummary } from './produced.ts'
import { shiftDayKey } from './records.ts'
import {
  BLOCK_RETENTION_MS,
  BUCKET_RETENTION_MS,
  DAY_MS,
  VIEWED_SESSION_RETENTION_MS,
} from './retention.ts'

export { EMPTY_DAY } from '../stats-contract.ts'
export type {
  DayStats,
  DatedStats,
  SlotStats,
  SessionStats,
  StatsResponse,
} from '../stats-contract.ts'

/** 默认返回最近多少天。 */
export const STATS_RECENT_DAYS = 30

type MutableDayStats = { -readonly [K in keyof DayStats]: number }

const statsRowSchema = z.object({
  read_huks: z.number(),
  reread_huks: z.number(),
  typed_huks: z.number(),
  first_read_ms: z.number(),
  reread_ms: z.number(),
  typing_ms: z.number(),
  revisits: z.number(),
  switches: z.number(),
})

const bucketRowSchema = statsRowSchema.extend({
  bucket_start_ms: z.number(),
})

const blockRowSchema = z.object({
  session_id: z.string(),
  message_key: z.string(),
  block_index: z.number().int(),
  huks: z.number(),
  min_top: z.number(),
  max_bottom: z.number(),
  last_at: z.number(),
})

const viewedRowSchema = z.object({
  session_id: z.string(),
  last_viewed_at: z.number(),
})

const dataVersionSchema = z.object({ data_version: z.number().int() })

type StatsRow = z.infer<typeof statsRowSchema>

interface RecentWindow {
  readonly day: string
  readonly timeZone: string
  readonly startDay: string
  readonly formatter: Intl.DateTimeFormat
  readonly days: Map<string, MutableDayStats>
  readonly slots: Map<number, MutableDayStats>
  readonly future: AppliedBucket[]
}

function statsFields(row: StatsRow): DayStats {
  return {
    readHuks: row.read_huks,
    rereadHuks: row.reread_huks,
    typedHuks: row.typed_huks,
    firstReadMs: row.first_read_ms,
    rereadMs: row.reread_ms,
    typingMs: row.typing_ms,
    revisits: row.revisits,
    switches: row.switches,
  }
}

function addStats(into: MutableDayStats, from: DayStats): void {
  into.readHuks += from.readHuks
  into.rereadHuks += from.rereadHuks
  into.typedHuks += from.typedHuks
  into.firstReadMs += from.firstReadMs
  into.rereadMs += from.rereadMs
  into.typingMs += from.typingMs
  into.revisits += from.revisits
  into.switches += from.switches
}

function subtractStats(into: MutableDayStats, from: DayStats): void {
  into.readHuks -= from.readHuks
  into.rereadHuks -= from.rereadHuks
  into.typedHuks -= from.typedHuks
  into.firstReadMs -= from.firstReadMs
  into.rereadMs -= from.rereadMs
  into.typingMs -= from.typingMs
  into.revisits -= from.revisits
  into.switches -= from.switches
}

function emptyMutable(): MutableDayStats {
  return { ...EMPTY_DAY }
}

function deltaStats(delta: AppliedBucket): DayStats {
  return {
    readHuks: delta.readHuks,
    rereadHuks: delta.rereadHuks,
    typedHuks: delta.typedHuks,
    firstReadMs: delta.firstReadMs,
    rereadMs: delta.rereadMs,
    typingMs: delta.typingMs,
    revisits: delta.revisits,
    switches: delta.switches,
  }
}

/**
 * 判断时区标识是否合法。
 * @param timeZone - IANA 时区名。
 * @returns 是否可被 Intl 接受。
 */
export function isValidTimeZone(timeZone: string): boolean {
  if (timeZone.length === 0) return false
  try {
    const formatter = new Intl.DateTimeFormat('en-US', { timeZone })
    return formatter.resolvedOptions().timeZone !== ''
  } catch {
    return false
  }
}

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
}

function localParts(
  formatter: Intl.DateTimeFormat,
  timeMs: number,
): { day: string; hour: number; minute: number } {
  const values = new Map<string, string>()
  for (const part of formatter.formatToParts(new Date(timeMs))) {
    if (part.type !== 'literal') values.set(part.type, part.value)
  }
  const day = `${values.get('year') ?? '0000'}-${values.get('month') ?? '01'}-${values.get('day') ?? '01'}`
  const hour = ((Number(values.get('hour') ?? '0') % 24) + 24) % 24
  const minute = Number(values.get('minute') ?? '0')
  return { day, hour, minute }
}

/**
 * 按指定时区取某时刻的日期键。
 * @param date - 时刻。
 * @param timeZone - IANA 时区名。
 * @returns YYYY-MM-DD。
 */
export function dayKeyInZone(date: Date, timeZone: string): string {
  return localParts(formatterFor(timeZone), date.getTime()).day
}

function utcDayMs(day: string): number {
  const [year, month, date] = day.split('-').map(Number)
  return Date.UTC(year ?? 0, (month ?? 1) - 1, date ?? 1)
}

function createWindow(day: string, timeZone: string, recentDays: number): RecentWindow {
  return {
    day,
    timeZone,
    startDay: shiftDayKey(day, -(recentDays - 1)),
    formatter: formatterFor(timeZone),
    days: new Map(),
    slots: new Map(),
    future: [],
  }
}

function addBucketToWindow(window: RecentWindow, bucketStartMs: number, stats: DayStats): void {
  const local = localParts(window.formatter, bucketStartMs)
  if (local.day < window.startDay || local.day > window.day) return
  const dayStats = window.days.get(local.day) ?? emptyMutable()
  addStats(dayStats, stats)
  window.days.set(local.day, dayStats)
  if (local.day !== window.day) return
  const slot = local.hour * 12 + Math.floor(local.minute / 5)
  const slotStats = window.slots.get(slot) ?? emptyMutable()
  addStats(slotStats, stats)
  window.slots.set(slot, slotStats)
}

function flushFuture(window: RecentWindow, now: number): void {
  if (window.future.length === 0) return
  const pending: AppliedBucket[] = []
  for (const delta of window.future) {
    if (delta.bucketStartMs > now) pending.push(delta)
    else addBucketToWindow(window, delta.bucketStartMs, delta)
  }
  window.future.length = 0
  window.future.push(...pending)
}

function loadWindow(
  db: DatabaseSync,
  day: string,
  timeZone: string,
  now: number,
  recentDays: number,
  includeFuture: boolean,
): RecentWindow {
  const window = createWindow(day, timeZone, recentDays)
  const cutoff = now - BUCKET_RETENTION_MS
  const lowerMs = utcDayMs(window.startDay) - 2 * DAY_MS
  const upperMs = utcDayMs(day) + 2 * DAY_MS
  const rows = db
    .prepare(
      'SELECT * FROM reading_metric_buckets WHERE bucket_start_ms >= ? AND bucket_start_ms <= ? ORDER BY bucket_start_ms',
    )
    .all(Math.max(cutoff, lowerMs), includeFuture ? upperMs : Math.min(now, upperMs))
  for (const raw of rows) {
    const record = bucketRowSchema.parse(raw)
    const stats = statsFields(record)
    if (record.bucket_start_ms > now) {
      window.future.push({ bucketStartMs: record.bucket_start_ms, ...stats })
      continue
    }
    addBucketToWindow(window, record.bucket_start_ms, stats)
  }
  return window
}

class MinHeap<T> {
  private readonly items: T[] = []

  constructor(private readonly compare: (a: T, b: T) => number) {}

  peek(): T | undefined {
    return this.items[0]
  }

  push(value: T): void {
    this.items.push(value)
    let index = this.items.length - 1
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2)
      const parentValue = this.items[parent]
      const valueAt = this.items[index]
      if (
        parentValue === undefined ||
        valueAt === undefined ||
        this.compare(parentValue, valueAt) <= 0
      )
        break
      this.items[parent] = valueAt
      this.items[index] = parentValue
      index = parent
    }
  }

  pop(): T | undefined {
    const first = this.items[0]
    const last = this.items.pop()
    if (first === undefined || last === undefined || this.items.length === 0) return first
    this.items[0] = last
    let index = 0
    for (;;) {
      const left = index * 2 + 1
      const right = left + 1
      let smallest = index
      const smallestValue = this.items[smallest]
      const leftValue = this.items[left]
      const rightValue = this.items[right]
      if (smallestValue === undefined) return first
      if (leftValue !== undefined && this.compare(leftValue, smallestValue) < 0) smallest = left
      const currentSmallest = this.items[smallest]
      if (
        rightValue !== undefined &&
        currentSmallest !== undefined &&
        this.compare(rightValue, currentSmallest) < 0
      )
        smallest = right
      if (smallest === index) break
      const a = this.items[index]
      const b = this.items[smallest]
      if (a === undefined || b === undefined) break
      this.items[index] = b
      this.items[smallest] = a
      index = smallest
    }
    return first
  }
}

interface BucketEntry {
  readonly stats: MutableDayStats
  active: boolean
}

class BucketWindow {
  private readonly entries = new Map<number, BucketEntry>()
  private readonly expiry = new MinHeap<number>((a, b) => a - b)
  private readonly future = new MinHeap<number>((a, b) => a - b)
  private readonly total: MutableDayStats = emptyMutable()

  load(db: DatabaseSync, now: number): void {
    const cutoff = now - BUCKET_RETENTION_MS
    const rows = db
      .prepare(
        'SELECT * FROM reading_metric_buckets WHERE bucket_start_ms >= ? ORDER BY bucket_start_ms',
      )
      .all(cutoff)
    for (const raw of rows) {
      const record = bucketRowSchema.parse(raw)
      const stats = { ...statsFields(record) }
      const entry: BucketEntry = { stats, active: record.bucket_start_ms <= now }
      this.entries.set(record.bucket_start_ms, entry)
      if (entry.active) {
        addStats(this.total, stats)
        this.expiry.push(record.bucket_start_ms)
      } else {
        this.future.push(record.bucket_start_ms)
      }
    }
  }

  advance(now: number): void {
    const cutoff = now - BUCKET_RETENTION_MS
    for (;;) {
      const start = this.expiry.peek()
      if (start === undefined || start >= cutoff) break
      this.expiry.pop()
      const entry = this.entries.get(start)
      if (entry === undefined || !entry.active) continue
      subtractStats(this.total, entry.stats)
      this.entries.delete(start)
    }
    for (;;) {
      const start = this.future.peek()
      if (start === undefined || start > now) break
      this.future.pop()
      const entry = this.entries.get(start)
      if (entry === undefined || entry.active) continue
      if (start < cutoff) {
        this.entries.delete(start)
        continue
      }
      entry.active = true
      addStats(this.total, entry.stats)
      this.expiry.push(start)
    }
  }

  apply(deltas: readonly AppliedBucket[], now: number): void {
    const cutoff = now - BUCKET_RETENTION_MS
    for (const delta of deltas) {
      if (delta.bucketStartMs < cutoff) continue
      const stats = deltaStats(delta)
      const existing = this.entries.get(delta.bucketStartMs)
      if (existing !== undefined) {
        addStats(existing.stats, stats)
        if (existing.active) addStats(this.total, stats)
        continue
      }
      const entry: BucketEntry = { stats: { ...stats }, active: delta.bucketStartMs <= now }
      this.entries.set(delta.bucketStartMs, entry)
      if (entry.active) {
        addStats(this.total, stats)
        this.expiry.push(delta.bucketStartMs)
      } else {
        this.future.push(delta.bucketStartMs)
      }
    }
  }

  snapshot(): DayStats {
    return { ...this.total }
  }
}

interface SessionEntry {
  readonly blocks: Map<string, { contribution: number; lastAt: number; version: number }>
  readHuks: number
  lastAt: number
}

interface BlockExpiry {
  readonly lastAt: number
  readonly sessionId: string
  readonly blockKey: string
  readonly version: number
}

function blockKeyOf(message: string, blockIndex: number): string {
  return `${message}\u0000${blockIndex}`
}

class SessionWindow {
  private readonly sessions = new Map<string, SessionEntry>()
  private readonly expiry = new MinHeap<BlockExpiry>(
    (a, b) => a.lastAt - b.lastAt || a.version - b.version,
  )
  private version = 0

  load(db: DatabaseSync, now: number): void {
    const rows = db
      .prepare(
        'SELECT session_id, message_key, block_index, huks, min_top, max_bottom, last_at FROM block_read_states WHERE last_at >= ?',
      )
      .all(now - BLOCK_RETENTION_MS)
    for (const raw of rows) {
      const row = blockRowSchema.parse(raw)
      const contribution = effectiveSpan(row.min_top, row.max_bottom) * row.huks
      let session = this.sessions.get(row.session_id)
      if (session === undefined) {
        session = { blocks: new Map(), readHuks: 0, lastAt: 0 }
        this.sessions.set(row.session_id, session)
      }
      const blockKey = blockKeyOf(row.message_key, row.block_index)
      this.version += 1
      session.blocks.set(blockKey, { contribution, lastAt: row.last_at, version: this.version })
      session.readHuks += contribution
      session.lastAt = Math.max(session.lastAt, row.last_at)
      this.expiry.push({
        lastAt: row.last_at,
        sessionId: row.session_id,
        blockKey,
        version: this.version,
      })
    }
  }

  advance(now: number): void {
    const cutoff = now - BLOCK_RETENTION_MS
    for (;;) {
      const item = this.expiry.peek()
      if (item === undefined || item.lastAt >= cutoff) break
      this.expiry.pop()
      const session = this.sessions.get(item.sessionId)
      const block = session?.blocks.get(item.blockKey)
      if (session === undefined || block === undefined || block.version !== item.version) continue
      session.readHuks -= block.contribution
      session.blocks.delete(item.blockKey)
      if (session.blocks.size === 0) {
        this.sessions.delete(item.sessionId)
      } else if (block.lastAt === session.lastAt) {
        session.lastAt = 0
        for (const remaining of session.blocks.values()) {
          session.lastAt = Math.max(session.lastAt, remaining.lastAt)
        }
      }
    }
  }

  apply(blocks: readonly AppliedBlock[], now: number): void {
    const cutoff = now - BLOCK_RETENTION_MS
    for (const block of blocks) {
      if (block.lastAt < cutoff) continue
      let session = this.sessions.get(block.sessionId)
      if (session === undefined) {
        session = { blocks: new Map(), readHuks: 0, lastAt: 0 }
        this.sessions.set(block.sessionId, session)
      }
      const blockKey = blockKeyOf(block.message, block.blockIndex)
      const previous = session.blocks.get(blockKey)
      if (previous !== undefined) session.readHuks -= previous.contribution
      const contribution = effectiveSpan(block.minTop, block.maxBottom) * block.huks
      this.version += 1
      session.blocks.set(blockKey, { contribution, lastAt: block.lastAt, version: this.version })
      session.readHuks += contribution
      session.lastAt = Math.max(session.lastAt, block.lastAt)
      this.expiry.push({
        lastAt: block.lastAt,
        sessionId: block.sessionId,
        blockKey,
        version: this.version,
      })
    }
  }

  snapshot(): ReadonlyMap<string, { readHuks: number; lastAt: number }> {
    const result = new Map<string, { readHuks: number; lastAt: number }>()
    for (const [sessionId, session] of this.sessions) {
      result.set(sessionId, { readHuks: session.readHuks, lastAt: session.lastAt })
    }
    return result
  }
}

function readDataVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA data_version').get()
  if (row === undefined) throw new Error('human-tokens: 无法读取 data_version')
  return dataVersionSchema.parse(row).data_version
}

function buildResponse(
  db: DatabaseSync,
  day: string,
  timeZone: string,
  produced: ProducedSummary,
  total: DayStats,
  window: RecentWindow,
  readBySession: ReadonlyMap<string, { readHuks: number; lastAt: number }>,
  now: number,
): StatsResponse {
  const today = window.days.get(day)
  const days: DatedStats[] = [...window.days.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([dateKey, stats]) => ({ day: dateKey, ...stats }))
  const slots: SlotStats[] = [...window.slots.entries()]
    .toSorted(([a], [b]) => a - b)
    .map(([slot, stats]) => ({ slot, ...stats }))
  const viewedAt = new Map<string, number>()
  const readSessionIds = [...readBySession.keys()]
  if (readSessionIds.length > 0) {
    const placeholders = readSessionIds.map(() => '?').join(', ')
    const viewedRows = db
      .prepare(
        `SELECT session_id, last_viewed_at FROM viewed_sessions
         WHERE session_id IN (${placeholders}) AND last_viewed_at >= ?`,
      )
      .all(...readSessionIds, now - VIEWED_SESSION_RETENTION_MS)
    for (const raw of viewedRows) {
      const record = viewedRowSchema.parse(raw)
      viewedAt.set(record.session_id, record.last_viewed_at)
    }
  }
  const sessions: SessionStats[] = readSessionIds
    .map((sessionId) => {
      const read = readBySession.get(sessionId)
      const product = produced.bySession.get(sessionId)
      return {
        sessionId,
        title: produced.titles.get(sessionId) ?? null,
        readHuks: read?.readHuks ?? 0,
        lastAt: Math.max(read?.lastAt ?? 0, viewedAt.get(sessionId) ?? 0),
        producedHuks: product?.huks ?? 0,
        producedMessages: product?.messages ?? 0,
      }
    })
    .toSorted((a, b) => b.readHuks - a.readHuks || b.lastAt - a.lastAt)
    .slice(0, 20)
  const producedTotal = produced.total
  return {
    day,
    timeZone,
    today: today === undefined ? { ...EMPTY_DAY } : { ...today },
    total,
    producedHuks: producedTotal.huks,
    producedMessages: producedTotal.messages,
    producedComplete: produced.failedSessionIds.length === 0,
    days,
    slots,
    sessions,
  }
}

interface ReadyStatsCache {
  readonly status: 'ready'
  readonly dataVersion: number
  lastNow: number
  readonly buckets: BucketWindow
  readonly sessions: SessionWindow
  recent: RecentWindow | null
}

type StatsCacheState = { readonly status: 'cold' } | ReadyStatsCache

/**
 * 统计的内存滑动窗口缓存。SQLite 是唯一事实来源；冷启动或其他连接提交时重建，
 * 本连接的成功 merge 通过同一份增量同时更新总量、会话排行和最近窗口。
 */
export class StatsCache {
  private state: StatsCacheState = { status: 'cold' }

  /**
   * @param db - 数据库连接。
   * @param recentDays - 最近返回多少天，默认 30。
   */
  constructor(
    private readonly db: DatabaseSync,
    private readonly recentDays = STATS_RECENT_DAYS,
  ) {}

  private rebuild(now: number, dataVersion: number): ReadyStatsCache {
    const buckets = new BucketWindow()
    buckets.load(this.db, now)
    const sessions = new SessionWindow()
    sessions.load(this.db, now)
    return {
      status: 'ready',
      dataVersion,
      lastNow: now,
      buckets,
      sessions,
      recent: null,
    }
  }

  /**
   * 读一次统计汇总，复用联合滑动窗口缓存。
   * @param day - 请求的本地日期键。
   * @param timeZone - 浏览器 IANA 时区。
   * @param produced - 已统计的产出量。
   * @param now - 当前时刻，Unix 毫秒。
   * @returns 汇总。
   */
  read(day: string, timeZone: string, produced: ProducedSummary, now: number): StatsResponse {
    const dataVersion = readDataVersion(this.db)
    const current = this.state
    const state: ReadyStatsCache =
      current.status === 'ready' && current.dataVersion === dataVersion && now >= current.lastNow
        ? { ...current, lastNow: now }
        : this.rebuild(now, dataVersion)
    this.state = state
    state.buckets.advance(now)
    state.sessions.advance(now)
    let window: RecentWindow
    if (day === dayKeyInZone(new Date(now), timeZone)) {
      let recent = state.recent
      if (recent === null || recent.day !== day || recent.timeZone !== timeZone) {
        recent = loadWindow(this.db, day, timeZone, now, this.recentDays, true)
        state.recent = recent
      } else {
        flushFuture(recent, now)
      }
      window = recent
    } else {
      // 历史日期只加载当天的天/槽窗口，总量和会话排行仍复用已维护的窗口。
      window = loadWindow(this.db, day, timeZone, now, this.recentDays, false)
    }
    return buildResponse(
      this.db,
      day,
      timeZone,
      produced,
      state.buckets.snapshot(),
      window,
      state.sessions.snapshot(),
      now,
    )
  }

  /**
   * 把一次成功合并产生的桶和段落结果同时应用到联合缓存的各个窗口。
   * @param buckets - 实际写入的桶增量。
   * @param blocks - 实际写入的段落最终状态。
   * @param now - 处理时刻，Unix 毫秒。
   */
  apply(buckets: readonly AppliedBucket[], blocks: readonly AppliedBlock[], now: number): void {
    const state = this.state
    if (state.status === 'cold') return
    // 记录已合并到缓存的事件时钟，较晚才到达的旧请求会按 now < lastNow 重建，避免把未来桶计入总量。
    state.lastNow = Math.max(state.lastNow, now)
    state.buckets.advance(now)
    state.buckets.apply(buckets, now)
    state.sessions.advance(now)
    state.sessions.apply(blocks, now)
    const window = state.recent
    if (window !== null) {
      for (const delta of buckets) {
        if (delta.bucketStartMs > now) window.future.push(delta)
        else addBucketToWindow(window, delta.bucketStartMs, delta)
      }
    }
  }
}

/**
 * 直接读取一次统计汇总，不复用长期缓存；内部通过一次性的 StatsCache 完成，
 * 供历史日期或独立调用方使用。
 * @param db - 数据库连接。
 * @param day - 请求的本地日期键。
 * @param timeZone - 浏览器 IANA 时区。
 * @param produced - 已统计的产出量。
 * @param now - 当前时刻，Unix 毫秒。
 * @param recentDays - 最近返回多少天。
 * @returns 汇总。
 */
export function readStats(
  db: DatabaseSync,
  day: string,
  timeZone: string,
  produced: ProducedSummary,
  now: number,
  recentDays = STATS_RECENT_DAYS,
): StatsResponse {
  return new StatsCache(db, recentDays).read(day, timeZone, produced, now)
}
