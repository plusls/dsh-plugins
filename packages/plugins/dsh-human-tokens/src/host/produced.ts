/**
 * AI 产出量的 Host 侧统计：从公开的 sessionQuery 读取 session log，按 assistant/message
 * 事件时间统计正文 huk，结果按 UTC 天写入插件 SQLite 的派生缓存。session log 仍然是唯一数据源。
 *
 * @module host/produced
 */

import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionTitleSnapshot } from '@deepseek-ai/dsh-session-title'
import type { SubagentDescriptorData } from '@deepseek-ai/dsh-subagent'
import { countHuks } from '../huks.ts'
import { utcDayStartOf, VIEWED_SESSION_RETENTION_MS } from './retention.ts'

/** 产出缓存需要读取 session log 和判断日志版本的能力。 */
export interface ProducedSessionSource {
  readEvents: (sessionId: SessionId) => Promise<readonly SessionEvent[]>
  /** 读取会话日志当前的不透明 revision；会话没有持久化记录时返回 undefined。 */
  statRevision: (sessionId: SessionId) => Promise<string | undefined>
  /** 判断会话当前是否仍在 Host 进程内运行。 */
  isLive: (sessionId: SessionId) => boolean
}

/** 一个会话的产出统计。 */
export interface ProducedCounts {
  readonly huks: number
  readonly messages: number
}

/** 一组会话的产出统计；failedSessionIds 表示读日志失败、当前缺分母的会话。 */
export interface ProducedSummary {
  readonly total: ProducedCounts
  readonly bySession: ReadonlyMap<string, ProducedCounts>
  readonly titles: ReadonlyMap<string, string>
  readonly failedSessionIds: readonly string[]
}

/** 空统计。 */
export const EMPTY_PRODUCED_SUMMARY: ProducedSummary = {
  total: { huks: 0, messages: 0 },
  bySession: new Map(),
  titles: new Map(),
  failedSessionIds: [],
}

/** 读日志失败后多久再重试，避免每个上报周期都重复读取同一个坏会话。 */
export const PRODUCED_FAILURE_RETRY_MS = 60_000

interface CacheEntry {
  /** 已处理事件的最大 seq；null 表示还没有处理过事件。 */
  lastSeq: number | null
  /** 按 UTC 天聚合的产出；key 是当天 UTC 零点。 */
  readonly days: Map<number, { huks: number; messages: number }>
  /** 当前保留窗口内的累计产出，与 days 同步维护。 */
  readonly totals: { huks: number; messages: number }
  /** 日志里最新的会话标题。 */
  title: SessionTitleSnapshot['title'] | undefined
}

interface SessionState {
  entry: CacheEntry | null
  loading: Promise<void> | null
  pending: SessionEvent[]
  failedUntil: number
  lastUsedAt: number
  /** 数据库里是否存在与当前 entry 对应的 manifest。 */
  manifestValid: boolean
  /** 当前 entry 对应的 session log revision；无法判断或加载失败时为 undefined。 */
  revision: string | undefined
}

const manifestRowSchema = z.object({
  revision: z.string(),
  title: z.string().nullable(),
})

const dayRowSchema = z.object({
  day_start_ms: z.number().int(),
  huks: z.number().int(),
  messages: z.number().int(),
})

function isTableDelimiter(line: string): boolean {
  if (!line.includes('|')) return false
  const cells = line.trim().split('|')
  if (cells[0]?.trim() === '') cells.shift()
  if (cells.at(-1)?.trim() === '') cells.pop()
  if (cells.length === 0) return false
  return cells.every((cell) => /^\s*:?-+:?\s*$/.test(cell))
}

function removeMarkdownTables(text: string): string {
  const lines = text.split('\n')
  const kept: string[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index] ?? ''
    const next = lines[index + 1] ?? ''
    if (line.includes('|') && isTableDelimiter(next)) {
      index += 2
      while (index < lines.length) {
        const row = lines[index] ?? ''
        if (!row.includes('|') || row.trim() === '') break
        index += 1
      }
      continue
    }
    kept.push(line)
    index += 1
  }
  return kept.join('\n')
}

function countProseHuks(prose: string): number {
  const withoutTables = removeMarkdownTables(prose)
  const inlineCode: string[] = []
  // 行内代码里的尖括号、星号不是 HTML 或强调标记，先摘出来单独计字。
  const masked = withoutTables.replace(/`([^`\n]*)`/g, (_match, code: string) => {
    inlineCode.push(code)
    return ' '
  })
  let visible = masked
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\$\$[\s\S]*?\$\$/g, ' ')
    .replace(/\\\[[\s\S]*?\\\]/g, ' ')
    .replace(/\\\([\s\S]*?\\\)/g, ' ')
    .replace(/\$[^$\n]+\$/g, ' ')
    .replace(/<https?:\/\/[^>]+>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
  let total = countHuks(visible)
  for (const code of inlineCode) total += countHuks(code)
  return total
}

/**
 * 把一段 Markdown 正文按浏览器相同的可见规则粗略转换成 huk。
 * 代码块和行内代码保留原始正文；表格、公式、图片、链接地址和 HTML 标签不计。
 * @param text - Markdown 文本。
 * @returns huk 数。
 */
export function countMarkdownHuks(text: string): number {
  const prose: string[] = []
  let total = 0
  let fence: string | null = null
  for (const line of text.split('\n')) {
    const trimmed = line.trimStart()
    if (fence === null) {
      if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
        if (prose.length > 0) {
          total += countProseHuks(prose.join('\n'))
          prose.length = 0
        }
        fence = trimmed.slice(0, 3)
        continue
      }
      prose.push(line)
      continue
    }
    if (trimmed.startsWith(fence) && trimmed.slice(fence.length).trim() === '') {
      fence = null
      continue
    }
    total += countHuks(line)
  }
  if (prose.length > 0) total += countProseHuks(prose.join('\n'))
  return total
}

/**
 * 从一个 assistant/message 事件里提取正文产出 huk。
 * @param event - session log 事件。
 * @returns huk 数，非 assistant/message 或没有正文时返回 0。
 */
export function producedEventHuks(event: SessionEvent): number {
  if (event.type !== 'assistant/message') return 0
  let total = 0
  for (const block of event.data.message.content) {
    if (block.type === 'text') total += countMarkdownHuks(block.text)
  }
  return total
}

function applyEvent(entry: CacheEntry, event: SessionEvent): boolean {
  if (entry.lastSeq !== null && event.seq <= entry.lastSeq) return false
  entry.lastSeq = entry.lastSeq === null ? event.seq : Math.max(entry.lastSeq, event.seq)
  if (event.type === 'session/title') {
    if (entry.title === event.data.title) return false
    entry.title = event.data.title
    return true
  }
  if (event.type === 'subagent/descriptor') {
    const label = descriptorLabelOf(event.data)
    if (entry.title === undefined && label !== undefined) {
      entry.title = label
      return true
    }
    return false
  }
  const huks = producedEventHuks(event)
  if (huks <= 0) return false
  const dayStartMs = utcDayStartOf(event.time)
  const current = entry.days.get(dayStartMs) ?? { huks: 0, messages: 0 }
  current.huks += huks
  current.messages += 1
  entry.days.set(dayStartMs, current)
  entry.totals.huks += huks
  entry.totals.messages += 1
  return true
}

function descriptorLabelOf(data: SubagentDescriptorData): string | undefined {
  return 'label' in data && typeof data.label === 'string' && data.label.length > 0
    ? data.label
    : undefined
}

function pruneEntry(entry: CacheEntry, cutoffMs: number): void {
  // 产出按 UTC 天缓存，窗口起点对齐到 UTC 天，与按 5 分钟桶统计的读入量窗口最多相差不到一天。
  const cutoffDay = utcDayStartOf(cutoffMs)
  for (const [dayStartMs, counts] of entry.days) {
    if (dayStartMs >= cutoffDay) continue
    entry.days.delete(dayStartMs)
    entry.totals.huks -= counts.huks
    entry.totals.messages -= counts.messages
  }
}

/**
 * 会话产出的内存与 SQLite 派生缓存。内存里保存按 UTC 天的明细和窗口累计量；
 * SQLite 里的 cache_output_manifest 标记缓存对应哪份 session log，cache_output_huk_days 存按天数据。
 */
export class ProducedCache {
  private readonly sessions = new Map<string, SessionState>()

  /**
   * @param db - 插件统计数据库连接。
   * @param source - 公开的 session log 读取与 sessionPersistence 元数据能力。
   * @param now - 当前时刻，用于失败重试窗口。
   */
  constructor(
    private readonly db: DatabaseSync,
    private readonly source: ProducedSessionSource,
    private readonly now: () => number,
  ) {}

  private clearManifest(sessionId: string, state: SessionState): void {
    this.db.prepare('DELETE FROM cache_output_manifest WHERE session_id = ?').run(sessionId)
    state.manifestValid = false
  }

  private invalidateManifest(sessionId: string, state: SessionState): void {
    if (!state.manifestValid) return
    this.clearManifest(sessionId, state)
  }

  private readCache(sessionId: string, revision: string, cutoffMs: number): CacheEntry | undefined {
    const rawManifest = this.db
      .prepare('SELECT revision, title FROM cache_output_manifest WHERE session_id = ?')
      .get(sessionId)
    if (rawManifest === undefined) return undefined
    const manifest = manifestRowSchema.parse(rawManifest)
    if (manifest.revision !== revision) return undefined
    const rows = this.db
      .prepare(
        'SELECT day_start_ms, huks, messages FROM cache_output_huk_days WHERE session_id = ? AND day_start_ms >= ?',
      )
      .all(sessionId, utcDayStartOf(cutoffMs))
    const entry: CacheEntry = {
      lastSeq: null,
      days: new Map(),
      totals: { huks: 0, messages: 0 },
      title: manifest.title ?? undefined,
    }
    for (const raw of rows) {
      const row = dayRowSchema.parse(raw)
      entry.days.set(row.day_start_ms, { huks: row.huks, messages: row.messages })
      entry.totals.huks += row.huks
      entry.totals.messages += row.messages
    }
    return entry
  }

  private writeCache(
    sessionId: string,
    revision: string,
    entry: CacheEntry,
    cutoffMs: number,
  ): void {
    const cutoffDay = utcDayStartOf(cutoffMs)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          `INSERT INTO cache_output_manifest (session_id, revision, title) VALUES (?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET revision = excluded.revision, title = excluded.title`,
        )
        .run(sessionId, revision, entry.title ?? null)
      this.db.prepare('DELETE FROM cache_output_huk_days WHERE session_id = ?').run(sessionId)
      const insertDay = this.db.prepare(
        'INSERT INTO cache_output_huk_days (session_id, day_start_ms, huks, messages) VALUES (?, ?, ?, ?)',
      )
      for (const [dayStartMs, counts] of entry.days) {
        if (dayStartMs < cutoffDay) continue
        insertDay.run(sessionId, dayStartMs, counts.huks, counts.messages)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        /* 没有活动事务可回滚 */
      }
      throw error
    }
  }

  private async populate(sessionId: string, state: SessionState, cutoffMs: number): Promise<void> {
    const id = SessionId(sessionId)
    state.revision = undefined
    let revision: string | undefined
    if (!this.source.isLive(id)) {
      try {
        revision = await this.source.statRevision(id)
      } catch (error) {
        console.error(`human-tokens: 读取会话 ${sessionId} 的日志版本失败，改为完整读取`, error)
      }
      if (revision !== undefined) {
        const cached = this.readCache(sessionId, revision, cutoffMs)
        if (cached !== undefined) {
          const hadPending = state.pending.length > 0
          for (const event of state.pending) applyEvent(cached, event)
          state.pending = []
          state.entry = cached
          state.manifestValid = true
          state.revision = revision
          state.failedUntil = 0
          if (hadPending) this.invalidateManifest(sessionId, state)
          return
        }
      }
    }
    this.clearManifest(sessionId, state)
    const events = await this.source.readEvents(id)
    const entry: CacheEntry = {
      lastSeq: null,
      days: new Map(),
      totals: { huks: 0, messages: 0 },
      title: undefined,
    }
    for (const event of events) applyEvent(entry, event)
    const hadPending = state.pending.length > 0
    for (const event of state.pending) applyEvent(entry, event)
    state.pending = []
    state.entry = entry
    state.revision = revision
    state.failedUntil = 0
    if (revision !== undefined && !hadPending) {
      try {
        this.writeCache(sessionId, revision, entry, cutoffMs)
        state.manifestValid = true
      } catch (error) {
        console.error(`human-tokens: 写入会话 ${sessionId} 的产出缓存失败`, error)
      }
    }
  }

  private async load(sessionId: string, cutoffMs: number): Promise<CacheEntry | undefined> {
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) existing.lastUsedAt = this.now()
    if (existing?.entry !== null && existing?.entry !== undefined) return existing.entry
    if (existing?.loading !== null && existing?.loading !== undefined) {
      await existing.loading
      return existing.entry ?? undefined
    }
    if (existing !== undefined && this.now() < existing.failedUntil) return undefined
    const state: SessionState = existing ?? {
      entry: null,
      loading: null,
      pending: [],
      failedUntil: 0,
      lastUsedAt: this.now(),
      manifestValid: false,
      revision: undefined,
    }
    this.sessions.set(sessionId, state)
    state.loading = this.populate(sessionId, state, cutoffMs)
      .catch((error: unknown) => {
        console.error(`human-tokens: 读取会话 ${sessionId} 的产出失败`, error)
        state.pending = []
        state.failedUntil = this.now() + PRODUCED_FAILURE_RETRY_MS
      })
      .finally(() => {
        state.loading = null
      })
    await state.loading
    return state.entry ?? undefined
  }

  /**
   * 接收实时 session/event；加载中的会话先缓存事件，完成后按 seq 合并。
   * 已落盘的 manifest 会被删除，让下次冷启动重新读取完整日志。
   * @param sessionId - 会话标识。
   * @param event - 会话事件。
   */
  observe(sessionId: string, event: SessionEvent): void {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return
    if (state.entry === null) {
      if (state.loading !== null) state.pending.push(event)
      return
    }
    if (!applyEvent(state.entry, event)) return
    try {
      this.invalidateManifest(sessionId, state)
    } catch (error) {
      console.error(`human-tokens: 失效会话 ${sessionId} 的产出缓存失败`, error)
    }
  }

  /**
   * 清理长期未被查看的会话缓存。
   * @param now - 当前时刻，Unix 毫秒。
   * @param removedSessionIds - 已确认从 DSH 删除的会话标识；提供时同时清掉这些会话的内存条目。
   * @param listedRevisions - 每小时从 sessionPersistence.list() 拿到的会话 revision；非 live 会话
   * 的 revision 变化时驱逐内存条目，下次查询会重新校验并读取日志。
   */
  prune(
    now: number,
    removedSessionIds?: ReadonlySet<string>,
    listedRevisions?: ReadonlyMap<string, string>,
  ): void {
    for (const [sessionId, state] of this.sessions) {
      if (state.loading !== null) continue
      const listedRevision = listedRevisions?.get(sessionId)
      const revisionChanged =
        listedRevision !== undefined &&
        state.revision !== undefined &&
        listedRevision !== state.revision &&
        !this.source.isLive(SessionId(sessionId))
      if (
        now - state.lastUsedAt > VIEWED_SESSION_RETENTION_MS ||
        (removedSessionIds !== undefined && removedSessionIds.has(sessionId)) ||
        revisionChanged
      ) {
        this.sessions.delete(sessionId)
      }
    }
  }

  /**
   * 汇总若干会话在时间窗口内的产出。内存已有条目直接返回累计值，否则读取缓存或完整读取日志。
   * @param sessionIds - 需要统计的会话标识列表。
   * @param cutoffMs - 时间窗口起点，Unix 毫秒。
   * @returns 总产出、按会话产出与读取失败的会话。
   */
  async summary(sessionIds: readonly string[], cutoffMs: number): Promise<ProducedSummary> {
    const bySession = new Map<string, ProducedCounts>()
    const titles = new Map<string, string>()
    const failedSessionIds: string[] = []
    let totalHuks = 0
    let totalMessages = 0
    for (const sessionId of new Set(sessionIds)) {
      const entry = await this.load(sessionId, cutoffMs)
      if (entry === undefined) {
        failedSessionIds.push(sessionId)
        continue
      }
      pruneEntry(entry, cutoffMs)
      const counts = { huks: entry.totals.huks, messages: entry.totals.messages }
      bySession.set(sessionId, counts)
      if (entry.title !== undefined) titles.set(sessionId, entry.title)
      totalHuks += counts.huks
      totalMessages += counts.messages
    }
    return {
      total: { huks: totalHuks, messages: totalMessages },
      bySession,
      titles,
      failedSessionIds,
    }
  }
}
