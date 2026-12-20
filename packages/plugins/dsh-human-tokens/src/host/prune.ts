/**
 * 定期清理：丢掉过期的段落状态、会话贡献、批次记录与 5 分钟桶。
 *
 * 日汇总长期保留，清理只影响明细；会话贡献按天过期，排行只覆盖最近两周。段落状态被删之后，那些段落再出现会被当成首次阅读，
 * 但它们早已不在屏幕上。
 *
 * @module host/prune
 */

import type { DatabaseSync } from 'node:sqlite'
import { RANKING_DAYS, shiftDayKey } from './records.ts'

/** 段落状态保留时长。 */
export const BLOCK_RETENTION_MS = 14 * 24 * 60 * 60 * 1000

/**
 * 批次记录保留时长。它决定「同一个 batchId 重发」还能不能被识别，
 * 必须覆盖客户端可能的重试窗口，所以与段落状态保持一致而不是更短。
 */
export const BATCH_RETENTION_MS = 14 * 24 * 60 * 60 * 1000

/** 已计过消息数的消息标识保留时长，比段落更久，避免清理后重复计入。 */
export const MESSAGE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000

/** 5 分钟桶保留天数。 */
export const SLOT_RETENTION_DAYS = 90

function dateKeyOf(date: Date): string {
  const month = `${date.getMonth() + 1}`.padStart(2, '0')
  const day = `${date.getDate()}`.padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/**
 * 清理过期数据。
 * @param db - 数据库连接。
 * @param now - 当前时刻，毫秒。
 * @param today - 今天的日期键，用于算桶的保留边界。
 */
export function prune(db: DatabaseSync, now: number, today: string): void {
  const cutoff = new Date(`${today}T00:00:00`)
  cutoff.setDate(cutoff.getDate() - SLOT_RETENTION_DAYS)
  const cutoffKey = dateKeyOf(cutoff)
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare('DELETE FROM blocks WHERE last_at < ?').run(now - BLOCK_RETENTION_MS)
    db.prepare('DELETE FROM sessions WHERE last_at < ?').run(now - BLOCK_RETENTION_MS)
    db.prepare('DELETE FROM session_days WHERE day < ?').run(
      shiftDayKey(today, -(RANKING_DAYS - 1)),
    )
    db.prepare('DELETE FROM batches WHERE at < ?').run(now - BATCH_RETENTION_MS)
    db.prepare('DELETE FROM messages WHERE first_seen_at < ?').run(now - MESSAGE_RETENTION_MS)
    db.prepare('DELETE FROM slots WHERE day < ?').run(cutoffKey)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* 没有活动事务可回滚 */
    }
    throw error
  }
}
