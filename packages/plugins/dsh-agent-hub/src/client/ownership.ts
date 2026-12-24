/** Hub 会话归属索引与归属链路：由 describe() 的 sessionGroups/workspaces 推导，不修改 Host Workspace 成员关系。 */

import type { HubState, HubWorkspaceView } from '../shared/schema/hub.ts'

export interface OwnershipProjection {
  /** 原生侧栏需要隐藏的会话：Agent 下级会话与 Agent 直属草稿。 */
  readonly hiddenSessionIds: ReadonlySet<string>
  /** 沿 owner 链解析出的继承 Workspace；仅用于界面归属查询，不写入成员列表。 */
  readonly inheritedWorkspaceBySession: ReadonlyMap<string, string>
  /** Workspace 直属草稿的 Workspace；供空白页在成员更新到达前识别归属。 */
  readonly workspaceDraftBySession: ReadonlyMap<string, string>
  /** 隐藏会话在 Hub 归属树中的直接父会话，用于客户端面包屑与切换。 */
  readonly hubParentBySession: ReadonlyMap<string, string>
}

const EMPTY_PROJECTION: OwnershipProjection = {
  hiddenSessionIds: new Set(),
  inheritedWorkspaceBySession: new Map(),
  workspaceDraftBySession: new Map(),
  hubParentBySession: new Map(),
}

export function buildOwnershipProjection(hub: HubState | undefined): OwnershipProjection {
  if (hub === undefined) return EMPTY_PROJECTION
  const parentBySession = new Map(
    hub.sessionGroups.map((member) => [member.sessionId, member.parentSessionId]),
  )
  const workspaceBySession = new Map<string, string>()
  for (const workspace of hub.workspaces) {
    for (const sessionId of workspace.sessionIds) {
      if (!workspaceBySession.has(sessionId)) workspaceBySession.set(sessionId, workspace.id)
    }
  }
  const workspaceDraftBySession = new Map<string, string>()
  const hubParentBySession = new Map(parentBySession)
  for (const draft of hub.drafts) {
    if (draft.owner.kind === 'workspace') {
      workspaceDraftBySession.set(draft.sessionId, draft.owner.workspaceId)
    } else {
      hubParentBySession.set(draft.sessionId, draft.owner.sessionId)
    }
  }
  const resolveWorkspace = (sessionId: string): string | undefined => {
    const seen = new Set<string>()
    let cursor: string | undefined = sessionId
    while (cursor !== undefined && !seen.has(cursor)) {
      seen.add(cursor)
      const workspace = workspaceBySession.get(cursor) ?? workspaceDraftBySession.get(cursor)
      if (workspace !== undefined) return workspace
      cursor = parentBySession.get(cursor)
    }
    return undefined
  }
  const agentDraftIds = new Set<string>()
  const inheritedWorkspaceBySession = new Map<string, string>()
  for (const [sessionId, parentSessionId] of parentBySession) {
    const workspace = resolveWorkspace(parentSessionId)
    if (workspace !== undefined) inheritedWorkspaceBySession.set(sessionId, workspace)
  }
  for (const draft of hub.drafts) {
    if (draft.owner.kind !== 'agent') continue
    agentDraftIds.add(draft.sessionId)
    const workspace = resolveWorkspace(draft.owner.sessionId)
    if (workspace !== undefined) inheritedWorkspaceBySession.set(draft.sessionId, workspace)
  }
  const hiddenSessionIds = new Set<string>([...parentBySession.keys(), ...agentDraftIds])
  return {
    hiddenSessionIds,
    inheritedWorkspaceBySession,
    workspaceDraftBySession,
    hubParentBySession,
  }
}

export interface OwnershipPath {
  readonly agentOwned: boolean
  readonly workspace: HubWorkspaceView | undefined
  /** 从 Workspace 直属会话到直接父会话的顺序；Agent 草稿本身不包含在内。 */
  readonly ancestorSessionIds: readonly string[]
}

/** 返回 Hub 归属树中的直接父会话；草稿以 Agent owner 为直接父级。 */
export function hubParentOf(hub: HubState | undefined, sessionId: string): string | undefined {
  if (hub === undefined) return undefined
  const group = hub.sessionGroups.find((member) => member.sessionId === sessionId)
  if (group !== undefined) return group.parentSessionId
  const draft = hub.drafts.find((candidate) => candidate.sessionId === sessionId)
  return draft?.owner.kind === 'agent' ? draft.owner.sessionId : undefined
}

/** 解析会话的归属链路；非 Agent 管辖会话返回包含 Workspace 的非锁定路径。 */
export function ownershipPathOf(
  hub: HubState | undefined,
  sessionId: string,
): OwnershipPath | undefined {
  if (hub === undefined) return undefined
  const draft = hub.drafts.find((candidate) => candidate.sessionId === sessionId)
  const draftOwner = draft?.owner
  if (draftOwner?.kind === 'workspace') {
    return {
      agentOwned: false,
      workspace: hub.workspaces.find((workspace) => workspace.id === draftOwner.workspaceId),
      ancestorSessionIds: [],
    }
  }
  const parentBySession = new Map(
    hub.sessionGroups.map((member) => [member.sessionId, member.parentSessionId]),
  )
  const directParent =
    draftOwner?.kind === 'agent' ? draftOwner.sessionId : parentBySession.get(sessionId)
  if (directParent === undefined) {
    return {
      agentOwned: false,
      workspace: hub.workspaces.find((workspace) => workspace.sessionIds.includes(sessionId)),
      ancestorSessionIds: [],
    }
  }
  const directFirst: string[] = []
  const seen = new Set<string>()
  let cursor: string | undefined = directParent
  while (cursor !== undefined && !seen.has(cursor)) {
    seen.add(cursor)
    directFirst.push(cursor)
    cursor = parentBySession.get(cursor)
  }
  const ancestorSessionIds = directFirst.toReversed()
  let workspace: HubWorkspaceView | undefined
  for (const ancestor of ancestorSessionIds) {
    workspace = hub.workspaces.find((candidate) => candidate.sessionIds.includes(ancestor))
    if (workspace !== undefined) break
  }
  return { agentOwned: true, workspace, ancestorSessionIds }
}

/** 生成界面归属链路：Workspace 标题在前，随后是上级 Agent 会话标题，用 / 分割。 */
export function ownershipPathParts(
  hub: HubState | undefined,
  sessionId: string,
  sessionTitleOf: (sessionId: string) => string | undefined,
  untitled: string,
  workspaceTitleOf?: (workspaceId: string) => string | undefined,
): readonly string[] | undefined {
  const path = ownershipPathOf(hub, sessionId)
  if (path === undefined || !path.agentOwned) return undefined
  const parts: string[] = []
  if (path.workspace !== undefined) {
    const liveTitle = workspaceTitleOf?.(path.workspace.id)?.trim()
    const title = path.workspace.title.trim()
    parts.push(
      liveTitle !== undefined && liveTitle.length > 0
        ? liveTitle
        : title.length > 0
          ? title
          : path.workspace.path,
    )
  }
  for (const ancestor of path.ancestorSessionIds) {
    const title = sessionTitleOf(ancestor)?.trim()
    parts.push(title !== undefined && title.length > 0 ? title : untitled)
  }
  return parts
}
