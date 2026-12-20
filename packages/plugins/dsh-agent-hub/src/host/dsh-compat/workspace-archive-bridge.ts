/** WorkspaceRegistry.archiveSession 包装：把 Checkout 首会话的归档请求重定向为 Checkout 归档语义。 */

import type { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceRegistryLike } from '../ambient.ts'
import { methodOf, replaceInstanceMethod } from '../../shared/prototype-method.ts'

export interface ArchiveSessionOptionsLike {
  readonly stopActivity?: boolean
}

export interface WorkspaceArchiveBridgeHooks {
  /** 返回要重定向的 Checkout id；非首会话、已归档 Checkout 或已归档 Session 返回 undefined。 */
  firstSessionCheckout: (sessionId: string) => string | undefined
  /** 以 Checkout 归档语义处理首会话归档；活跃且未要求停止时应抛 WorkspaceActiveSessionError。 */
  archiveFirstSession: (sessionId: SessionId, options: ArchiveSessionOptionsLike) => Promise<void>
}

export interface WorkspaceArchiveBridge {
  archiveSessionDirect: (sessionId: SessionId, options?: ArchiveSessionOptionsLike) => Promise<void>
  restore: () => void
}

const directArchives = new WeakMap<WorkspaceRegistryLike, WorkspaceArchiveBridge['archiveSessionDirect']>()

/** 绕过首会话归档桥直接调用底层 archiveSession；Checkout 串行归档自身不能再次进入桥。 */
export async function archiveSessionDirect(
  registry: WorkspaceRegistryLike | undefined,
  sessionId: SessionId,
  options?: ArchiveSessionOptionsLike,
): Promise<void> {
  if (registry === undefined) throw new Error('workspace registry is unavailable; cannot archive session')
  const direct = directArchives.get(registry)
  if (direct !== undefined) return await direct(sessionId, options)
  await registry.archiveSession(sessionId, options === undefined ? undefined : { ...options })
}

function isArchiveMethod(value: unknown): value is WorkspaceRegistryLike['archiveSession'] {
  return typeof value === 'function'
}

export function installWorkspaceArchiveBridge(
  registry: WorkspaceRegistryLike,
  hooks: WorkspaceArchiveBridgeHooks,
): WorkspaceArchiveBridge {
  const original = methodOf(registry, 'archiveSession')
  if (!isArchiveMethod(original)) throw new Error('workspaceRegistry.archiveSession is not a method')
  const originalArchive = original
  const activeFirstSessions = new Set<string>()
  const direct = async (sessionId: SessionId, options?: ArchiveSessionOptionsLike): Promise<void> => {
    await originalArchive.call(registry, sessionId, options === undefined ? undefined : { ...options })
  }
  const wrapped: WorkspaceRegistryLike['archiveSession'] = async function (sessionId, options) {
    const key = String(sessionId)
    if (activeFirstSessions.has(key) || registry.archivedSessionIds.includes(sessionId)) {
      return await direct(sessionId, options)
    }
    const checkoutId = hooks.firstSessionCheckout(key)
    if (checkoutId === undefined) return await direct(sessionId, options)
    activeFirstSessions.add(key)
    try {
      await hooks.archiveFirstSession(sessionId, options ?? {})
    } finally {
      activeFirstSessions.delete(key)
    }
  }
  const restore = replaceInstanceMethod(registry, 'archiveSession', wrapped)
  directArchives.set(registry, direct)
  return {
    archiveSessionDirect: direct,
    restore: () => {
      restore()
      if (directArchives.get(registry) === direct) directArchives.delete(registry)
    },
  }
}
