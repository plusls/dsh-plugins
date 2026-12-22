/**
 * 浏览器上报数据的校验。请求体是不可信输入，用 zod 定义协议并在入口解析。
 *
 * 浏览器只上报观测到的连续可见片段，首读/重读分类由 Host 依据数据库状态完成。
 *
 * @module host/records
 */

import { z } from 'zod'
import { BUCKET_MS, isBucketStart } from '../buckets.ts'
import { MAX_BLOCKS_PER_BUCKET, MAX_BUCKETS_PER_BATCH, MAX_VIEWED_SESSIONS } from '../limits.ts'
import { BUCKET_RETENTION_MS, VIEWED_SESSION_RETENTION_MS } from './retention.ts'

/** 浏览器时钟与服务端允许的最大偏差。 */
const CLOCK_SKEW_MS = BUCKET_MS

const identifier = z.string().min(1).max(512)
const unit = z.number().min(0).max(1)
const count = z.number().int().min(0).max(10_000_000)
const duration = z.number().int().min(0).max(BUCKET_MS)

function blockSchema() {
  return z
    .object({
      message: identifier,
      blockIndex: count,
      sessionId: identifier,
      runId: identifier,
      huks: z.number().int().min(1).max(10_000_000),
      minTop: unit,
      maxBottom: unit,
      exposedMs: duration,
      weightedActiveMs: duration,
    })
    .refine((block) => block.maxBottom >= block.minTop, {
      message: 'block.maxBottom 不能小于 block.minTop',
      path: ['maxBottom'],
    })
}

function bucketSchema(now: number) {
  const earliest = Math.max(0, now - BUCKET_RETENTION_MS - BUCKET_MS)
  return z.object({
    bucketStartMs: z
      .number()
      .int()
      .min(earliest)
      .max(now + CLOCK_SKEW_MS)
      .refine(isBucketStart, 'bucket.bucketStartMs 必须是 5 分钟整数倍'),
    blocks: z.array(blockSchema()).max(MAX_BLOCKS_PER_BUCKET),
    typedHuks: count,
    typingMs: duration,
    switches: z.number().int().min(0).max(10_000),
  })
}

function viewedSessionSchema(now: number) {
  const earliest = Math.max(0, now - VIEWED_SESSION_RETENTION_MS - BUCKET_MS)
  return z.object({
    sessionId: identifier,
    lastViewedAt: z
      .number()
      .int()
      .min(earliest)
      .max(now + CLOCK_SKEW_MS),
  })
}

function ingestSchema(now: number) {
  return z.object({
    batchId: identifier,
    buckets: z.array(bucketSchema(now)).max(MAX_BUCKETS_PER_BATCH),
    viewedSessions: z.array(viewedSessionSchema(now)).max(MAX_VIEWED_SESSIONS),
  })
}

type IngestBlock = z.infer<ReturnType<typeof blockSchema>>
type IngestBucket = z.infer<ReturnType<typeof bucketSchema>>
type IngestViewedSession = z.infer<ReturnType<typeof viewedSessionSchema>>
type IngestBatch = z.infer<ReturnType<typeof ingestSchema>>

export type { IngestBlock, IngestBucket, IngestViewedSession, IngestBatch }

export { SLOTS_PER_DAY } from '../buckets.ts'

/**
 * 判断一个字符串是不是真实存在的日历日期。
 * @param text - 待检查的字符串。
 * @returns 是否合法。
 */
export function isRealDay(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (match === null) return false
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  )
}

/**
 * 在日期键上加减天数。
 * @param day - YYYY-MM-DD。
 * @param amount - 天数偏移。
 * @returns 新的日期键。
 */
export function shiftDayKey(day: string, amount: number): string {
  const [year, month, date] = day.split('-').map(Number)
  const value = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, (date ?? 1) + amount))
  return value.toISOString().slice(0, 10)
}

/**
 * 校验一次上报。任何一处不合法都抛错，由路由转成 400。
 * @param body - 已解析的请求体。
 * @param now - 服务端当前时刻，用来限制桶和查看时间不能超出合理范围。
 * @returns 校验通过的上报。
 */
export function parseIngest(body: unknown, now: number): IngestBatch {
  const parsed = ingestSchema(now).parse(body)
  return {
    batchId: parsed.batchId,
    buckets: parsed.buckets,
    viewedSessions: parsed.viewedSessions,
  }
}
