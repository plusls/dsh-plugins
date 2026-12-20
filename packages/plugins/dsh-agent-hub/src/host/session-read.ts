/** Hub 会话读取入口：普通读取走 live-first 的 sessionQuery，fork/revert 才打开持久化只读数据。 */

import type { Context } from '@deepseek-ai/cordis'
import {
  SessionLogOffset,
  type SessionEvent,
  type SessionHeader,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import type { ReadonlySessionData } from '@deepseek-ai/dsh-session-data'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'

export interface HubSessionSnapshot {
  readonly header: SessionHeader
  readonly events: readonly SessionEvent[]
}

/**
 * 读取会话的当前事件：live 会话直接读内存快照，冷会话走 sessionQuery 的修订缓存冷读。
 * 冷会话事件可能包含读取时补出的 interrupted turn closer，调用方不得把它当成本次实时中断。
 */
export async function readHubSession(
  ctx: Context,
  id: SessionId,
  signal?: AbortSignal,
): Promise<HubSessionSnapshot> {
  const observation: SessionObservation = await ctx.sessionQuery.observeSession(id, {
    ...(signal === undefined ? {} : { signal }),
    projectionMode: 'none',
  })
  try {
    const events = await observation.data.readEvents(
      SessionLogOffset(0),
      SessionLogOffset(observation.cursor + 1),
    )
    return {
      header: observation.header,
      events,
    }
  } finally {
    observation[Symbol.dispose]()
  }
}

/** 只需要会话头部的读取使用该入口，避免 live 观察为了取 createdAt 而复制完整事件数组。 */
export async function readHubSessionHeader(
  ctx: Context,
  id: SessionId,
  signal?: AbortSignal,
): Promise<SessionHeader> {
  const observation: SessionObservation = await ctx.sessionQuery.observeSession(id, {
    ...(signal === undefined ? {} : { signal }),
    projectionMode: 'none',
  })
  try {
    return observation.header
  } finally {
    observation[Symbol.dispose]()
  }
}

export interface PersistedHubSession {
  readonly data: ReadonlySessionData
  readonly header: SessionHeader
  readonly events: readonly SessionEvent[]
}

/**
 * fork 与 revert 需要可 fork 的持久化只读数据，因此这里显式 flush live 会话后打开存储。
 * 不要把它当作普通读取入口，否则运行中的会话会读到补出的 interrupted turn closer。
 */
export async function readPersistedHubSession(
  ctx: Context,
  id: SessionId,
  signal?: AbortSignal,
): Promise<PersistedHubSession> {
  const live = ctx.sessions.get(id)
  if (live !== undefined) await ctx.sessions.flush(live)
  const data = await ctx.sessionData.open(id, {
    mode: 'read',
    ...(signal === undefined ? {} : { signal }),
  })
  return { data, header: data.header, events: await data.readEvents() }
}
