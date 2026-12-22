/**
 * human-tokens 的 Host 半：保存阅读统计并提供两条路由。
 *
 * 统计写在一个独立的 SQLite 文件里，不与 DSH 会话数据共用。产出量通过公开的
 * ctx.sessionQuery 读取 session log，按 UTC 天缓存到插件 SQLite，并用
 * ctx.sessionPersistence 的 revision 判断缓存是否失效。
 *
 * @module @plusls/dsh-human-tokens
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import { defaultDatabasePath, openDatabase } from './host/db.ts'
import { missingViewedSessionIds, prune } from './host/prune.ts'
import { ProducedCache, type ProducedSessionSource } from './host/produced.ts'
import { createRoutes, INGEST_PATH, STATS_PATH } from './host/routes.ts'
import { RunSeenCache } from './host/run-seen.ts'

/** Cordis 插件名。 */
export const name = 'human-tokens'

/** 需要连接服务、会话查询与持久化服务和 live session 访问。 */
export const inject = ['connection', 'sessions', 'sessionPersistence', 'sessionQuery']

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
    statRevision: async (sessionId) => {
      const snapshot = await ctx.sessionPersistence.stat(sessionId)
      const revision: SessionPersistenceRevision | undefined = snapshot?.revision
      return revision
    },
    isLive: (sessionId) => ctx.sessions.get(sessionId) !== undefined,
  }
  const produced = new ProducedCache(db, source, now)
  const seenRuns = new RunSeenCache()
  const routes = createRoutes(db, now, produced, seenRuns)
  let disposed = false
  ctx.effect(
    () => () => {
      disposed = true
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
  let pruning = false
  const runPrune = async (): Promise<void> => {
    if (pruning) return
    pruning = true
    try {
      const at = Date.now()
      let removedSessionIds: ReadonlySet<string> | undefined
      let listedRevisions: ReadonlyMap<string, string> | undefined
      try {
        const snapshots = await ctx.sessionPersistence.list()
        if (disposed) return
        const listed = new Set<string>()
        const revisions = new Map<string, string>()
        for (const snapshot of snapshots) {
          const sessionId = String(snapshot.header.id)
          listed.add(sessionId)
          revisions.set(sessionId, snapshot.revision)
        }
        const removed = new Set<string>()
        for (const sessionId of missingViewedSessionIds(db, listed)) {
          if (disposed) return
          const id = SessionId(sessionId)
          if (ctx.sessions.get(id) !== undefined) continue
          let snapshot
          try {
            snapshot = await ctx.sessionPersistence.stat(id)
          } catch {
            // stat 抛错说明会话存在但当前无法读取（例如损坏或版本不支持），保留查看记录。
            continue
          }
          if (disposed) return
          if (snapshot === undefined) removed.add(sessionId)
        }
        removedSessionIds = removed
        listedRevisions = revisions
      } catch (error) {
        if (disposed) return
        console.error('human-tokens: 检查已删除会话失败，跳过对应清理', error)
      }
      if (disposed) return
      prune(db, at, removedSessionIds)
      produced.prune(at, removedSessionIds, listedRevisions)
      seenRuns.prune(at)
    } catch (error) {
      if (!disposed) console.error('human-tokens: 清理失败', error)
    } finally {
      pruning = false
    }
  }
  void runPrune()
  ctx.effect(() => {
    const timer = setInterval(() => {
      void runPrune()
    }, PRUNE_INTERVAL_MS)
    return () => {
      clearInterval(timer)
    }
  }, 'human-tokens: prune')
}
