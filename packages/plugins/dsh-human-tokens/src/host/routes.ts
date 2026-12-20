/**
 * 两条 HTTP 路由：上报与查询。
 *
 * @module host/routes
 */

import type { DatabaseSync } from 'node:sqlite'
import { mergeBatch } from './merge.ts'
import { dayKeyOf, isRealDay, parseIngest } from './records.ts'
import { readStats } from './stats.ts'

/** 上报路径。 */
export const INGEST_PATH = '/api/human-tokens/ingest'

/** 查询路径。 */
export const STATS_PATH = '/api/human-tokens/stats'

function fail(status: number, message: string): Response {
  return Response.json({ ok: false, message }, { status, headers: { 'cache-control': 'no-store' } })
}

/**
 * 服务端错误的对外文案。数据库错误里带着表名与约束名，不该出现在浏览器能看到的响应里，
 * 细节写进 Host 日志。
 * @param error - 原始错误。
 * @param what - 正在做的事，用于日志。
 * @returns 固定文案的 500。
 */
function internal(error: unknown, what: string): Response {
  console.error(`human-tokens: ${what}失败`, error)
  return fail(500, '服务器内部错误')
}

/**
 * 建立路由处理器。两个处理器都直接读数据库连接，调用方负责生命周期。
 * @param db - 数据库连接。
 * @param now - 取当前时刻的函数，测试可以注入固定时钟。
 * @returns 两个处理器。
 */
export function createRoutes(db: DatabaseSync, now: () => number) {
  return {
    /**
     * 接收一批增量，合并后返回最新汇总，客户端因此不需要额外查询。
     * @param request - 请求。
     * @returns 汇总或错误。
     */
    async ingest(request: Request): Promise<Response> {
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return fail(400, '请求体不是合法 JSON')
      }
      let batch
      try {
        batch = parseIngest(body)
      } catch (error) {
        return fail(400, error instanceof Error ? error.message : '上报格式不合法')
      }
      try {
        mergeBatch(db, batch, now())
      } catch (error) {
        return internal(error, '写入')
      }
      return Response.json(
        { ok: true, stats: readStats(db, batch.day) },
        { headers: { 'cache-control': 'no-store' } },
      )
    },

    /**
     * 读汇总。默认今天，可由 `?day=` 指定。
     * @param request - 请求。
     * @returns 汇总。
     */
    async stats(request: Request): Promise<Response> {
      const requested = new URL(request.url).searchParams.get('day')
      const day = requested ?? dayKeyOf(new Date(now()))
      // 传入的日期不合法就明确拒绝，不要悄悄换成今天把错误藏起来。
      if (!isRealDay(day)) return fail(400, 'day 必须是一个真实存在的 YYYY-MM-DD 日期')
      try {
        return Response.json(
          { ok: true, stats: readStats(db, day) },
          { headers: { 'cache-control': 'no-store' } },
        )
      } catch (error) {
        return internal(error, '查询')
      }
    },
  }
}
