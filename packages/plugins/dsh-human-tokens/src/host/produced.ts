/**
 * AI 产出量的 Host 侧统计：从公开的 sessionQuery 读取 session log，按 assistant/message
 * 事件时间统计正文 huk。缓存只存在内存中，session log 仍然是唯一数据源。
 *
 * @module host/produced
 */

import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionTitleSnapshot } from '@deepseek-ai/dsh-session-title'
import type { SubagentDescriptorData } from '@deepseek-ai/dsh-subagent'
import { bucketStartOf } from '../buckets.ts'
import { countHuks } from '../huks.ts'
import { VIEWED_SESSION_RETENTION_MS } from './retention.ts'

/** sessionQuery 只需要提供读取单个会话事件的能力。 */
export interface ProducedSessionSource {
  readEvents: (sessionId: SessionId) => Promise<readonly SessionEvent[]>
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
  /** 按 UTC 5 分钟桶聚合的产出；key 是 bucketStartMs。 */
  readonly buckets: Map<number, { huks: number; messages: number }>
  /** 日志里最新的会话标题。 */
  title: SessionTitleSnapshot['title'] | undefined
}

interface SessionState {
  entry: CacheEntry | null
  loading: Promise<void> | null
  pending: SessionEvent[]
  failedUntil: number
  lastUsedAt: number
}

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

function applyEvent(entry: CacheEntry, event: SessionEvent): void {
  if (entry.lastSeq !== null && event.seq <= entry.lastSeq) return
  entry.lastSeq = entry.lastSeq === null ? event.seq : Math.max(entry.lastSeq, event.seq)
  if (event.type === 'session/title') {
    entry.title = event.data.title
    return
  }
  if (event.type === 'subagent/descriptor') {
    const label = descriptorLabelOf(event.data)
    if (entry.title === undefined && label !== undefined) entry.title = label
    return
  }
  const huks = producedEventHuks(event)
  if (huks <= 0) return
  const bucketStartMs = bucketStartOf(event.time)
  const current = entry.buckets.get(bucketStartMs) ?? { huks: 0, messages: 0 }
  entry.buckets.set(bucketStartMs, { huks: current.huks + huks, messages: current.messages + 1 })
}

function descriptorLabelOf(data: SubagentDescriptorData): string | undefined {
  return 'label' in data && typeof data.label === 'string' && data.label.length > 0
    ? data.label
    : undefined
}

/**
 * 内存中的会话产出缓存。
 */
export class ProducedCache {
  private readonly sessions = new Map<string, SessionState>()

  /**
   * @param source - 公开 sessionQuery 的读日志能力。
   * @param now - 当前时刻，用于失败重试窗口。
   */
  constructor(
    private readonly source: ProducedSessionSource,
    private readonly now: () => number,
  ) {}

  private async load(sessionId: string): Promise<CacheEntry | undefined> {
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
    }
    this.sessions.set(sessionId, state)
    state.loading = this.source
      .readEvents(SessionId(sessionId))
      .then(
        (events) => {
          const entry: CacheEntry = { lastSeq: null, buckets: new Map(), title: undefined }
          for (const event of events) applyEvent(entry, event)
          for (const event of state.pending) applyEvent(entry, event)
          state.pending = []
          state.entry = entry
          state.failedUntil = 0
        },
        (error: unknown) => {
          console.error(`human-tokens: 读取会话 ${sessionId} 的产出失败`, error)
          state.pending = []
          state.failedUntil = this.now() + PRODUCED_FAILURE_RETRY_MS
        },
      )
      .finally(() => {
        state.loading = null
      })
    await state.loading
    return state.entry ?? undefined
  }

  /**
   * 接收实时 session/event；加载中的会话先缓存事件，完成后按 seq 合并。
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
    applyEvent(state.entry, event)
  }

  /**
   * 清理长期未被查看的会话缓存。
   * @param now - 当前时刻，Unix 毫秒。
   */
  prune(now: number): void {
    for (const [sessionId, state] of this.sessions) {
      if (state.loading === null && now - state.lastUsedAt > VIEWED_SESSION_RETENTION_MS) {
        this.sessions.delete(sessionId)
      }
    }
  }

  /**
   * 汇总若干会话在时间窗口内的产出。加载过的会话按缓存计算，未加载的会话共享一次日志读取。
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
      const entry = await this.load(sessionId)
      if (entry === undefined) {
        failedSessionIds.push(sessionId)
        continue
      }
      let huks = 0
      let messages = 0
      for (const [bucketStartMs, counts] of entry.buckets) {
        if (bucketStartMs < cutoffMs) {
          entry.buckets.delete(bucketStartMs)
          continue
        }
        huks += counts.huks
        messages += counts.messages
      }
      bySession.set(sessionId, { huks, messages })
      if (entry.title !== undefined) titles.set(sessionId, entry.title)
      totalHuks += huks
      totalMessages += messages
    }
    return {
      total: { huks: totalHuks, messages: totalMessages },
      bySession,
      titles,
      failedSessionIds,
    }
  }
}
