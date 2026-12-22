/**
 * 客户端与 Host 共用的协议常量，避免两边的批次上限和阈值漂移。
 *
 * @module limits
 */

/** 可见覆盖比例达到这个值视为读完，首读量补齐为整段。 */
export const COMPLETE_RATIO = 0.95

/** 段落离开视口超过这个时长后清理本地状态，重新出现时生成新的连续可见片段。 */
export const FORGET_AFTER_MS = 20_000

/** 单个 5 分钟桶内最多上报多少段落。 */
export const MAX_BLOCKS_PER_BUCKET = 5000

/** 单个批次最多携带多少个桶。 */
export const MAX_BUCKETS_PER_BATCH = 100

/** 单个批次最多携带多少条会话可见记录。 */
export const MAX_VIEWED_SESSIONS = 100

/**
 * 有效覆盖比例：达到读完阈值时补齐为整段。
 * @param minTop - 最靠上的露出位置，0 到 1。
 * @param maxBottom - 最靠下的露出位置，0 到 1。
 * @returns 0 到 1 之间的有效覆盖比例。
 */
export function effectiveSpan(minTop: number, maxBottom: number): number {
  const span = Math.max(0, Math.min(1, maxBottom - minTop))
  return span >= COMPLETE_RATIO ? 1 : span
}
