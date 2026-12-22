/**
 * 两条 HTTP 路由：上报与查询。
 *
 * 浏览器带上自己的 IANA 时区与本地日期，Host 据此把 UTC 5 分钟桶聚合成本地时间和天；
 * 产出量只统计 viewed_sessions 里的会话在 180 天窗口内的 assistant/message。
 *
 * @module host/routes
 */

import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { mergeBatch } from './merge.ts'
import { EMPTY_PRODUCED_SUMMARY, type ProducedCache, type ProducedSummary } from './produced.ts'
import { isRealDay, parseIngest } from './records.ts'
import { BUCKET_RETENTION_MS, VIEWED_SESSION_RETENTION_MS } from './retention.ts'
import type { RunSeenCache } from './run-seen.ts'
import { dayKeyInZone, isValidTimeZone, StatsCache } from './stats.ts'

/** 上报路径。 */
export const INGEST_PATH = '/api/human-tokens/ingest'

/** 查询路径。 */
export const STATS_PATH = '/api/human-tokens/stats'

function fail(status: number, message: string): Response {
  return Response.json({ ok: false, message }, { status, headers: { 'cache-control': 'no-store' } })
}

function internal(error: unknown, what: string): Response {
  console.error(`human-tokens: ${what}失败`, error)
  return fail(500, '服务器内部错误')
}

const querySchema = z.object({
  tz: z.string().refine(isValidTimeZone, 'tz 必须是合法的 IANA 时区'),
  day: z.string().refine(isRealDay, 'day 必须是一个真实存在的 YYYY-MM-DD 日期').optional(),
})

const viewedSessionRowSchema = z.object({ session_id: z.string() })

function queryOf(request: Request, currentNow: number): { day: string; timeZone: string } | string {
  const url = new URL(request.url)
  const parsed = querySchema.safeParse({
    tz: url.searchParams.get('tz') ?? undefined,
    day: url.searchParams.get('day') ?? undefined,
  })
  if (!parsed.success) return parsed.error.issues[0]?.message ?? '查询参数不合法'
  const timeZone = parsed.data.tz
  const day = parsed.data.day ?? dayKeyInZone(new Date(currentNow), timeZone)
  return { day, timeZone }
}

/**
 * 计算 viewed_sessions 在最近 180 天里的产出汇总。
 * @param db - 数据库连接。
 * @param cache - 产出缓存。
 * @param now - 当前时刻。
 * @returns 产出汇总。
 */
export async function producedSummaryOf(
  db: DatabaseSync,
  cache: ProducedCache,
  now: number,
): Promise<ProducedSummary> {
  const rows = db
    .prepare('SELECT session_id FROM viewed_sessions WHERE last_viewed_at >= ?')
    .all(now - VIEWED_SESSION_RETENTION_MS)
  const ids: string[] = []
  for (const raw of rows) {
    ids.push(viewedSessionRowSchema.parse(raw).session_id)
  }
  if (ids.length === 0) return EMPTY_PRODUCED_SUMMARY
  return cache.summary(ids, now - BUCKET_RETENTION_MS)
}

/**
 * 建立路由处理器。两个处理器都直接读数据库连接，调用方负责生命周期。
 * @param db - 数据库连接。
 * @param now - 取当前时刻的函数，测试可以注入固定时钟。
 * @param produced - session log 产出缓存。
 * @param seenRuns - 段落 runId 的内存去重缓存。
 * @returns 两个处理器。
 */
export function createRoutes(
  db: DatabaseSync,
  now: () => number,
  produced: ProducedCache,
  seenRuns: RunSeenCache,
) {
  const statsCache = new StatsCache(db)
  const buildStats = async (day: string, timeZone: string, at: number) => {
    const summary = await producedSummaryOf(db, produced, at)
    return statsCache.read(day, timeZone, summary, at)
  }
  return {
    /**
     * 接收一批增量，合并后返回最新汇总。
     * @param request - 请求。
     * @returns 汇总或错误。
     */
    async ingest(request: Request): Promise<Response> {
      const at = now()
      const query = queryOf(request, at)
      if (typeof query === 'string') return fail(400, query)
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return fail(400, '请求体不是合法 JSON')
      }
      let batch
      try {
        batch = parseIngest(body, at)
      } catch (error) {
        return fail(400, error instanceof Error ? error.message : '上报格式不合法')
      }
      try {
        const merged = mergeBatch(db, batch, at, seenRuns)
        if (merged.applied) statsCache.apply(merged.buckets, merged.blocks, at)
        const stats = await buildStats(query.day, query.timeZone, at)
        return Response.json({ ok: true, stats }, { headers: { 'cache-control': 'no-store' } })
      } catch (error) {
        return internal(error, '写入')
      }
    },

    /**
     * 读汇总。日期和时区由查询参数传入。
     * @param request - 请求。
     * @returns 汇总或错误。
     */
    async stats(request: Request): Promise<Response> {
      const at = now()
      const query = queryOf(request, at)
      if (typeof query === 'string') return fail(400, query)
      try {
        const stats = await buildStats(query.day, query.timeZone, at)
        return Response.json({ ok: true, stats }, { headers: { 'cache-control': 'no-store' } })
      } catch (error) {
        return internal(error, '查询')
      }
    },
  }
}
