/**
 * 上报合并：把浏览器观测到的段落覆盖、连续可见片段、桶内活跃时间和会话可见记录写入 SQLite。
 *
 * 段落按 (session_id, message_key, block_index) 独立计量。覆盖范围取并集，
 * 有效覆盖 span 达到 95% 时把覆盖直接写成 0,1 并按整段 huks 补齐首读量。
 * 每个段落首次看到某个 runId 且此前已经读完时，Host 记一次重读；最近一小时内见过的
 * runId 保存在内存中，并在事务提交后登记。当前片段的时间分类由重读次数是否大于 0
 * 以及本次是否首次进入重读决定。批次幂等由 metric_batches 表保证。
 *
 * @module host/merge
 */

import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { COMPLETE_RATIO, effectiveSpan } from '../limits.ts'
import type { IngestBatch, IngestBlock } from './records.ts'
import { blockKeyOf, type RunSeenCache } from './run-seen.ts'

export { COMPLETE_RATIO, effectiveSpan } from '../limits.ts'

const blockRowSchema = z.object({
  huks: z.number(),
  min_top: z.number(),
  max_bottom: z.number(),
  first_exposed_ms: z.number(),
  reread_exposed_ms: z.number(),
  revisits: z.number(),
  last_run_id: z.string(),
})

type BlockRow = z.infer<typeof blockRowSchema>

function readBlock(
  db: DatabaseSync,
  sessionId: string,
  message: string,
  blockIndex: number,
): BlockRow | undefined {
  const raw = db
    .prepare(
      'SELECT * FROM block_read_states WHERE session_id = ? AND message_key = ? AND block_index = ?',
    )
    .get(sessionId, message, blockIndex)
  if (raw === undefined) return undefined
  return blockRowSchema.parse(raw)
}

function claimBatch(db: DatabaseSync, batchId: string, now: number): boolean {
  if (db.prepare('SELECT 1 FROM metric_batches WHERE id = ?').get(batchId) !== undefined)
    return true
  db.prepare('INSERT INTO metric_batches (id, at) VALUES (?, ?)').run(batchId, now)
  return false
}

function addBucket(
  db: DatabaseSync,
  bucketStartMs: number,
  adds: {
    readonly readHuks: number
    readonly rereadHuks: number
    readonly typedHuks: number
    readonly firstReadMs: number
    readonly rereadMs: number
    readonly typingMs: number
    readonly revisits: number
    readonly switches: number
  },
): void {
  db.prepare(
    `INSERT INTO reading_metric_buckets (
       bucket_start_ms, read_huks, reread_huks, typed_huks,
       first_read_ms, reread_ms, typing_ms, revisits, switches
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(bucket_start_ms) DO UPDATE SET
       read_huks = read_huks + excluded.read_huks,
       reread_huks = reread_huks + excluded.reread_huks,
       typed_huks = typed_huks + excluded.typed_huks,
       first_read_ms = first_read_ms + excluded.first_read_ms,
       reread_ms = reread_ms + excluded.reread_ms,
       typing_ms = typing_ms + excluded.typing_ms,
       revisits = revisits + excluded.revisits,
       switches = switches + excluded.switches`,
  ).run(
    bucketStartMs,
    adds.readHuks,
    adds.rereadHuks,
    adds.typedHuks,
    adds.firstReadMs,
    adds.rereadMs,
    adds.typingMs,
    adds.revisits,
    adds.switches,
  )
}

function upsertViewedSession(db: DatabaseSync, sessionId: string, lastViewedAt: number): void {
  db.prepare(
    `INSERT INTO viewed_sessions (session_id, last_viewed_at) VALUES (?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       last_viewed_at = CASE
         WHEN excluded.last_viewed_at > last_viewed_at THEN excluded.last_viewed_at
         ELSE last_viewed_at
       END`,
  ).run(sessionId, lastViewedAt)
}

/** 一次合并里实际写进 buckets 的桶增量，供内存缓存同步更新。 */
export interface AppliedBucket {
  readonly bucketStartMs: number
  readonly readHuks: number
  readonly rereadHuks: number
  readonly typedHuks: number
  readonly firstReadMs: number
  readonly rereadMs: number
  readonly typingMs: number
  readonly revisits: number
  readonly switches: number
}

/** 一次合并里被写入段落的最终状态，供会话窗口缓存替换条目。 */
export interface AppliedBlock {
  readonly sessionId: string
  readonly message: string
  readonly blockIndex: number
  readonly huks: number
  readonly minTop: number
  readonly maxBottom: number
  readonly lastAt: number
}

/** 一次合并的结果；重复批次不产生任何增量。 */
export type MergeResult =
  | { readonly applied: false }
  | {
      readonly applied: true
      readonly buckets: readonly AppliedBucket[]
      readonly blocks: readonly AppliedBlock[]
    }

/**
 * 合并一批上报。同一批次重复到达时不做增量写入。
 * @param db - 数据库连接。
 * @param batch - 已校验的上报。
 * @param now - 处理时刻，Unix 毫秒。
 * @param seenRuns - 内存中的 runId 去重缓存。
 * @returns 是否真正应用了这一批，以及写入的桶增量和段落最终状态。
 */
export function mergeBatch(
  db: DatabaseSync,
  batch: IngestBatch,
  now: number,
  seenRuns: RunSeenCache,
): MergeResult {
  db.exec('BEGIN IMMEDIATE')
  try {
    if (claimBatch(db, batch.batchId, now)) {
      db.exec('COMMIT')
      return { applied: false }
    }
    const appliedBuckets: AppliedBucket[] = []
    const touchedBlocks = new Map<string, AppliedBlock>()
    const batchRuns = new Map<string, Set<string>>()
    const pendingRuns: Array<{ block: IngestBlock; runIds: readonly string[] }> = []
    const rememberRun = (key: string, runId: string): void => {
      let runs = batchRuns.get(key)
      if (runs === undefined) {
        runs = new Set()
        batchRuns.set(key, runs)
      }
      runs.add(runId)
    }
    for (const bucket of batch.buckets) {
      let readHuks = 0
      let rereadHuks = 0
      let revisits = 0
      let firstReadMs = 0
      let rereadMs = 0
      for (const block of bucket.blocks) {
        const key = blockKeyOf(block)
        const row = readBlock(db, block.sessionId, block.message, block.blockIndex)
        let reread = false
        let huks = block.huks
        let minTop = block.minTop
        let maxBottom = block.maxBottom
        if (row === undefined) {
          if (maxBottom - minTop >= COMPLETE_RATIO) {
            minTop = 0
            maxBottom = 1
          }
          readHuks += effectiveSpan(minTop, maxBottom) * block.huks
          db.prepare(
            `INSERT INTO block_read_states (
               session_id, message_key, block_index, huks, min_top, max_bottom,
               first_exposed_ms, reread_exposed_ms, revisits, last_at, last_run_id
             ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
          ).run(
            block.sessionId,
            block.message,
            block.blockIndex,
            block.huks,
            minTop,
            maxBottom,
            block.exposedMs,
            now,
            block.runId,
          )
          rememberRun(key, block.runId)
          pendingRuns.push({ block, runIds: [block.runId] })
        } else {
          const completedBefore = row.max_bottom - row.min_top >= COMPLETE_RATIO
          const known =
            block.runId === row.last_run_id ||
            batchRuns.get(key)?.has(block.runId) === true ||
            seenRuns.hasSeen(block, block.runId, now)
          const revisitAdd = !known && completedBefore ? 1 : 0
          reread = revisitAdd > 0 || row.revisits > 0
          huks = Math.max(row.huks, block.huks)
          const oldRead = effectiveSpan(row.min_top, row.max_bottom) * row.huks
          minTop = Math.min(row.min_top, block.minTop)
          maxBottom = Math.max(row.max_bottom, block.maxBottom)
          if (maxBottom - minTop >= COMPLETE_RATIO) {
            minTop = 0
            maxBottom = 1
          }
          const newRead = effectiveSpan(minTop, maxBottom) * huks
          const readAdd = Math.max(0, newRead - oldRead)
          const rereadAdd = revisitAdd > 0 ? huks : 0
          const rereadExposedMs = reread ? block.exposedMs : 0
          const firstExposedMs = reread ? 0 : block.exposedMs
          const revisitsTotal = row.revisits + revisitAdd
          db.prepare(
            `UPDATE block_read_states SET
               huks = ?,
               min_top = ?,
               max_bottom = ?,
               first_exposed_ms = ?,
               reread_exposed_ms = ?,
               revisits = ?,
               last_at = ?,
               last_run_id = ?
             WHERE session_id = ? AND message_key = ? AND block_index = ?`,
          ).run(
            huks,
            minTop,
            maxBottom,
            row.first_exposed_ms + firstExposedMs,
            row.reread_exposed_ms + rereadExposedMs,
            revisitsTotal,
            now,
            block.runId,
            block.sessionId,
            block.message,
            block.blockIndex,
          )
          readHuks += readAdd
          rereadHuks += rereadAdd
          revisits += revisitAdd
          rememberRun(key, row.last_run_id)
          rememberRun(key, block.runId)
          pendingRuns.push({ block, runIds: [row.last_run_id, block.runId] })
        }
        if (reread) rereadMs += block.weightedActiveMs
        else firstReadMs += block.weightedActiveMs
        touchedBlocks.set(key, {
          sessionId: block.sessionId,
          message: block.message,
          blockIndex: block.blockIndex,
          huks,
          minTop,
          maxBottom,
          lastAt: now,
        })
      }
      const adds = {
        readHuks,
        rereadHuks,
        typedHuks: bucket.typedHuks,
        firstReadMs,
        rereadMs,
        typingMs: bucket.typingMs,
        revisits,
        switches: bucket.switches,
      }
      addBucket(db, bucket.bucketStartMs, adds)
      appliedBuckets.push({ bucketStartMs: bucket.bucketStartMs, ...adds })
    }
    for (const viewed of batch.viewedSessions) {
      upsertViewedSession(db, viewed.sessionId, viewed.lastViewedAt)
    }
    db.exec('COMMIT')
    for (const pending of pendingRuns) {
      seenRuns.remember(pending.block, pending.runIds, now)
    }
    return { applied: true, buckets: appliedBuckets, blocks: [...touchedBlocks.values()] }
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* 没有活动事务可回滚 */
    }
    throw error
  }
}
