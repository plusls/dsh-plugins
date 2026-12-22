/**
 * Host 与浏览器共用的统计响应协议：类型、zod 校验和空值都从这里派生。
 *
 * @module stats-contract
 */

import { z } from 'zod'

const nonNegative = z.number().nonnegative()
const nonNegativeInteger = z.number().int().nonnegative()

/** 一段时间内的读数。 */
export const dayStatsSchema = z.object({
  readHuks: nonNegative,
  rereadHuks: nonNegative,
  typedHuks: nonNegative,
  firstReadMs: nonNegative,
  rereadMs: nonNegative,
  typingMs: nonNegative,
  revisits: nonNegativeInteger,
  switches: nonNegativeInteger,
})
export type DayStats = z.infer<typeof dayStatsSchema>

/** 一天的读数与日期键。 */
export const datedStatsSchema = dayStatsSchema.extend({ day: z.string().min(1) })
export type DatedStats = z.infer<typeof datedStatsSchema>

/** 一个本地 5 分钟桶。 */
export const slotStatsSchema = dayStatsSchema.extend({ slot: nonNegativeInteger })
export type SlotStats = z.infer<typeof slotStatsSchema>

/** 一个会话的保留期内读数与产出。 */
export const sessionStatsSchema = z.object({
  sessionId: z.string().min(1),
  title: z.string().min(1).nullable(),
  readHuks: nonNegative,
  lastAt: nonNegative,
  producedHuks: nonNegative,
  producedMessages: nonNegativeInteger,
})
export type SessionStats = z.infer<typeof sessionStatsSchema>

/** 界面的全部数据。 */
export const statsSchema = z.object({
  day: z.string().min(1),
  timeZone: z.string().min(1),
  today: dayStatsSchema,
  total: dayStatsSchema,
  producedHuks: nonNegative,
  producedMessages: nonNegativeInteger,
  producedComplete: z.boolean(),
  days: z.array(datedStatsSchema),
  slots: z.array(slotStatsSchema),
  sessions: z.array(sessionStatsSchema),
})
export type StatsResponse = z.infer<typeof statsSchema>

/** 空的一天。 */
export const EMPTY_DAY: DayStats = {
  readHuks: 0,
  rereadHuks: 0,
  typedHuks: 0,
  firstReadMs: 0,
  rereadMs: 0,
  typingMs: 0,
  revisits: 0,
  switches: 0,
}

/** Host 返回的响应体。 */
export const statsResponseSchema = z.object({ stats: statsSchema })
