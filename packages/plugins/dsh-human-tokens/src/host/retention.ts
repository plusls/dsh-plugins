/**
 * 统计数据的保留期常量。清理逻辑和统计窗口共用，避免两边口径漂移。
 *
 * @module host/retention
 */

/** 一天有多少毫秒。 */
export const DAY_MS = 86_400_000

/** 段落状态保留 14 天。 */
export const BLOCK_RETENTION_DAYS = 14

/** 上报批次幂等记录保留 14 天。 */
export const BATCH_RETENTION_DAYS = 14

/** UTC 5 分钟桶保留 180 天。 */
export const BUCKET_RETENTION_DAYS = 180

/** 人看过的会话标记保留 180 天。 */
export const VIEWED_SESSION_RETENTION_DAYS = 180

export const BLOCK_RETENTION_MS = BLOCK_RETENTION_DAYS * DAY_MS
export const BATCH_RETENTION_MS = BATCH_RETENTION_DAYS * DAY_MS
export const BUCKET_RETENTION_MS = BUCKET_RETENTION_DAYS * DAY_MS
export const VIEWED_SESSION_RETENTION_MS = VIEWED_SESSION_RETENTION_DAYS * DAY_MS
