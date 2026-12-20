/**
 * human-tokens 的 Host 半：保存阅读统计并提供两条路由。
 *
 * 统计写在一个独立的 SQLite 文件里，不与 DSH 会话数据共用。会话数据要求完整与可恢复，
 * 统计数据的写入频率高且可丢弃，放在一起只会让两者互相拖慢。
 *
 * @module @plusls/dsh-human-tokens
 */

import type { Context } from '@deepseek-ai/cordis'
import { defaultDatabasePath, openDatabase } from './host/db.ts'
import { prune } from './host/prune.ts'
import { dayKeyOf } from './host/records.ts'
import { createRoutes, INGEST_PATH, STATS_PATH } from './host/routes.ts'

export { defaultDatabasePath, openDatabase } from './host/db.ts'
export { mergeBatch, COMPLETE_RATIO } from './host/merge.ts'
export { parseIngest, slotOf, dayKeyOf, SLOTS_PER_DAY } from './host/records.ts'
export { readStats } from './host/stats.ts'
export { prune } from './host/prune.ts'

/** Cordis 插件名。 */
export const name = 'human-tokens'

/** 需要连接服务来注册路由。 */
export const inject = ['connection']

interface FetchRoute {
  readonly path: string
  readonly methods: readonly string[]
  readonly requestBody: 'buffered' | 'streaming'
  fetch: (request: Request) => Promise<Response>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly connection: {
      readonly fetch: { register: (route: FetchRoute) => () => void }
    }
  }
}

/** 清理任务的间隔，一小时一次。 */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000

/**
 * 打开数据库、注册路由、启动定期清理。
 * @param ctx - Host 插件上下文。
 */
export function apply(ctx: Context): void {
  const db = openDatabase(defaultDatabasePath())
  const routes = createRoutes(db, () => Date.now())
  ctx.effect(
    () => () => {
      db.close()
    },
    'human-tokens: database',
  )
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: INGEST_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: (request) => routes.ingest(request),
      }),
    'human-tokens: ingest route',
  )
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: STATS_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => routes.stats(request),
      }),
    'human-tokens: stats route',
  )
  // 清理失败不该让进程崩溃：另一个实例持锁、或者用户正用 sqlite3 打开这个库，都会让写入超时。
  const runPrune = (): void => {
    try {
      const now = new Date()
      prune(db, now.getTime(), dayKeyOf(now))
    } catch (error) {
      console.error('human-tokens: 清理失败', error)
    }
  }
  // 启动时先跑一次，否则每次运行不足一小时的 Host 永远不会清理。
  runPrune()
  ctx.effect(() => {
    const timer = setInterval(runPrune, PRUNE_INTERVAL_MS)
    return () => {
      clearInterval(timer)
    }
  }, 'human-tokens: prune')
}
