/** 已存储 Hub Session 的一致读取：live 会话先执行持久化屏障再读取。 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ReadonlySessionData } from '@deepseek-ai/dsh-session-data'

export interface StoredHubSession {
  readonly data: ReadonlySessionData
  readonly events: readonly SessionEvent[]
}

export async function readStoredSession(
  ctx: Context,
  id: SessionId,
  signal?: AbortSignal,
): Promise<StoredHubSession> {
  const live = ctx.sessions.get(id)
  if (live !== undefined) await ctx.sessions.flush(live)
  const data = await ctx.sessionData.open(id, {
    mode: 'read',
    ...signal === undefined ? {} : { signal },
  })
  return { data, events: await data.readEvents() }
}
