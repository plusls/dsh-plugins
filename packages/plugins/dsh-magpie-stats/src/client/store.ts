/** 插件级 magpie 快照 store：所有会话的统计栏共用一份数据和同一个轮询。 */

import { SNAPSHOT_REQUEST_PATH, type MagpieSnapshot } from '../shared.ts'
import { parseSnapshot } from './parse.ts'

export const REFRESH_INTERVAL_MS = 60_000

export type ViewState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly snapshot: MagpieSnapshot; readonly error: string | null }
  | { readonly kind: 'error'; readonly message: string }

export interface StoreSnapshot {
  readonly state: ViewState
  readonly busy: boolean
}

type Listener = () => void

export interface SnapshotStore {
  getSnapshot: () => StoreSnapshot
  subscribe: (listener: Listener) => () => void
  refresh: (fresh?: boolean) => void
  start: () => () => void
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function createStore(): SnapshotStore {
  let snapshot: StoreSnapshot = { state: { kind: 'loading' }, busy: false }
  const listeners = new Set<Listener>()
  let sequence = 0
  let timer: ReturnType<typeof globalThis.setInterval> | undefined
  let lastLoadedAt = 0
  let removeVisibility: (() => void) | undefined

  const publish = (next: StoreSnapshot): void => {
    snapshot = next
    for (const listener of listeners) listener()
  }

  const load = async (fresh: boolean): Promise<void> => {
    const current = ++sequence
    publish({ ...snapshot, busy: true })
    try {
      const url = fresh ? SNAPSHOT_REQUEST_PATH + '?refresh=1' : SNAPSHOT_REQUEST_PATH
      const response = await fetch(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        cache: 'no-store',
      })
      let payload: unknown
      try {
        payload = await response.json()
      } catch {
        throw new Error('HTTP ' + String(response.status))
      }
      if (!response.ok) {
        const message =
          typeof payload === 'object' &&
          payload !== null &&
          'error' in payload &&
          typeof payload.error === 'string'
            ? payload.error
            : 'HTTP ' + String(response.status)
        throw new Error(message)
      }
      const parsed = parseSnapshot(payload)
      lastLoadedAt = Date.now()
      if (current !== sequence) return
      publish({ state: { kind: 'ready', snapshot: parsed, error: null }, busy: false })
    } catch (error) {
      if (current !== sequence) return
      const previous = snapshot.state
      const message = messageOf(error)
      if (previous.kind === 'ready') {
        publish({ state: { ...previous, error: message }, busy: false })
      } else {
        publish({ state: { kind: 'error', message }, busy: false })
      }
    }
  }

  const start = (): (() => void) => {
    void load(false)
    const tick = (): void => {
      if (globalThis.document.visibilityState === 'hidden') return
      if (!snapshot.busy) void load(false)
    }
    timer = globalThis.setInterval(tick, REFRESH_INTERVAL_MS)
    const onVisibility = (): void => {
      if (globalThis.document.visibilityState !== 'visible') return
      if (Date.now() - lastLoadedAt >= REFRESH_INTERVAL_MS && !snapshot.busy) void load(false)
    }
    globalThis.document.addEventListener('visibilitychange', onVisibility)
    removeVisibility = () => {
      globalThis.document.removeEventListener('visibilitychange', onVisibility)
    }
    return () => {
      sequence++
      if (timer !== undefined) globalThis.clearInterval(timer)
      removeVisibility?.()
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    refresh: (fresh = false) => {
      void load(fresh)
    },
    start,
  }
}

export const store = createStore()
