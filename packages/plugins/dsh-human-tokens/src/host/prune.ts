/**
 * 定期清理：硬编码保留期，不提供配置项。
 *
 * block_read_states 与 metric_batches 保留 14 天，reading_metric_buckets、viewed_sessions
 * 与产出按天缓存保留 180 天。
 * 清理 viewed_sessions 时一并清掉对应会话的产出缓存；传入已确认从 DSH 删除的会话标识时
 * 一并清掉这些会话的查看记录和缓存。
 *
 * @module host/prune
 */

import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  BATCH_RETENTION_MS,
  BLOCK_RETENTION_MS,
  BUCKET_RETENTION_MS,
  utcDayStartOf,
  VIEWED_SESSION_RETENTION_MS,
} from './retention.ts'

const sessionRowSchema = z.object({ session_id: z.string() })

export {
  BATCH_RETENTION_MS,
  BLOCK_RETENTION_MS,
  BUCKET_RETENTION_MS,
  VIEWED_SESSION_RETENTION_MS,
} from './retention.ts'

/**
 * 找出 viewed_sessions 中不在现存会话清单里的候选会话。
 * @param db - 数据库连接。
 * @param existingSessionIds - DSH 当前能列出的会话标识。
 * @returns 清单中缺失的会话标识。
 */
export function missingViewedSessionIds(
  db: DatabaseSync,
  existingSessionIds: ReadonlySet<string>,
): string[] {
  const rows = db.prepare('SELECT session_id FROM viewed_sessions').all()
  const missing: string[] = []
  for (const raw of rows) {
    const { session_id } = sessionRowSchema.parse(raw)
    if (!existingSessionIds.has(session_id)) missing.push(session_id)
  }
  return missing
}

/**
 * 清理过期数据。
 * @param db - 数据库连接。
 * @param now - 当前时刻，Unix 毫秒。
 * @param removedSessionIds - 已确认从 DSH 删除的会话标识；提供时一并清掉这些会话的查看记录和缓存。
 */
export function prune(
  db: DatabaseSync,
  now: number,
  removedSessionIds?: ReadonlySet<string>,
): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare('DELETE FROM block_read_states WHERE last_at < ?').run(now - BLOCK_RETENTION_MS)
    db.prepare('DELETE FROM metric_batches WHERE at < ?').run(now - BATCH_RETENTION_MS)
    db.prepare('DELETE FROM reading_metric_buckets WHERE bucket_start_ms < ?').run(
      now - BUCKET_RETENTION_MS,
    )
    db.prepare('DELETE FROM viewed_sessions WHERE last_viewed_at < ?').run(
      now - VIEWED_SESSION_RETENTION_MS,
    )
    db.prepare('DELETE FROM cache_output_huk_days WHERE day_start_ms < ?').run(
      utcDayStartOf(now - BUCKET_RETENTION_MS),
    )
    if (removedSessionIds !== undefined) {
      const removeViewed = db.prepare('DELETE FROM viewed_sessions WHERE session_id = ?')
      for (const sessionId of removedSessionIds) removeViewed.run(sessionId)
    }
    db.prepare(
      'DELETE FROM cache_output_manifest WHERE session_id NOT IN (SELECT session_id FROM viewed_sessions)',
    ).run()
    db.prepare(
      'DELETE FROM cache_output_huk_days WHERE session_id NOT IN (SELECT session_id FROM cache_output_manifest)',
    ).run()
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
