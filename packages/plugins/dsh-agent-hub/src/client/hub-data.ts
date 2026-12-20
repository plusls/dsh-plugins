/** Agent Hub Sidebar、Checkout section 与 composer 控件共享的数据订阅、过滤、排序和注意力分组逻辑。 */

import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type {
  SessionListState,
  SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {
  SessionStatus,
  SessionStatusSnapshot,
} from '@deepseek-ai/dsh-client-ui-session-status/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  fetchHubState,
  HUB_STATE_CHANGED_EVENT,
  subscribeHubEvents,
  type HubCheckoutView,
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

/** 从 Hub 状态缓存的 SQLite 会话元数据解析 adapter；未知会话时返回 undefined。 */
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

/** 从 Hub 显式状态判断一个会话是否为外部运行时会话；不检查会话 ID 前缀。 */
export function isHubAdapterSession(hub: HubState | undefined, sessionId: string): boolean {
  if (hub === undefined) return false
  return (
    hub.sessionAdapters.some((candidate) => candidate.sessionId === sessionId) ||
    hub.agents.some((agent) => agent.sessionId === sessionId)
  )
}

/** 外部 Hub 会话没有 live Hub Agent 时是冷会话；Hub 状态尚未加载时不判定为冷。 */
export function hubSessionCold(hub: HubState | undefined, sessionId: string): boolean {
  if (
    hub === undefined ||
    !hub.sessionAdapters.some((candidate) => candidate.sessionId === sessionId)
  )
    return false
  return !hub.agents.some((agent) => agent.sessionId === sessionId)
}

/** 与 DSH client/directories 的 selectSessionDirectory 一致；该工具子路径未发布到模块表，需本地内联。 */
function projectedString(values: object | undefined, key: string): string | undefined {
  if (values === undefined) return undefined
  const value: unknown = Reflect.get(values, key)
  return typeof value === 'string' ? value : undefined
}

function selectSessionDirectory(state: SessionListState, sessionId: SessionId): string | undefined {
  return (
    projectedString(state.projectionsBySession[sessionId]?.values, 'workingDirectory') ??
    projectedString(state.byId[sessionId]?.projectionValues, 'workingDirectory') ??
    state.byId[sessionId]?.cwd
  )
}

interface HubStateSnapshot {
  readonly hub: HubState | undefined
  readonly error: string | undefined
  readonly loading: boolean
}

/**
 * 插件级共享 HubState store：所有组件共享同一个快照与同一条拉取链路。
 * 刷新请求在短窗口内合并；已有请求在途时只登记一次后续重跑，避免并发响应覆盖新状态。
 */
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

/** 当前 Hub 状态快照；供非 React 的客户端座位同步使用。 */
export function currentHubState(): HubState | undefined {
  return hubSnapshot.hub
}

/** 订阅 Hub 状态快照变化；供动态 slot 覆盖的同步使用。 */
export function subscribeHubStateSnapshot(listener: () => void): () => void {
  return subscribeHubState(listener)
}

/** 订阅当前 Hub 状态；时间线自定义渲染器依赖其中的 sessionAdapters 元数据。 */
export function useHubStateSnapshot(): HubState | undefined {
  return useSyncExternalStore(
    subscribeHubState,
    () => hubSnapshot.hub,
    () => undefined,
  )
}

export function checkoutOfSession(
  hub: HubState | undefined,
  sessionId: string,
): HubCheckoutView | undefined {
  return hub?.checkouts.find((checkout) => checkout.sessionIds.includes(sessionId))
}

/** 当前可用的外部运行时列表；没有可用 adapter 时新建入口直接走原生。 */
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

export function workspaceTitleOf(
  hub: HubState | undefined,
  workspaceId: string | undefined,
): string | undefined {
  if (workspaceId === undefined) return undefined
  return hub?.workspaces.find((workspace) => workspace.id === workspaceId)?.title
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

/** 安装全局同步：SSE、同页动作事件、焦点/可见性恢复与网络恢复都触发合并刷新。 */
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

export interface SessionEntryView {
  readonly id: string
  readonly title: string
  readonly cwd: string | undefined
  readonly updatedAt: number
  readonly blank: boolean
  readonly running: boolean
  readonly pendingInteraction: string | undefined
  readonly unread: boolean
  readonly failed: boolean
  readonly current: boolean
  readonly adapterId?: string
  readonly adapterLabel?: string
  readonly cold: boolean
}

/** 当前主视图通过 mainView 引用保留的 Session id；用于选中高亮和 blank 判定。 */
export function mainViewSessionIds(state: SessionListState): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const [id, row] of Object.entries(state.byId)) {
    if ((row.retainedBy.mainView ?? 0) > 0) ids.add(id)
  }
  return ids
}

/** Main view 当前会话：优先返回 blank 会话，匹配 Hero 区域的实际渲染对象。 */
export function mainViewSessionId(state: SessionListState): string | undefined {
  for (const [id, row] of Object.entries(state.byId)) {
    if ((row.retainedBy.mainView ?? 0) > 0 && row.blank) return id
  }
  return [...mainViewSessionIds(state)][0]
}

function excluded(
  summary: SessionSummary,
  archivedSessionIds: ReadonlySet<string>,
  id: string,
): boolean {
  if (summary.origin === 'subagent' || summary.origin === 'side') return true
  return archivedSessionIds.has(id)
}

/** 会话行排序：等待交互优先，其次运行中，最后按最近更新时间倒序。 */
function entryRank(entry: SessionEntryView): number {
  if (entry.pendingInteraction !== undefined) return 0
  return entry.running ? 1 : 2
}

/**
 * 按 checkout.sessionIds 解析可展示的 Session：过滤 subagent/side、归档、
 * 非当前 blank 和快照缺失的 id，并重新排序。
 */
export function sessionEntries(
  sessionIds: readonly string[],
  state: SessionListState,
  archivedSessionIds: ReadonlySet<string>,
  currentSessionIds: ReadonlySet<string>,
  sessionStatuses: ReadonlyMap<string, SessionStatus>,
  hub?: HubState,
): readonly SessionEntryView[] {
  return entriesOf(sessionIds, state, archivedSessionIds, currentSessionIds, sessionStatuses, hub)
}

function entriesOf(
  sessionIds: readonly string[],
  state: SessionListState,
  archivedSessionIds: ReadonlySet<string>,
  currentSessionIds: ReadonlySet<string>,
  sessionStatuses: ReadonlyMap<string, SessionStatus>,
  hub?: HubState,
): readonly SessionEntryView[] {
  const entries: SessionEntryView[] = []
  for (const id of sessionIds) {
    const sessionId = brandString<SessionId>(id)
    const summary = state.byId[sessionId]
    if (summary === undefined) continue
    if (excluded(summary, archivedSessionIds, id)) continue
    const current = currentSessionIds.has(id)
    if (summary.blank && !current) continue
    const status = sessionStatuses.get(id)
    const pendingInteraction = status?.pendingInteraction?.kind
    const running = status?.running ?? summary.running
    const adapter = hubSessionAdapter(hub, id)
    entries.push({
      id,
      title: summary.displayTitle,
      // header.cwd 保留创建时项目根，目录被 workspace-root/change 或 worktree 切换后以工作目录投影为准。
      cwd: selectSessionDirectory(state, sessionId),
      updatedAt: summary.updatedAt,
      blank: summary.blank,
      running,
      pendingInteraction,
      unread: status?.completionUnread === true,
      failed: status?.completionFailed === true,
      current,
      ...(adapter === undefined
        ? {}
        : { adapterId: adapter.adapterId, adapterLabel: adapter.adapterLabel }),
      cold: hubSessionCold(hub, id),
    })
  }
  return entries.toSorted(
    (left, right) =>
      entryRank(left) - entryRank(right) ||
      right.updatedAt - left.updatedAt ||
      left.id.localeCompare(right.id),
  )
}

export interface CheckoutGroupView {
  readonly checkout: HubCheckoutView
  readonly displayTitle: string
  readonly sessions: readonly SessionEntryView[]
  readonly waitingCount: number
  readonly runningCount: number
  readonly unreadCount: number
  readonly failedCount: number
  readonly latestUpdatedAt: number
}

function pathBasename(path: string): string {
  return (
    path
      .replaceAll('\\', '/')
      .split('/')
      .filter((part) => part.length > 0)
      .at(-1) ?? path
  )
}

/**
 * 解析 Checkout 展示标题：显式标题优先；null 跟随首个创建 Session 的标题，
 * Session 标题为空或缺失时回退路径目录名。
 */
export function checkoutDisplayTitle(
  checkout: Pick<HubCheckoutView, 'title' | 'path' | 'firstSessionId'>,
  sessions?: SessionListState,
): string {
  if (checkout.title !== null) return checkout.title
  const first =
    sessions === undefined
      ? undefined
      : sessions.byId[brandString<SessionId>(checkout.firstSessionId)]
  const sessionTitle = first?.title
  if (sessionTitle !== undefined && sessionTitle.length > 0) return sessionTitle
  return pathBasename(checkout.path)
}

export interface WorkspaceGroupView {
  readonly id: string
  readonly title: string
  readonly path: string
  readonly checkouts: readonly CheckoutGroupView[]
  readonly waitingCount: number
  readonly runningCount: number
  readonly unreadCount: number
  readonly failedCount: number
}

export interface SidebarTreeView {
  readonly workspaces: readonly WorkspaceGroupView[]
  readonly ungrouped: readonly CheckoutGroupView[]
}

interface GroupCounts {
  readonly waitingCount: number
  readonly runningCount: number
  readonly unreadCount: number
  readonly failedCount: number
}

function countsOf(sessions: readonly SessionEntryView[]): GroupCounts {
  let waitingCount = 0
  let runningCount = 0
  let unreadCount = 0
  let failedCount = 0
  for (const session of sessions) {
    if (session.pendingInteraction !== undefined) waitingCount += 1
    if (session.running) runningCount += 1
    if (session.unread && session.failed) failedCount += 1
    else if (session.unread) unreadCount += 1
  }
  return { waitingCount, runningCount, unreadCount, failedCount }
}

function sumCounts(groups: readonly CheckoutGroupView[]): GroupCounts {
  let waitingCount = 0
  let runningCount = 0
  let unreadCount = 0
  let failedCount = 0
  for (const group of groups) {
    waitingCount += group.waitingCount
    runningCount += group.runningCount
    unreadCount += group.unreadCount
    failedCount += group.failedCount
  }
  return { waitingCount, runningCount, unreadCount, failedCount }
}

/** Workspace 保持 HubState.workspaces 顺序；未知 workspaceId 的 Checkout 归入未分组。 */
function buildSidebarTreeWithArchived(
  hub: HubState,
  sessions: SessionListState,
  archivedSessionIds: ReadonlySet<string>,
  currentSessionIds: ReadonlySet<string>,
  sessionStatuses: ReadonlyMap<string, SessionStatus>,
  showArchived: boolean,
): SidebarTreeView {
  const knownWorkspaces = new Set(hub.workspaces.map((workspace) => workspace.id))
  const checkoutsByWorkspace = new Map<string, HubCheckoutView[]>()
  for (const workspaceId of knownWorkspaces) checkoutsByWorkspace.set(workspaceId, [])
  const ungrouped: HubCheckoutView[] = []
  for (const checkout of hub.checkouts) {
    const list = checkoutsByWorkspace.get(checkout.workspaceId)
    if (list === undefined) ungrouped.push(checkout)
    else list.push(checkout)
  }
  const visibleCheckouts = (checkouts: readonly HubCheckoutView[]): CheckoutGroupView[] =>
    checkouts
      .filter((checkout) => checkout.archived === showArchived)
      .map((checkout) => {
        const entries = entriesOf(
          checkout.sessionIds,
          sessions,
          archivedSessionIds,
          currentSessionIds,
          sessionStatuses,
          hub,
        )
        return {
          checkout,
          displayTitle: checkoutDisplayTitle(checkout, sessions),
          sessions: entries,
          ...countsOf(entries),
          latestUpdatedAt: entries.reduce((latest, entry) => Math.max(latest, entry.updatedAt), 0),
        }
      })
      .toSorted(
        (left, right) =>
          checkoutRank(left) - checkoutRank(right) ||
          right.latestUpdatedAt - left.latestUpdatedAt ||
          left.checkout.createdAt - right.checkout.createdAt,
      )
  return {
    workspaces: hub.workspaces
      .map((workspace) => {
        const checkouts = visibleCheckouts(checkoutsByWorkspace.get(workspace.id) ?? [])
        return {
          id: workspace.id,
          title: workspace.title,
          path: workspace.path,
          checkouts,
          ...sumCounts(checkouts),
        }
      })
      .filter((workspace) => workspace.checkouts.length > 0),
    ungrouped: visibleCheckouts(ungrouped),
  }
}

export function buildSidebarTree(
  hub: HubState,
  sessions: SessionListState,
  archivedSessionIds: ReadonlySet<string>,
  currentSessionIds: ReadonlySet<string>,
  sessionStatuses: ReadonlyMap<string, SessionStatus>,
): SidebarTreeView {
  return buildSidebarTreeWithArchived(
    hub,
    sessions,
    archivedSessionIds,
    currentSessionIds,
    sessionStatuses,
    false,
  )
}

/** 已归档 Checkout 视图：只收集 archived=true 的 Checkout，成员列表为空且不参与注意力计数。 */
export function buildArchivedSidebarTree(
  hub: HubState,
  sessions: SessionListState,
  archivedSessionIds: ReadonlySet<string>,
  currentSessionIds: ReadonlySet<string>,
  sessionStatuses: ReadonlyMap<string, SessionStatus>,
): SidebarTreeView {
  return buildSidebarTreeWithArchived(
    hub,
    sessions,
    archivedSessionIds,
    currentSessionIds,
    sessionStatuses,
    true,
  )
}

/** Checkout 行也按等待、运行、最近更新排序；空 Checkout 保持可见但排在最后。 */
function checkoutRank(group: CheckoutGroupView): number {
  if (group.waitingCount > 0) return 0
  return group.runningCount > 0 ? 1 : 2
}

interface AttentionSessionBase {
  readonly id: string
  readonly title: string
  readonly checkoutTitle: string | undefined
  readonly adapterLabel?: string
  readonly unread: boolean
  readonly updatedAt: number
}

export interface WaitingAttentionSessionView extends AttentionSessionBase {
  readonly state: 'waiting'
  readonly pendingInteraction: string
}

export interface RunningAttentionSessionView extends AttentionSessionBase {
  readonly state: 'running'
}

export type AttentionSessionView = WaitingAttentionSessionView | RunningAttentionSessionView

export interface AttentionView {
  readonly waiting: readonly WaitingAttentionSessionView[]
  readonly running: readonly RunningAttentionSessionView[]
}

/** 全局注意力队列：所有主 Session 的等待交互与运行中会话，不受折叠影响。 */
export function attentionSessions(
  hub: HubState | undefined,
  sessions: SessionListState,
  archivedSessionIds: ReadonlySet<string>,
  sessionStatuses: ReadonlyMap<string, SessionStatus>,
): AttentionView {
  const checkoutBySession = new Map<string, HubCheckoutView>()
  for (const checkout of hub?.checkouts ?? []) {
    for (const sessionId of checkout.sessionIds) checkoutBySession.set(sessionId, checkout)
  }
  const waiting: WaitingAttentionSessionView[] = []
  const running: RunningAttentionSessionView[] = []
  for (const [id, summary] of Object.entries(sessions.byId)) {
    if (summary.blank) continue
    if (excluded(summary, archivedSessionIds, id)) continue
    const status = sessionStatuses.get(id)
    const pendingInteraction = status?.pendingInteraction?.kind
    const isRunning = pendingInteraction === undefined && (status?.running ?? summary.running)
    if (pendingInteraction === undefined && !isRunning) continue
    const checkout = checkoutBySession.get(id)
    const adapter = hubSessionAdapter(hub, id)
    const base = {
      id,
      title: summary.displayTitle,
      checkoutTitle: checkout === undefined ? undefined : checkoutDisplayTitle(checkout, sessions),
      ...(adapter === undefined ? {} : { adapterLabel: adapter.adapterLabel }),
      unread: status?.completionUnread === true,
      updatedAt: summary.updatedAt,
    }
    if (pendingInteraction !== undefined)
      waiting.push({ ...base, state: 'waiting', pendingInteraction })
    else running.push({ ...base, state: 'running' })
  }
  return { waiting: waiting.toSorted(byUpdatedAt), running: running.toSorted(byUpdatedAt) }
}

function byUpdatedAt(left: AttentionSessionView, right: AttentionSessionView): number {
  return right.updatedAt - left.updatedAt || left.id.localeCompare(right.id)
}
