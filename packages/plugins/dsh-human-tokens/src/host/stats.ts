/**
 * 汇总查询：界面要的今日、累计、最近若干天与当天的 5 分钟桶。
 *
 * @module host/stats
 */

import type { DatabaseSync } from 'node:sqlite'

/** 一天或累计的读数。 */
export interface DayStats {
  readonly readChars: number
  readonly completedChars: number
  readonly missChars: number
  readonly typedChars: number
  readonly visibleMs: number
  readonly messages: number
  readonly revisits: number
  readonly switches: number
}

/** 一个 5 分钟桶。 */
export interface SlotStats {
  readonly slot: number
  readonly readChars: number
  readonly typedChars: number
  readonly visibleMs: number
  readonly switches: number
}

/** 一天的读数与日期键。 */
export interface DatedStats extends DayStats {
  readonly day: string
}

/** 界面的全部数据。 */
export interface StatsResponse {
  readonly today: DayStats
  readonly total: DayStats
  readonly days: readonly DatedStats[]
  readonly slots: readonly SlotStats[]
}

/** 空的一天。 */
export const EMPTY_DAY: DayStats = {
  readChars: 0, completedChars: 0, missChars: 0, typedChars: 0,
  visibleMs: 0, messages: 0, revisits: 0, switches: 0,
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
    missChars: numberField(row, 'miss_chars'),
    typedChars: numberField(row, 'typed_chars'),
    visibleMs: numberField(row, 'visible_ms'),
    messages: numberField(row, 'messages'),
    revisits: numberField(row, 'revisits'),
    switches: numberField(row, 'switches'),
  }
}

function dayOf(value: unknown): string {
  const day = toRecord(value)?.['day']
  return typeof day === 'string' ? day : ''
}

const TOTAL_SQL = [
  'SELECT',
  '  COALESCE(SUM(read_chars), 0) AS read_chars,',
  '  COALESCE(SUM(completed_chars), 0) AS completed_chars,',
  '  COALESCE(SUM(miss_chars), 0) AS miss_chars,',
  '  COALESCE(SUM(typed_chars), 0) AS typed_chars,',
  '  COALESCE(SUM(visible_ms), 0) AS visible_ms,',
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
export function readStats(db: DatabaseSync, day: string, recentDays = 7): StatsResponse {
  const todayRow = db.prepare('SELECT * FROM days WHERE day = ?').get(day)
  const totalRow = db.prepare(TOTAL_SQL).get()
  const dayRows = db.prepare('SELECT * FROM days ORDER BY day DESC LIMIT ?').all(recentDays)
  const slotRows = db.prepare('SELECT slot, read_chars, typed_chars, visible_ms, switches FROM slots WHERE day = ? ORDER BY slot').all(day)
  return {
    today: dayStatsOf(todayRow),
    total: dayStatsOf(totalRow),
    days: dayRows.map(row => ({ day: dayOf(row), ...dayStatsOf(row) })),
    slots: slotRows.map(row => {
      const record = toRecord(row) ?? {}
      return {
        slot: numberField(record, 'slot'),
        readChars: numberField(record, 'read_chars'),
        typedChars: numberField(record, 'typed_chars'),
        visibleMs: numberField(record, 'visible_ms'),
        switches: numberField(record, 'switches'),
      }
    }),
  }
}