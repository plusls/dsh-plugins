/** Hub 客户端共享状态：HubState 订阅、草稿、adapter 会话识别与主视图会话选择。 */

import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  fetchHubState,
  HUB_STATE_CHANGED_EVENT,
  subscribeHubEvents,
  type HubDraftSessionView,
  type HubState,
} from './api.ts'
import { errorText } from '../shared/error-text.ts'

export interface HubDataState {
  readonly sessions: SessionListState
  readonly sessionStatuses: SessionStatusSnapshot
  readonly archivedSessionIds: ReadonlySet<string>
  readonly hub: HubState | undefined
  readonly error: string | undefined
  readonly loading: boolean
  readonly refresh: () => void
}

export interface HubSessionAdapterInfo {
  readonly adapterType: string
  readonly adapterId: string
  readonly adapterLabel: string
}

export function hubSessionAdapter(
  hub: HubState | undefined,
  sessionId: string,
): HubSessionAdapterInfo | undefined {
  if (hub === undefined) return undefined
  const entry = hub.sessionAdapters.find((candidate) => candidate.sessionId === sessionId)
  if (entry === undefined) return undefined
  const adapter = hub.adapters.find((candidate) => candidate.id === entry.adapterId)
  return {
    adapterType: entry.adapterType,
    adapterId: entry.adapterId,
    adapterLabel: adapter?.displayName ?? entry.adapterId,
  }
}

export function isHubAdapterSession(hub: HubState | undefined, sessionId: string): boolean {
  if (hub === undefined) return false
  return (
    hub.sessionAdapters.some((candidate) => candidate.sessionId === sessionId) ||
    hub.agents.some((agent) => agent.sessionId === sessionId)
  )
}

export function hubSessionCold(hub: HubState | undefined, sessionId: string): boolean {
  if (
    hub === undefined ||
    !hub.sessionAdapters.some((candidate) => candidate.sessionId === sessionId)
  )
    return false
  return !hub.agents.some((agent) => agent.sessionId === sessionId)
}

interface HubStateSnapshot {
  readonly hub: HubState | undefined
  readonly error: string | undefined
  readonly loading: boolean
}

let hubSnapshot: HubStateSnapshot = { hub: undefined, error: undefined, loading: false }
const hubSnapshotListeners = new Set<() => void>()
let hubFetchInFlight: Promise<void> | undefined
let hubFetchTimer: ReturnType<typeof setTimeout> | undefined
let hubFetchRerun = false
let hubFetchController: AbortController | undefined
let hubFetchGeneration = 0

function publishHubSnapshot(next: HubStateSnapshot): void {
  hubSnapshot = next
  for (const listener of hubSnapshotListeners) listener()
}

function getHubStateSnapshot(): HubStateSnapshot {
  return hubSnapshot
}

function subscribeHubState(listener: () => void): () => void {
  hubSnapshotListeners.add(listener)
  return () => {
    hubSnapshotListeners.delete(listener)
  }
}

export function currentHubState(): HubState | undefined {
  return hubSnapshot.hub
}

export function subscribeHubStateSnapshot(listener: () => void): () => void {
  return subscribeHubState(listener)
}

export function useHubStateSnapshot(): HubState | undefined {
  return useSyncExternalStore(
    subscribeHubState,
    () => hubSnapshot.hub,
    () => undefined,
  )
}

export function availableAdapters(
  hub: HubState | undefined,
): readonly import('./api.ts').HubAdapterView[] {
  return (hub?.adapters ?? []).filter((adapter) => adapter.status.available)
}

export function draftOfSession(
  hub: HubState | undefined,
  sessionId: string,
): HubDraftSessionView | undefined {
  return hub?.drafts.find((draft) => draft.sessionId === sessionId)
}

export function draftRuntimeIsAdapter(hub: HubState | undefined, sessionId: string): boolean {
  return draftOfSession(hub, sessionId)?.runtime.kind === 'adapter'
}

/** 草稿配置或运行时变更成功后立即同步本地草稿快照，避免菜单与提交使用旧配置。 */
export function applyHubDraftView(view: HubDraftSessionView): void {
  const hub = hubSnapshot.hub
  if (hub === undefined) return
  const drafts = hub.drafts.map((draft) => (draft.sessionId === view.sessionId ? view : draft))
  publishHubSnapshot({ ...hubSnapshot, hub: { ...hub, drafts } })
}

function scheduleHubStateRefresh(delayMs: number): void {
  if (hubFetchTimer !== undefined) return
  hubFetchTimer = setTimeout(() => {
    hubFetchTimer = undefined
    void fetchHubStateNow()
  }, delayMs)
}

function fetchHubStateNow(): Promise<void> {
  if (hubFetchInFlight !== undefined) {
    hubFetchRerun = true
    return hubFetchInFlight
  }
  const generation = ++hubFetchGeneration
  const controller = new AbortController()
  hubFetchController = controller
  publishHubSnapshot({ ...hubSnapshot, loading: true })
  const run = fetchHubState(controller.signal)
    .then(
      (hub) => {
        if (hubFetchGeneration !== generation) return
        publishHubSnapshot({ hub, error: undefined, loading: false })
      },
      (caught: unknown) => {
        if (controller.signal.aborted || hubFetchGeneration !== generation) return
        publishHubSnapshot({ ...hubSnapshot, error: errorText(caught), loading: false })
      },
    )
    .finally(() => {
      if (hubFetchGeneration !== generation) return
      if (hubFetchController === controller) hubFetchController = undefined
      if (hubFetchInFlight === run) hubFetchInFlight = undefined
      if (hubFetchRerun) {
        hubFetchRerun = false
        scheduleHubStateRefresh(0)
      }
    })
  hubFetchInFlight = run
  return run
}

function onFocusOrOnline(): void {
  scheduleHubStateRefresh(0)
}
function onVisibilityChange(): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible')
    scheduleHubStateRefresh(0)
}
function onHubStateChanged(): void {
  scheduleHubStateRefresh(60)
}

export function installHubStateSync(): () => void {
  window.addEventListener(HUB_STATE_CHANGED_EVENT, onHubStateChanged)
  window.addEventListener('focus', onFocusOrOnline)
  window.addEventListener('online', onFocusOrOnline)
  document.addEventListener('visibilitychange', onVisibilityChange)
  const closeEvents = subscribeHubEvents()
  scheduleHubStateRefresh(0)
  return () => {
    window.removeEventListener(HUB_STATE_CHANGED_EVENT, onHubStateChanged)
    window.removeEventListener('focus', onFocusOrOnline)
    window.removeEventListener('online', onFocusOrOnline)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    closeEvents()
    if (hubFetchTimer !== undefined) {
      clearTimeout(hubFetchTimer)
      hubFetchTimer = undefined
    }
    hubFetchGeneration += 1
    hubFetchController?.abort()
    hubFetchController = undefined
    hubFetchInFlight = undefined
    hubFetchRerun = false
    if (hubSnapshot.loading) publishHubSnapshot({ ...hubSnapshot, loading: false })
  }
}

export function useHubData(
  sessions: SessionListState,
  workspaces: WorkspaceSnapshot,
  sessionStatuses: SessionStatusSnapshot,
): HubDataState {
  const state = useSyncExternalStore(subscribeHubState, getHubStateSnapshot, getHubStateSnapshot)
  const archivedSessionIds = useMemo(
    () => new Set<string>(workspaces.archivedSessionIds),
    [workspaces.archivedSessionIds],
  )
  useEffect(() => {
    if (getHubStateSnapshot().hub === undefined) scheduleHubStateRefresh(0)
  }, [])
  return {
    sessions,
    sessionStatuses,
    archivedSessionIds,
    hub: state.hub,
    error: state.error,
    loading: state.loading,
    refresh: () => {
      scheduleHubStateRefresh(0)
    },
  }
}

export function mainViewSessionIds(state: SessionListState): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const [id, row] of Object.entries(state.byId)) {
    if ((row.retainedBy.mainView ?? 0) > 0) ids.add(id)
  }
  return ids
}

function projectedString(values: object | undefined, key: string): string | undefined {
  if (values === undefined) return undefined
  const value: unknown = Reflect.get(values, key)
  return typeof value === 'string' ? value : undefined
}

/** 会话当前目录：workingDirectory 投影优先，其次 header cwd。 */
export function sessionDirectoryOf(state: SessionListState, sessionId: string): string | undefined {
  const id = brandString<SessionId>(sessionId)
  return (
    projectedString(state.projectionsBySession[id]?.values, 'workingDirectory') ??
    projectedString(state.byId[id]?.projectionValues, 'workingDirectory') ??
    state.byId[id]?.cwd
  )
}
