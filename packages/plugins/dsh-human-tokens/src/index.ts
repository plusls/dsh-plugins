/**
 * human-tokens 的 Host 半：保存阅读统计并提供两条路由。
 *
 * 统计写在一个独立的 SQLite 文件里，不与 DSH 会话数据共用。产出量通过公开的
 * ctx.sessionQuery 读取 session log 现算，内存缓存只是派生加速。
 *
 * @module @plusls/dsh-human-tokens
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import { defaultDatabasePath, openDatabase } from './host/db.ts'
import { prune } from './host/prune.ts'
import { ProducedCache, type ProducedSessionSource } from './host/produced.ts'
import { createRoutes, INGEST_PATH, STATS_PATH } from './host/routes.ts'
import { RunSeenCache } from './host/run-seen.ts'

/** Cordis 插件名。 */
export const name = 'human-tokens'

/** 需要连接服务、公开会话查询服务和 session 事件。 */
export const inject = ['connection', 'sessionQuery']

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

/** 取当前时刻，统一注入时钟边界。 */
function now(): number {
  return Date.now()
}

/**
 * 打开数据库、注册路由、启动定期清理。
 * @param ctx - Host 插件上下文。
 */
export function apply(ctx: Context): void {
  const db = openDatabase(defaultDatabasePath())
  const source: ProducedSessionSource = {
    readEvents: async (sessionId) => {
      const observation: SessionObservation = await ctx.sessionQuery.observeSession(sessionId, {
        projectionMode: 'none',
      })
      try {
        return await observation.data.readEvents()
      } finally {
        observation[Symbol.dispose]()
      }
    },
  }
  const produced = new ProducedCache(source, now)
  const seenRuns = new RunSeenCache()
  const routes = createRoutes(db, now, produced, seenRuns)
  ctx.effect(
    () => () => {
      db.close()
    },
    'human-tokens: database',
  )
  ctx.effect(
    () =>
      ctx.on('session/event', (session, event: SessionEvent) => {
        produced.observe(session.id, event)
      }),
    'human-tokens: session events',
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
  const runPrune = (): void => {
    try {
      const at = Date.now()
      prune(db, at)
      produced.prune(at)
      seenRuns.prune(at)
    } catch (error) {
      console.error('human-tokens: 清理失败', error)
    }
  }
  runPrune()
  ctx.effect(() => {
    const timer = setInterval(runPrune, PRUNE_INTERVAL_MS)
    return () => {
      clearInterval(timer)
    }
  }, 'human-tokens: prune')
}
