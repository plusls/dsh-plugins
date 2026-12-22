/**
 * 定期清理：硬编码保留期，不提供配置项。
 *
 * blocks 与 batches 保留 14 天，buckets 与 viewed_sessions 保留 180 天。
 * 日汇总不再单独保存，清理后历史范围就是 buckets 的 180 天窗口。
 *
 * @module host/prune
 */

import type { DatabaseSync } from 'node:sqlite'
import {
  BATCH_RETENTION_MS,
  BLOCK_RETENTION_MS,
  BUCKET_RETENTION_MS,
  VIEWED_SESSION_RETENTION_MS,
} from './retention.ts'

export {
  BATCH_RETENTION_MS,
  BLOCK_RETENTION_MS,
  BUCKET_RETENTION_MS,
  VIEWED_SESSION_RETENTION_MS,
} from './retention.ts'

/**
 * 清理过期数据。
 * @param db - 数据库连接。
 * @param now - 当前时刻，Unix 毫秒。
 */
export function prune(db: DatabaseSync, now: number): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare('DELETE FROM blocks WHERE last_at < ?').run(now - BLOCK_RETENTION_MS)
    db.prepare('DELETE FROM batches WHERE at < ?').run(now - BATCH_RETENTION_MS)
    db.prepare('DELETE FROM buckets WHERE bucket_start_ms < ?').run(now - BUCKET_RETENTION_MS)
    db.prepare('DELETE FROM viewed_sessions WHERE last_viewed_at < ?').run(
      now - VIEWED_SESSION_RETENTION_MS,
    )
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
