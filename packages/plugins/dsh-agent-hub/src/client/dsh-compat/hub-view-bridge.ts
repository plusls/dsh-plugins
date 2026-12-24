/** Hub 客户端视图兼容层：隐藏原生侧栏的 session_group 会话，并为子 Agent 草稿提供空白页的 Workspace 查询。 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  SessionListState,
  SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  WorkspaceSnapshot,
  WorkspaceView,
} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { HubState } from '../../shared/schema/hub.ts'
import { currentHubState, subscribeHubStateSnapshot } from '../hub-data.ts'
import { buildOwnershipProjection, type OwnershipProjection } from '../ownership.ts'
import { methodOf, replaceInstanceMethod } from '../../shared/prototype-method.ts'

export interface ObservableListSource<Snapshot> {
  readonly getSnapshot: () => Snapshot
}

export interface SessionsListSource {
  readonly list: ObservableListSource<SessionListState>
}

export interface WorkspacesListSource {
  readonly list: ObservableListSource<WorkspaceSnapshot>
}

export interface HubViewStateSource {
  readonly current: () => HubState | undefined
  readonly subscribe: (listener: () => void) => () => void
}

export const defaultHubStateSource: HubViewStateSource = {
  current: currentHubState,
  subscribe: subscribeHubStateSnapshot,
}

/**
 * 为工作区成员查询补充 Agent 归属的只读包含判断，但不改变数组的迭代、长度与成员列表。
 * DSH 空白页和会话面板用 sessionIds.includes 查询归属，侧栏成员遍历仍只看到真实成员。
 */
function withOwnershipIncludes(
  sessionIds: readonly SessionId[],
  inherited: ReadonlySet<string>,
): readonly SessionId[] {
  if (inherited.size === 0) return sessionIds
  return new Proxy(sessionIds, {
    get(target, property, receiver) {
      if (property === 'includes') {
        return (search: SessionId): boolean =>
          target.includes(search) || inherited.has(String(search))
      }
      return Reflect.get(target, property, receiver)
    },
  })
}

function isSessionsGetter(value: unknown): value is () => SessionListState {
  return typeof value === 'function'
}

function isWorkspacesGetter(value: unknown): value is () => WorkspaceSnapshot {
  return typeof value === 'function'
}

function isListSetter(value: unknown): value is (next: SessionListState) => void {
  return typeof value === 'function'
}

function isInvalidateMethod(value: unknown): value is (immediate?: boolean) => void {
  return typeof value === 'function'
}

function mergeSummary(
  base: SessionSummary,
  previous: SessionSummary | undefined,
  next: SessionSummary,
): SessionSummary {
  const merged: SessionSummary = { ...base }
  for (const [key, value] of Object.entries(next)) {
    const previousValue = previous === undefined ? undefined : Reflect.get(previous, key)
    if (!Object.is(value, previousValue)) Reflect.set(merged, key, value)
  }
  return merged
}

function deriveSessionsSnapshot(
  base: SessionListState,
  projection: OwnershipProjection,
): SessionListState {
  if (projection.hiddenSessionIds.size === 0) return base
  let changed = false
  const byId: Record<SessionId, SessionSummary> = { ...base.byId }
  for (const hiddenId of projection.hiddenSessionIds) {
    const sessionId = brandString<SessionId>(hiddenId)
    const row = base.byId[sessionId]
    if (row === undefined) continue
    const parentId = projection.hubParentBySession.get(hiddenId)
    const nextParentId = parentId === undefined ? row.parentId : brandString<SessionId>(parentId)
    if ((row.origin === 'subagent' || row.origin === 'side') && row.parentId === nextParentId) {
      continue
    }
    byId[sessionId] = {
      ...row,
      origin: row.origin === 'side' ? 'side' : 'subagent',
      ...(nextParentId === undefined ? {} : { parentId: nextParentId }),
    }
    changed = true
  }
  return changed ? { ...base, byId } : base
}

function deriveWorkspacesSnapshot(
  base: WorkspaceSnapshot,
  projection: OwnershipProjection,
): WorkspaceSnapshot {
  const inheritedByWorkspace = new Map<string, Set<string>>()
  const add = (workspaceId: string, sessionId: string): void => {
    const set = inheritedByWorkspace.get(workspaceId) ?? new Set<string>()
    set.add(sessionId)
    inheritedByWorkspace.set(workspaceId, set)
  }
  for (const [sessionId, workspaceId] of projection.inheritedWorkspaceBySession) {
    add(workspaceId, sessionId)
  }
  for (const [sessionId, workspaceId] of projection.workspaceDraftBySession) {
    add(workspaceId, sessionId)
  }
  if (inheritedByWorkspace.size === 0) return base
  let changed = false
  const items = base.items.map((workspace): WorkspaceView => {
    const extra = inheritedByWorkspace.get(String(workspace.workspaceId))
    if (extra === undefined) return workspace
    const missing = new Set(
      [...extra].filter(
        (sessionId) => !workspace.sessionIds.includes(brandString<SessionId>(sessionId)),
      ),
    )
    if (missing.size === 0) return workspace
    changed = true
    return { ...workspace, sessionIds: withOwnershipIncludes(workspace.sessionIds, missing) }
  })
  return changed ? { ...base, items } : base
}

export function installHubViewBridge(
  sessions: SessionsListSource,
  workspaces: WorkspacesListSource,
  hubState: HubViewStateSource = defaultHubStateSource,
): () => void {
  let hub = hubState.current()
  let projection = buildOwnershipProjection(hub)
  const syncHub = (): boolean => {
    const next = hubState.current()
    if (next === hub) return false
    hub = next
    projection = buildOwnershipProjection(next)
    return true
  }
  const originalGetSessions = methodOf(sessions.list, 'getSnapshot')
  const originalSetSessions = methodOf(sessions.list, 'set')
  const originalGetWorkspaces = methodOf(workspaces.list, 'getSnapshot')
  const originalInvalidateWorkspaces = methodOf(workspaces.list, 'invalidate')
  if (!isSessionsGetter(originalGetSessions)) {
    throw new TypeError('Agent Hub requires sessions.list.getSnapshot()')
  }
  if (!isListSetter(originalSetSessions)) {
    throw new TypeError('Agent Hub requires sessions.list.set()')
  }
  if (!isWorkspacesGetter(originalGetWorkspaces)) {
    throw new TypeError('Agent Hub requires workspaces.list.getSnapshot()')
  }
  if (!isInvalidateMethod(originalInvalidateWorkspaces)) {
    throw new TypeError('Agent Hub requires workspaces.list.invalidate()')
  }
  let sessionsCache:
    { base: SessionListState; projection: OwnershipProjection; view: SessionListState } | undefined
  let workspacesCache:
    | { base: WorkspaceSnapshot; projection: OwnershipProjection; view: WorkspaceSnapshot }
    | undefined
  const sessionsGetSnapshot = (): SessionListState => {
    syncHub()
    const base = originalGetSessions.call(sessions.list)
    if (sessionsCache?.base === base && sessionsCache.projection === projection) {
      return sessionsCache.view
    }
    const view = deriveSessionsSnapshot(base, projection)
    sessionsCache = { base, projection, view }
    return view
  }
  /**
   * DSH 的 ClientSessions 会读取 list 快照后通过 set 写回引用计数。若把带归属覆盖的视图原样写回，
   * 底层 store 会留下伪造的 origin；这里把这类写回还原为底层 base 上的字段差异。
   */
  const sessionsSet = (next: SessionListState): void => {
    const baseNow = originalGetSessions.call(sessions.list)
    const previousView = sessionsCache?.view
    if (
      previousView === undefined ||
      previousView === sessionsCache?.base ||
      next.ids !== previousView.ids
    ) {
      originalSetSessions.call(sessions.list, next)
      return
    }
    const byId: Record<SessionId, SessionSummary> = { ...baseNow.byId }
    for (const [key, nextRow] of Object.entries(next.byId)) {
      const sessionId = brandString<SessionId>(key)
      const previousRow = previousView.byId[sessionId]
      if (nextRow === previousRow) continue
      const baseRow = baseNow.byId[sessionId]
      if (baseRow === undefined) continue
      byId[sessionId] = mergeSummary(baseRow, previousRow, nextRow)
    }
    const canonical: SessionListState = {
      ...baseNow,
      ...(next.phase === previousView.phase ? {} : { phase: next.phase }),
      ...(next.projectionsBySession === previousView.projectionsBySession
        ? {}
        : { projectionsBySession: next.projectionsBySession }),
      byId,
    }
    originalSetSessions.call(sessions.list, canonical)
  }
  const workspacesGetSnapshot = (): WorkspaceSnapshot => {
    syncHub()
    const base = originalGetWorkspaces.call(workspaces.list)
    if (workspacesCache?.base === base && workspacesCache.projection === projection) {
      return workspacesCache.view
    }
    const view = deriveWorkspacesSnapshot(base, projection)
    workspacesCache = { base, projection, view }
    return view
  }
  /**
   * 用底层 store 的正常变更通知所有已挂载的订阅者，使安装前、安装后和热重载后的组件都能读到
   * 最新归属视图；两个 store 都不替换 subscribe，避免卸载时断开固定闭包的订阅。
   */
  const notifyBase = (): void => {
    const baseSessions = originalGetSessions.call(sessions.list)
    originalSetSessions.call(sessions.list, {
      ...baseSessions,
      ids: [...baseSessions.ids],
      byId: { ...baseSessions.byId },
    })
    originalInvalidateWorkspaces.call(workspaces.list, true)
  }
  const offHub = hubState.subscribe(() => {
    if (!syncHub()) return
    notifyBase()
  })
  const restoreSessionsGet = replaceInstanceMethod(
    sessions.list,
    'getSnapshot',
    sessionsGetSnapshot,
  )
  const restoreSessionsSet = replaceInstanceMethod(sessions.list, 'set', sessionsSet)
  const restoreWorkspacesGet = replaceInstanceMethod(
    workspaces.list,
    'getSnapshot',
    workspacesGetSnapshot,
  )
  return () => {
    offHub()
    restoreSessionsGet()
    restoreSessionsSet()
    restoreWorkspacesGet()
    notifyBase()
  }
}
