/** WorkspaceRegistry.archiveSession 包装：把 Checkout 首会话的归档请求重定向为 Checkout 归档语义。 */

import type { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceRegistryLike } from './ambient.ts'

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

function methodOf(registry: WorkspaceRegistryLike, key: 'archiveSession'): unknown {
  let cursor: object | null = registry
  while (cursor !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(cursor, key)
    if (descriptor !== undefined) return descriptor.value
    cursor = Object.getPrototypeOf(cursor)
  }
  return undefined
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
  let bypass = 0
  const direct = async (sessionId: SessionId, options?: ArchiveSessionOptionsLike): Promise<void> => {
    await originalArchive.call(registry, sessionId, options === undefined ? undefined : { ...options })
  }
  const wrapped: WorkspaceRegistryLike['archiveSession'] = async function (sessionId, options) {
    if (bypass > 0 || registry.archivedSessionIds.includes(sessionId)) {
      return await direct(sessionId, options)
    }
    const checkoutId = hooks.firstSessionCheckout(String(sessionId))
    if (checkoutId === undefined) return await direct(sessionId, options)
    bypass += 1
    try {
      await hooks.archiveFirstSession(sessionId, options ?? {})
    } finally {
      bypass -= 1
    }
  }
  registry.archiveSession = wrapped
  return {
    archiveSessionDirect: direct,
    restore() {
      if (registry.archiveSession === wrapped) registry.archiveSession = originalArchive
    },
  }
}
