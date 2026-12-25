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
import { sameSessionOwner } from '../shared/session-owner.ts'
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
const LOCAL_DRAFT_TTL_MS = 10_000
const localDrafts = new Map<
  string,
  { readonly draft: HubDraftSessionView; readonly createdAt: number }
>()

/** 把新建响应返回的草稿合并进已有快照；权威快照包含同 id 草稿后移除本地待确认记录。 */
function mergeLocalDrafts(hub: HubState): HubState {
  const pending: HubDraftSessionView[] = []
  const now = Date.now()
  for (const [sessionId, entry] of localDrafts) {
    if (hub.drafts.some((draft) => draft.sessionId === sessionId)) {
      localDrafts.delete(sessionId)
      continue
    }
    if (now - entry.createdAt > LOCAL_DRAFT_TTL_MS) {
      localDrafts.delete(sessionId)
      continue
    }
    pending.push(entry.draft)
  }
  return pending.length === 0 ? hub : { ...hub, drafts: [...hub.drafts, ...pending] }
}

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
  // 权威快照已包含待确认草稿（rememberHubDraft 会合并）；快照到达后不再回退旧本地记录，避免提交后继续按草稿处理壳会话。
  if (hub === undefined) return localDrafts.get(sessionId)?.draft
  return hub.drafts.find((draft) => draft.sessionId === sessionId)
}

/** 草稿配置或运行时变更成功后立即同步本地草稿快照，避免菜单与提交使用旧配置。 */
export function applyHubDraftView(view: HubDraftSessionView): void {
  const pending = localDrafts.get(view.sessionId)
  if (pending !== undefined) {
    localDrafts.set(view.sessionId, { draft: view, createdAt: pending.createdAt })
  }
  const hub = hubSnapshot.hub
  if (hub === undefined) return
  const drafts = hub.drafts.map((draft) => (draft.sessionId === view.sessionId ? view : draft))
  publishHubSnapshot({ ...hubSnapshot, hub: { ...hub, drafts } })
}

/** 新建草稿成功后立即登记归属，避免打开 Hero 到权威快照到达之间按普通会话处理。 */
export function rememberHubDraft(view: HubDraftSessionView): void {
  const hub = hubSnapshot.hub
  const pending = localDrafts.get(view.sessionId)
  if (pending === undefined) {
    localDrafts.set(view.sessionId, { draft: view, createdAt: Date.now() })
  } else {
    localDrafts.set(view.sessionId, {
      draft: mergeDraftOwner(pending.draft, view),
      createdAt: pending.createdAt,
    })
  }
  if (hub !== undefined) {
    const existing = hub.drafts.find((draft) => draft.sessionId === view.sessionId)
    const drafts =
      existing === undefined
        ? hub.drafts
        : hub.drafts.map((draft) =>
            draft.sessionId === view.sessionId ? mergeDraftOwner(draft, view) : draft,
          )
    publishHubSnapshot({
      ...hubSnapshot,
      hub: mergeLocalDrafts({ ...hub, drafts }),
    })
  }
}

/** 草稿提交成功后删除客户端待确认记录，避免权威快照到达前继续按草稿处理旧壳。 */
export function forgetHubDraft(sessionId: string): void {
  localDrafts.delete(sessionId)
  const hub = hubSnapshot.hub
  if (hub === undefined) return
  const drafts = hub.drafts.filter((draft) => draft.sessionId !== sessionId)
  if (drafts.length === hub.drafts.length) return
  publishHubSnapshot({ ...hubSnapshot, hub: { ...hub, drafts } })
}

/** 会话已开始首轮（不再 blank）时删除其待确认草稿，保留尚未发送的草稿。 */
export function forgetUsedDrafts(
  byId: Readonly<Record<string, { readonly blank?: boolean } | undefined>>,
): void {
  const used = (sessionId: string): boolean => byId[sessionId]?.blank === false
  for (const sessionId of localDrafts.keys()) {
    if (used(sessionId)) localDrafts.delete(sessionId)
  }
  const hub = hubSnapshot.hub
  if (hub === undefined) return
  const drafts = hub.drafts.filter((draft) => !used(draft.sessionId))
  if (drafts.length === hub.drafts.length) return
  publishHubSnapshot({ ...hubSnapshot, hub: { ...hub, drafts } })
}

/** 同一会话的草稿保留已有的运行时与配置，只更新归属。 */
function mergeDraftOwner(
  existing: HubDraftSessionView,
  incoming: HubDraftSessionView,
): HubDraftSessionView {
  return sameSessionOwner(existing.owner, incoming.owner)
    ? existing
    : { ...existing, owner: incoming.owner }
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
        publishHubSnapshot({ hub: mergeLocalDrafts(hub), error: undefined, loading: false })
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
    localDrafts.clear()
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

/** 当前主视图会话：优先返回 blank 会话，匹配 Hero 区域的实际渲染对象。 */
export function mainViewSessionId(state: SessionListState): string | undefined {
  for (const [id, row] of Object.entries(state.byId)) {
    if ((row.retainedBy.mainView ?? 0) > 0 && row.blank) return id
  }
  return [...mainViewSessionIds(state)][0]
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
