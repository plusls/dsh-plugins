/** Hub Session 状态共享 store：按 sessionId 合并请求、共享结果并响应 SSE 精确通知。 */

import { useCallback, useSyncExternalStore } from 'react'
import {
  fetchHubSession,
  HUB_SESSION_CHANGED_EVENT,
  HUB_SESSION_REFRESH_EVENT,
  HubHttpError,
  setHubSessionStateObserver,
  type HubSessionState,
} from './api.ts'
import { errorText } from '../shared/error-text.ts'

export interface HubSessionSnapshot {
  readonly session: HubSessionState | undefined
  readonly error: string | undefined
  readonly errorStatus: number | undefined
  readonly loading: boolean
}

export interface HubSessionStateView {
  readonly session: HubSessionState | undefined
  readonly setSession: (session: HubSessionState) => void
  readonly error: string | undefined
  readonly setError: (error: string | undefined) => void
  readonly errorStatus: number | undefined
  readonly loading: boolean
  readonly refresh: () => Promise<void>
}

const INITIAL_SNAPSHOT: HubSessionSnapshot = {
  session: undefined,
  error: undefined,
  errorStatus: undefined,
  loading: true,
}

const DISABLED_SNAPSHOT: HubSessionSnapshot = {
  session: undefined,
  error: undefined,
  errorStatus: undefined,
  loading: false,
}

interface SessionEntry {
  snapshot: HubSessionSnapshot
  readonly listeners: Set<() => void>
  started: boolean
  inFlight: Promise<void> | undefined
  rerun: boolean
  generation: number
  controller: AbortController | undefined
}

const entries = new Map<string, SessionEntry>()
let windowListenersInstalled = false
setHubSessionStateObserver(writeHubSessionState)

function notify(entry: SessionEntry): void {
  for (const listener of entry.listeners) listener()
}

function getOrCreateEntry(sessionId: string): SessionEntry {
  const existing = entries.get(sessionId)
  if (existing !== undefined) return existing
  const entry: SessionEntry = {
    snapshot: INITIAL_SNAPSHOT,
    listeners: new Set(),
    started: false,
    inFlight: undefined,
    rerun: false,
    generation: 0,
    controller: undefined,
  }
  entries.set(sessionId, entry)
  return entry
}

function installWindowListeners(): void {
  if (windowListenersInstalled || typeof window === 'undefined') return
  windowListenersInstalled = true
  window.addEventListener(HUB_SESSION_CHANGED_EVENT, (event) => {
    if (!('detail' in event)) return
    const detail: unknown = event.detail
    if (typeof detail !== 'object' || detail === null) return
    const sessionId = Reflect.get(detail, 'sessionId')
    if (typeof sessionId === 'string') notifyHubSessionChanged(sessionId)
  })
  window.addEventListener(HUB_SESSION_REFRESH_EVENT, () => {
    notifyHubEventsOpened()
  })
}

export function getHubSessionStateSnapshot(sessionId: string): HubSessionSnapshot {
  return entries.get(sessionId)?.snapshot ?? INITIAL_SNAPSHOT
}

export function subscribeHubSessionState(sessionId: string, listener: () => void): () => void {
  installWindowListeners()
  const entry = getOrCreateEntry(sessionId)
  entry.listeners.add(listener)
  if (!entry.started) {
    entry.started = true
    void refreshHubSessionState(sessionId)
  }
  return () => {
    entry.listeners.delete(listener)
    if (entry.listeners.size > 0) return
    entry.controller?.abort()
    if (entries.get(sessionId) === entry) entries.delete(sessionId)
  }
}

export function writeHubSessionState(sessionId: string, session: HubSessionState): void {
  const entry = entries.get(sessionId)
  if (entry === undefined) return
  entry.generation += 1
  entry.snapshot = { session, error: undefined, errorStatus: undefined, loading: false }
  notify(entry)
}

export function setHubSessionError(sessionId: string, error: string | undefined): void {
  const entry = entries.get(sessionId)
  if (entry === undefined) return
  entry.snapshot = { ...entry.snapshot, error, errorStatus: undefined }
  notify(entry)
}

export function refreshHubSessionState(sessionId: string): Promise<void> {
  const entry = entries.get(sessionId)
  if (entry === undefined) return Promise.resolve()
  if (entry.inFlight !== undefined) {
    entry.rerun = true
    return entry.inFlight
  }
  const controller = new AbortController()
  entry.controller = controller
  const generation = ++entry.generation
  entry.snapshot = { ...entry.snapshot, loading: true }
  notify(entry)
  let run: Promise<void>
  run = fetchHubSession(sessionId, controller.signal)
    .then(
      (session) => {
        if (entries.get(sessionId) !== entry || entry.generation !== generation) return
        entry.snapshot = { session, error: undefined, errorStatus: undefined, loading: false }
        notify(entry)
      },
      (caught: unknown) => {
        if (
          controller.signal.aborted ||
          entries.get(sessionId) !== entry ||
          entry.generation !== generation
        )
          return
        const errorStatus = caught instanceof HubHttpError ? caught.status : undefined
        entry.snapshot = {
          ...entry.snapshot,
          error: errorText(caught),
          errorStatus,
          loading: false,
        }
        notify(entry)
      },
    )
    .finally(() => {
      if (entry.inFlight === run) entry.inFlight = undefined
      if (entry.controller === controller) entry.controller = undefined
      if (entries.get(sessionId) === entry && entry.rerun) {
        entry.rerun = false
        void refreshHubSessionState(sessionId)
      }
    })
  entry.inFlight = run
  return run
}

/** SSE 精确通知：刷新仍被订阅的 sessionId；未订阅的会话不保留缓存。 */
export function notifyHubSessionChanged(sessionId: string): void {
  if (!entries.has(sessionId)) return
  void refreshHubSessionState(sessionId)
}

/** SSE 重连 open：合并刷新当前所有活跃订阅的会话。 */
export function notifyHubEventsOpened(): void {
  for (const sessionId of entries.keys()) void refreshHubSessionState(sessionId)
}

export function useHubSessionState(sessionId: string, enabled = true): HubSessionStateView {
  const subscribe = useCallback(
    (listener: () => void) => (enabled ? subscribeHubSessionState(sessionId, listener) : () => {}),
    [enabled, sessionId],
  )
  const getSnapshot = useCallback(
    () => (enabled ? getHubSessionStateSnapshot(sessionId) : DISABLED_SNAPSHOT),
    [enabled, sessionId],
  )
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const setSession = useCallback(
    (next: HubSessionState): void => {
      writeHubSessionState(sessionId, next)
    },
    [sessionId],
  )
  const setError = useCallback(
    (error: string | undefined): void => {
      setHubSessionError(sessionId, error)
    },
    [sessionId],
  )
  const refresh = useCallback(async (): Promise<void> => {
    if (enabled) await refreshHubSessionState(sessionId)
  }, [enabled, sessionId])
  return {
    session: snapshot.session,
    setSession,
    error: snapshot.error,
    setError,
    errorStatus: snapshot.errorStatus,
    loading: snapshot.loading,
    refresh,
  }
}
