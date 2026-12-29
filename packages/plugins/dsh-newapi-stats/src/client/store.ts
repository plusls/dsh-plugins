/** 插件级 New API 快照 store：所有会话的统计栏共用一份数据和同一个轮询。 */

import {
  CHANNEL_QUOTAS_REQUEST_PATH,
  SNAPSHOT_REQUEST_PATH,
  type ChannelQuotasState,
  type NewApiSnapshot,
} from '../shared.ts'
import { errorMessageOf, parseChannelQuotas, parseSnapshot } from './parse.ts'

export const REFRESH_INTERVAL_MS = 60_000

function localTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return typeof zone === 'string' && zone !== '' ? zone : 'UTC'
  } catch {
    return 'UTC'
  }
}

/** 浏览器时区随请求发给 Host，让按日分桶与用户本地日期一致。 */
export const LOCAL_TIME_ZONE = localTimeZone()

function localLanguage(): string {
  if (typeof navigator === 'undefined' || navigator.language === '') return 'en'
  return navigator.language
}

/** 浏览器语言随渠道订阅读取发给 Host，用于选择上游多语言窗口名称。 */
const LOCAL_LANGUAGE = localLanguage()

export type ViewState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly snapshot: NewApiSnapshot; readonly error: string | null }
  | { readonly kind: 'error'; readonly message: string }

export interface StoreSnapshot {
  readonly state: ViewState
  readonly busy: boolean
  readonly channelQuotas: ChannelQuotasStateView
}

export type ChannelQuotasStateView =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly state: ChannelQuotasState }
  | { readonly kind: 'error'; readonly message: string }

type Listener = () => void

export interface SnapshotStore {
  getSnapshot: () => StoreSnapshot
  subscribe: (listener: Listener) => () => void
  refresh: (fresh?: boolean) => void
  /** 弹层打开或手动刷新时读取渠道订阅余量。 */
  loadChannelQuotas: () => void
  /** 清空旧站点或旧账户的快照，等待下一次刷新。 */
  reset: () => void
  start: () => () => void
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function requestUrl(fresh: boolean): string {
  const query = (fresh ? 'refresh=1&' : '') + 'tz=' + encodeURIComponent(LOCAL_TIME_ZONE)
  return SNAPSHOT_REQUEST_PATH + '?' + query
}

export function createStore(): SnapshotStore {
  let snapshot: StoreSnapshot = {
    state: { kind: 'loading' },
    busy: false,
    channelQuotas: { kind: 'idle' },
  }
  const listeners = new Set<Listener>()
  let sequence = 0
  let channelSequence = 0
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
      const response = await fetch(requestUrl(fresh), {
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
        throw new Error(errorMessageOf(payload) ?? 'HTTP ' + String(response.status))
      }
      const parsed = parseSnapshot(payload)
      lastLoadedAt = Date.now()
      if (current !== sequence) return
      publish({ ...snapshot, state: { kind: 'ready', snapshot: parsed, error: null }, busy: false })
    } catch (error) {
      if (current !== sequence) return
      const previous = snapshot.state
      const message = messageOf(error)
      if (previous.kind === 'ready') {
        publish({ ...snapshot, state: { ...previous, error: message }, busy: false })
      } else {
        publish({ ...snapshot, state: { kind: 'error', message }, busy: false })
      }
    }
  }

  const loadChannelQuotas = async (): Promise<void> => {
    const current = ++channelSequence
    publish({ ...snapshot, channelQuotas: { kind: 'loading' } })
    try {
      const response = await fetch(
        CHANNEL_QUOTAS_REQUEST_PATH + '?lang=' + encodeURIComponent(LOCAL_LANGUAGE),
        {
          method: 'GET',
          headers: { accept: 'application/json' },
          cache: 'no-store',
        },
      )
      let payload: unknown
      try {
        payload = await response.json()
      } catch {
        throw new Error('HTTP ' + String(response.status))
      }
      if (!response.ok) {
        throw new Error(errorMessageOf(payload) ?? 'HTTP ' + String(response.status))
      }
      const parsed = parseChannelQuotas(payload)
      if (current !== channelSequence) return
      publish({ ...snapshot, channelQuotas: { kind: 'ready', state: parsed } })
    } catch (error) {
      if (current !== channelSequence) return
      publish({ ...snapshot, channelQuotas: { kind: 'error', message: messageOf(error) } })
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

  const reset = (): void => {
    sequence += 1
    channelSequence += 1
    lastLoadedAt = 0
    publish({
      state: { kind: 'loading' },
      busy: false,
      channelQuotas: { kind: 'idle' },
    })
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
    loadChannelQuotas: () => {
      void loadChannelQuotas()
    },
    reset,
    start,
  }
}

export const store = createStore()
