/** DSH 客户端会话目录等待：Hub 新建或提交的会话可能先于 api-session/added 推送返回。 */

import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

export interface SessionCatalogSource {
  readonly list: {
    readonly getSnapshot: () => Pick<SessionListState, 'byId'>
    readonly subscribe: (listener: () => void) => () => void
  }
  /** 刷新 Host 权威会话列表；老版本客户端没有该方法时退化为等待列表推送。 */
  readonly refresh?: () => Promise<void>
}

export interface SessionCatalogWaitOptions {
  readonly timeoutMs?: number
  /** 页面离开或导航条件失效时返回 false 并停止等待。 */
  readonly isActive?: () => boolean
  /** 插件卸载时取消等待；取消后返回 false。 */
  readonly signal?: AbortSignal
}

const DEFAULT_TIMEOUT_MS = 5000

/** 等待目标 sessionId 进入 DSH 客户端会话列表；超时抛错，取消或页面离开返回 false。 */
export async function waitForSessionListed(
  sessions: SessionCatalogSource,
  sessionId: SessionId,
  options: SessionCatalogWaitOptions = {},
): Promise<boolean> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, isActive, signal } = options
  const listed = (): boolean => sessions.list.getSnapshot().byId[sessionId] !== undefined
  const active = (): boolean => signal?.aborted !== true && (isActive?.() ?? true)
  if (!active()) return false
  if (listed()) return true
  const refresh = sessions.refresh
  return await new Promise<boolean>((resolve, reject) => {
    let settled = false
    let unsubscribe: (() => void) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      unsubscribe?.()
    }
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onAbort = (): void => {
      finish(false)
    }
    timer = setTimeout(() => {
      fail(new Error('session did not appear in session list: ' + sessionId))
    }, timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    unsubscribe = sessions.list.subscribe(() => {
      if (!active()) {
        finish(false)
        return
      }
      if (listed()) finish(true)
    })
    if (!active()) {
      finish(false)
      return
    }
    if (listed()) {
      finish(true)
      return
    }
    if (refresh === undefined) return
    void (async () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (settled || !active() || listed()) break
        try {
          await refresh()
        } catch {
          // 刷新失败时继续等待事件推送，超时后统一报错。
        }
      }
      if (settled) return
      if (!active()) finish(false)
      else if (listed()) finish(true)
    })()
  })
}

/**
 * 提交后仍应继续等待新会话进入目录：用户留在原壳，或脏壳已被归档并让 DSH 清空主视图时继续；
 * 用户主动切到其他主视图会话时停止。
 */
export function stillAwaitingCommittedSession(
  list: Pick<SessionListState, 'byId'>,
  archivedSessionIds: readonly string[],
  draftSessionId: string,
): boolean {
  let hasOtherMainView = false
  for (const [id, row] of Object.entries(list.byId)) {
    if ((row.retainedBy.mainView ?? 0) <= 0) continue
    if (id === draftSessionId) return true
    hasOtherMainView = true
  }
  return !hasOtherMainView && archivedSessionIds.includes(draftSessionId)
}
