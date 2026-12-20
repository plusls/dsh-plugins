/**
 * 汇总查询：界面要的今日、累计、最近若干天与当天的 5 分钟桶。
 *
 * @module host/stats
 */

import type { DatabaseSync } from 'node:sqlite'
import { RANKING_DAYS, shiftDayKey } from './records.ts'

/** 一天或累计的读数。 */
export interface DayStats {
  readonly readChars: number
  readonly completedChars: number
  readonly rereadChars: number
  readonly typedChars: number
  readonly activeReadMs: number
  readonly activeRereadMs: number
  readonly activeTypingMs: number
  readonly messages: number
  readonly revisits: number
  readonly switches: number
}

/** 一个 5 分钟桶。 */
export interface SlotStats {
  readonly slot: number
  readonly readChars: number
  readonly rereadChars: number
  readonly typedChars: number
  readonly activeReadMs: number
  readonly activeRereadMs: number
  readonly activeTypingMs: number
  readonly switches: number
}

/** 一天的读数与日期键。 */
export interface DatedStats extends DayStats {
  readonly day: string
}

/** 一个会话的累计读数。 */
export interface SessionStats {
  readonly sessionId: string
  readonly project: string
  readonly readChars: number
  readonly completedChars: number
  readonly messages: number
  readonly lastAt: number
}

/** 一个项目的累计读数。 */
export interface ProjectStats {
  readonly project: string
  readonly readChars: number
  readonly messages: number
  readonly sessions: number
  readonly lastAt: number
}

/** 界面的全部数据。day 是这次查询归属的日期，由调用方决定，图表的今日标签以它为准。 */
export interface StatsResponse {
  /** 本次查询归属的日期键。 */
  readonly day: string
  readonly today: DayStats
  readonly total: DayStats
  /** 插件见过的已完成 AI 回复的字符总数，用于算已读比例。 */
  readonly producedChars: number
  readonly days: readonly DatedStats[]
  readonly slots: readonly SlotStats[]
  readonly sessions: readonly SessionStats[]
  readonly projects: readonly ProjectStats[]
}

/** 空的一天。 */
export const EMPTY_DAY: DayStats = {
  readChars: 0,
  completedChars: 0,
  rereadChars: 0,
  typedChars: 0,
  activeReadMs: 0,
  activeRereadMs: 0,
  activeTypingMs: 0,
  messages: 0,
  revisits: 0,
  switches: 0,
}

function numberField(row: Record<string, unknown>, key: string): number {
  const value = row[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function toRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? { ...value } : undefined
}

/**
 * 把一行查询结果转成一天的读数。SQL 列名是下划线风格，这里统一成驼峰。
 * @param value - 查询返回的行。
 * @returns 读数；行不存在时为空的一天。
 */
export function dayStatsOf(value: unknown): DayStats {
  const row = toRecord(value)
  if (row === undefined) return EMPTY_DAY
  return {
    readChars: numberField(row, 'read_chars'),
    completedChars: numberField(row, 'completed_chars'),
    rereadChars: numberField(row, 'reread_chars'),
    typedChars: numberField(row, 'typed_chars'),
    activeReadMs: numberField(row, 'active_read_ms'),
    activeRereadMs: numberField(row, 'active_reread_ms'),
    activeTypingMs: numberField(row, 'active_typing_ms'),
    messages: numberField(row, 'messages'),
    revisits: numberField(row, 'revisits'),
    switches: numberField(row, 'switches'),
  }
}

function dayOf(value: unknown): string {
  const day = toRecord(value)?.['day']
  return typeof day === 'string' ? day : ''
}

function textOf(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  return typeof value === 'string' ? value : ''
}

const SESSION_SQL = [
  'SELECT s.session_id, s.project,',
  '  SUM(d.read_chars) AS read_chars, SUM(d.completed_chars) AS completed_chars,',
  '  SUM(d.messages) AS messages, MAX(d.last_at) AS last_at',
  'FROM sessions s JOIN session_days d ON d.session_id = s.session_id',
  'WHERE d.day >= ? GROUP BY s.session_id ORDER BY last_at DESC LIMIT ?',
].join(' ')

const PROJECT_SQL = [
  'SELECT s.project, SUM(d.read_chars) AS read_chars, SUM(d.messages) AS messages,',
  '  COUNT(DISTINCT s.session_id) AS sessions, MAX(d.last_at) AS last_at',
  "FROM sessions s JOIN session_days d ON d.session_id = s.session_id WHERE s.project != '' AND d.day >= ?",
  'GROUP BY s.project ORDER BY last_at DESC LIMIT ?',
].join(' ')

const TOTAL_SQL = [
  'SELECT',
  '  COALESCE(SUM(read_chars), 0) AS read_chars,',
  '  COALESCE(SUM(completed_chars), 0) AS completed_chars,',
  '  COALESCE(SUM(reread_chars), 0) AS reread_chars,',
  '  COALESCE(SUM(typed_chars), 0) AS typed_chars,',
  '  COALESCE(SUM(active_read_ms), 0) AS active_read_ms,',
  '  COALESCE(SUM(active_reread_ms), 0) AS active_reread_ms,',
  '  COALESCE(SUM(active_typing_ms), 0) AS active_typing_ms,',
  '  COALESCE(SUM(messages), 0) AS messages,',
  '  COALESCE(SUM(revisits), 0) AS revisits,',
  '  COALESCE(SUM(switches), 0) AS switches',
  'FROM days',
].join(' ')

/**
 * 读一次统计汇总。
 * @param db - 数据库连接。
 * @param day - 今天的日期键。
 * @param recentDays - 最近返回多少天的日汇总。
 * @returns 今日、累计、最近若干天与当天的桶。
 */
export function readStats(db: DatabaseSync, day: string, recentDays = 30): StatsResponse {
  const todayRow = db.prepare('SELECT * FROM days WHERE day = ?').get(day)
  const totalRow = db.prepare(TOTAL_SQL).get()
  const dayRows = db
    .prepare('SELECT * FROM days WHERE day <= ? ORDER BY day DESC LIMIT ?')
    .all(day, recentDays)
  const slotRows = db
    .prepare(
      'SELECT slot, read_chars, reread_chars, typed_chars, active_read_ms, active_reread_ms, active_typing_ms, switches FROM slots WHERE day = ? ORDER BY slot',
    )
    .all(day)
  const cutoff = shiftDayKey(day, -(RANKING_DAYS - 1))
  const sessionRows = db.prepare(SESSION_SQL).all(cutoff, recentDays * 4)
  const projectRows = db.prepare(PROJECT_SQL).all(cutoff, recentDays * 4)
  const producedRow = db.prepare('SELECT COALESCE(SUM(chars), 0) AS n FROM produced_messages').get()
  return {
    day,
    today: dayStatsOf(todayRow),
    total: dayStatsOf(totalRow),
    producedChars: numberField(toRecord(producedRow) ?? {}, 'n'),
    days: dayRows.map((row) => ({ day: dayOf(row), ...dayStatsOf(row) })),
    slots: slotRows.map((row) => {
      const record = toRecord(row) ?? {}
      return {
        slot: numberField(record, 'slot'),
        readChars: numberField(record, 'read_chars'),
        rereadChars: numberField(record, 'reread_chars'),
        typedChars: numberField(record, 'typed_chars'),
        activeReadMs: numberField(record, 'active_read_ms'),
        activeRereadMs: numberField(record, 'active_reread_ms'),
        activeTypingMs: numberField(record, 'active_typing_ms'),
        switches: numberField(record, 'switches'),
      }
    }),
    sessions: sessionRows.map((row) => {
      const record = toRecord(row) ?? {}
      return {
        sessionId: textOf(record, 'session_id'),
        project: textOf(record, 'project'),
        readChars: numberField(record, 'read_chars'),
        completedChars: numberField(record, 'completed_chars'),
        messages: numberField(record, 'messages'),
        lastAt: numberField(record, 'last_at'),
      }
    }),
    projects: projectRows.map((row) => {
      const record = toRecord(row) ?? {}
      return {
        project: textOf(record, 'project'),
        readChars: numberField(record, 'read_chars'),
        messages: numberField(record, 'messages'),
        sessions: numberField(record, 'sessions'),
        lastAt: numberField(record, 'last_at'),
      }
    }),
  }
}
