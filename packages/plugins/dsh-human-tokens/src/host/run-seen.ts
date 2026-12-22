/**
 * 连续可见片段的 runId 去重缓存。
 *
 * 只记住最近一小时内见过的 runId，避免多端或延迟批次交替上报同一段落时反复计重读。
 * 缓存不持久化；Host 重启后以 block_read_states.last_run_id 作为已知片段恢复当前读数。
 * 查询与登记分开，调用方在数据库事务提交后才登记，避免回滚污染缓存。
 *
 * @module host/run-seen
 */

import type { IngestBlock } from './records.ts'

/** 一个 runId 在最后一次出现后保留多久。 */
export const RUN_SEEN_TTL_MS = 60 * 60 * 1000

/**
 * 段落缓存键。
 * @param block - 段落标识。
 * @returns 稳定的缓存键。
 */
export function blockKeyOf(
  block: Pick<IngestBlock, 'sessionId' | 'message' | 'blockIndex'>,
): string {
  return JSON.stringify([block.sessionId, block.message, block.blockIndex])
}

/**
 * 段落 runId 的短期去重状态。
 */
export class RunSeenCache {
  private readonly blocks = new Map<string, Map<string, number>>()

  /**
   * 判断 runId 是否已在该段落的缓存中，同时清理过期记录。
   * @param block - 段落标识。
   * @param runId - 待检查的 runId。
   * @param now - 当前时刻，Unix 毫秒。
   * @returns 缓存中是否已有该 runId。
   */
  hasSeen(
    block: Pick<IngestBlock, 'sessionId' | 'message' | 'blockIndex'>,
    runId: string,
    now: number,
  ): boolean {
    const key = blockKeyOf(block)
    const runs = this.blocks.get(key)
    if (runs === undefined) return false
    this.expire(runs, now)
    if (runs.size > 0) return runs.has(runId)
    this.blocks.delete(key)
    return false
  }

  /**
   * 在数据库提交成功后登记一组已出现的 runId。
   * @param block - 段落标识。
   * @param runIds - 本次需要记住的 runId。
   * @param now - 当前时刻，Unix 毫秒。
   */
  remember(
    block: Pick<IngestBlock, 'sessionId' | 'message' | 'blockIndex'>,
    runIds: readonly string[],
    now: number,
  ): void {
    const key = blockKeyOf(block)
    let runs = this.blocks.get(key)
    if (runs === undefined) {
      runs = new Map()
      this.blocks.set(key, runs)
    }
    this.expire(runs, now)
    for (const runId of runIds) runs.set(runId, now)
  }

  /**
   * 清理所有过期记录，释放长期不再访问的段落。
   * @param now - 当前时刻，Unix 毫秒。
   */
  prune(now: number): void {
    for (const [key, runs] of this.blocks) {
      this.expire(runs, now)
      if (runs.size === 0) this.blocks.delete(key)
    }
  }

  private expire(runs: Map<string, number>, now: number): void {
    for (const [runId, seenAt] of runs) {
      if (now - seenAt >= RUN_SEEN_TTL_MS) runs.delete(runId)
    }
  }
}
