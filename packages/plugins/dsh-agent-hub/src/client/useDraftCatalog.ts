/** 草稿 adapter 目录共享缓存：同一会话、同一目标与运行配置只查询一次 describeCatalog。 */

import { useEffect, useState } from 'react'
import type { HarnessCatalogInfo } from '../shared/contract.ts'
import type { HubDraftSessionView } from './api.ts'
import { fetchHubDraftCatalog } from './api.ts'
import { subscribeHubStateSnapshot } from './hub-data.ts'
import { errorText } from '../shared/error-text.ts'

export interface DraftCatalogSnapshot {
  readonly info: HarnessCatalogInfo | undefined
  readonly loading: boolean
  readonly error: string | undefined
}

interface CacheEntry {
  readonly key: string
  readonly promise: Promise<void>
  info: HarnessCatalogInfo | undefined
  error: string | undefined
}

const cache = new Map<string, CacheEntry>()

function keyOf(sessionId: string, draft: HubDraftSessionView | undefined): string {
  if (draft?.runtime.kind !== 'adapter') return ''
  const target =
    draft.target.kind === 'new-checkout'
      ? 'new:' + draft.target.workspaceId
      : 'checkout:' + draft.target.checkoutId
  return [
    sessionId,
    draft.runtime.adapterId,
    target,
    draft.config?.model ?? '',
    draft.config?.reasoningEffort ?? '',
    draft.config?.mode ?? '',
    JSON.stringify(draft.config?.providerOptions ?? {}),
  ].join('|')
}

function ensureEntry(sessionId: string, key: string): CacheEntry {
  const existing = cache.get(sessionId)
  if (existing !== undefined && existing.key === key) return existing
  const entry = {
    key,
    info: undefined,
    error: undefined,
    promise: Promise.resolve(),
  } as CacheEntry & { promise: Promise<void> }
  entry.promise = fetchHubDraftCatalog(sessionId).then(
    (info) => {
      entry.info = info
      entry.error = undefined
    },
    (caught: unknown) => {
      entry.error = errorText(caught)
    },
  )
  cache.set(sessionId, entry)
  return entry
}

export function useDraftCatalog(
  sessionId: string,
  draft: HubDraftSessionView | undefined,
): DraftCatalogSnapshot {
  const key = keyOf(sessionId, draft)
  const [, setVersion] = useState(0)
  const entry = key === '' ? undefined : ensureEntry(sessionId, key)
  useEffect(() => {
    if (entry === undefined) {
      cache.delete(sessionId)
      return undefined
    }
    let active = true
    void entry.promise.then(() => {
      if (active) setVersion((value) => value + 1)
    })
    return () => {
      active = false
      if (cache.get(sessionId) === entry) cache.delete(sessionId)
    }
  }, [entry, sessionId])
  useEffect(
    () =>
      subscribeHubStateSnapshot(() => {
        const current = cache.get(sessionId)
        if (current !== undefined && current.error !== undefined) {
          cache.delete(sessionId)
          setVersion((value) => value + 1)
        }
      }),
    [sessionId],
  )
  if (entry === undefined) return { info: undefined, loading: false, error: undefined }
  return {
    info: entry.info,
    loading: entry.info === undefined && entry.error === undefined,
    error: entry.error,
  }
}
