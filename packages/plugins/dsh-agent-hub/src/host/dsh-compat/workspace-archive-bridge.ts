/** WorkspaceRegistry 归档/恢复包装：把原生入口接入 session_group 级联语义。 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { WorkspaceRegistryLike } from '../ambient.ts'
import { methodOf, replaceInstanceMethod } from '../../shared/prototype-method.ts'

export interface ArchiveSessionOptionsLike {
  readonly stopActivity?: boolean
}

export interface WorkspaceArchiveBridgeHooks {
  archive: (
    sessionId: SessionId,
    options: ArchiveSessionOptionsLike,
    direct: () => Promise<void>,
  ) => Promise<void>
  unarchive: (sessionId: SessionId, direct: () => Promise<void>) => Promise<void>
  archiveAll?: (
    workspaceId: string,
    direct: (workspaceId: string) => Promise<readonly SessionId[] | undefined>,
  ) => Promise<readonly SessionId[] | undefined>
}

export interface WorkspaceArchiveBridge {
  archiveSessionDirect: (sessionId: SessionId, options?: ArchiveSessionOptionsLike) => Promise<void>
  unarchiveSessionDirect: (sessionId: SessionId) => Promise<void>
  restore: () => void
}

function isArchiveMethod(value: unknown): value is WorkspaceRegistryLike['archiveSession'] {
  return typeof value === 'function'
}

function isUnarchiveMethod(value: unknown): value is WorkspaceRegistryLike['unarchiveSession'] {
  return typeof value === 'function'
}

type ArchiveAllMethod = NonNullable<WorkspaceRegistryLike['archiveAllSessions']>

function isArchiveAllMethod(value: unknown): value is ArchiveAllMethod {
  return typeof value === 'function'
}

export function installWorkspaceArchiveBridge(
  registry: WorkspaceRegistryLike,
  hooks: WorkspaceArchiveBridgeHooks,
): WorkspaceArchiveBridge {
  const originalArchive = methodOf(registry, 'archiveSession')
  const originalUnarchive = methodOf(registry, 'unarchiveSession')
  const originalArchiveAll = methodOf(registry, 'archiveAllSessions')
  if (!isArchiveMethod(originalArchive) || !isUnarchiveMethod(originalUnarchive)) {
    throw new Error('workspaceRegistry archive methods are unavailable')
  }
  const archiveMethod = originalArchive
  const unarchiveMethod = originalUnarchive
  const archiveAllMethod = isArchiveAllMethod(originalArchiveAll) ? originalArchiveAll : undefined
  const directArchiveAll = async (
    workspaceId: string,
  ): Promise<readonly SessionId[] | undefined> => {
    if (archiveAllMethod === undefined) return undefined
    return await archiveAllMethod.call(registry, brandString<WorkspaceId>(workspaceId))
  }
  const directArchive = async (
    sessionId: SessionId,
    options?: ArchiveSessionOptionsLike,
  ): Promise<void> => {
    await archiveMethod.call(
      registry,
      sessionId,
      options === undefined ? undefined : { ...options },
    )
  }
  const directUnarchive = async (sessionId: SessionId): Promise<void> => {
    await unarchiveMethod.call(registry, sessionId)
  }
  const wrappedArchive: WorkspaceRegistryLike['archiveSession'] = async function (
    sessionId,
    options,
  ) {
    await hooks.archive(
      sessionId,
      options === undefined ? {} : { ...options },
      async () => await directArchive(sessionId, options),
    )
  }
  const wrappedUnarchive: WorkspaceRegistryLike['unarchiveSession'] = async function (sessionId) {
    await hooks.unarchive(sessionId, async () => await directUnarchive(sessionId))
  }
  const restoreArchive = replaceInstanceMethod(registry, 'archiveSession', wrappedArchive)
  const restoreUnarchive = replaceInstanceMethod(registry, 'unarchiveSession', wrappedUnarchive)
  let restoreArchiveAll: (() => void) | undefined
  if (archiveAllMethod !== undefined && hooks.archiveAll !== undefined) {
    const wrappedArchiveAll: ArchiveAllMethod = async function (workspaceId) {
      return await hooks.archiveAll!(String(workspaceId), directArchiveAll)
    }
    restoreArchiveAll = replaceInstanceMethod(registry, 'archiveAllSessions', wrappedArchiveAll)
  }
  return {
    archiveSessionDirect: directArchive,
    unarchiveSessionDirect: directUnarchive,
    restore: () => {
      restoreArchiveAll?.()
      restoreUnarchive()
      restoreArchive()
    },
  }
}
