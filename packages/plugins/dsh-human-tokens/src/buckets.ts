/**
 * UTC 5 分钟桶的时间工具。浏览器上报与 Host 存储共用，保证桶边界一致。
 *
 * @module buckets
 */

/** 5 分钟桶的毫秒长度。 */
export const BUCKET_MS = 5 * 60 * 1000

/** 一天有多少个 5 分钟桶。 */
export const SLOTS_PER_DAY = 288

/**
 * 把 Unix 毫秒时间戳向下取整到所属的 5 分钟桶起点。
 * @param timeMs - Unix 毫秒时间戳。
 * @returns UTC 5 分钟桶起点，Unix 毫秒。
 */
export function bucketStartOf(timeMs: number): number {
  return Math.floor(timeMs / BUCKET_MS) * BUCKET_MS
}

/**
 * 判断一个数值是不是合法的 UTC 5 分钟桶起点。
 * @param value - 待检查的数值。
 * @returns 是否是 5 分钟桶起点。
 */
export function isBucketStart(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value % BUCKET_MS === 0
}
