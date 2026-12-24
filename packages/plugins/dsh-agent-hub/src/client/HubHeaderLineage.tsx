/** Hub 子 Agent 头部归属链路：补齐 DSH 面包屑标题，并提供同级/下级 Agent 切换菜单。 */

import { useMemo, useState, type ReactNode } from 'react'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  SessionListState,
  SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { IconBranchOutlineRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  InjectFace,
  PropsLocale,
  PropsRuntime,
  TranslateNS,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { HubState } from '../shared/schema/hub.ts'
import { hubSessionCold, useHubStateSnapshot } from './hub-data.ts'
import { ownershipPathOf } from './ownership.ts'
import { SessionMark, sessionTimeLabel } from './session-status.tsx'
import { HEADER_LINEAGE_STYLES } from './styles.ts'
import { useNow } from './use-now.ts'

export interface HubHeaderLineageInjected {
  readonly openSession: (sessionId: string) => void
}

export type HubHeaderLineageProps = PropsRuntime<'conversation.session.header.lineage'> &
  PropsLocale<'agentHub'> &
  InjectFace<HubHeaderLineageInjected>

interface AgentTreeRow {
  readonly id: string
  readonly depth: number
}

function sessionLabel(summary: SessionSummary | undefined, t: TranslateNS<'agentHub'>): string {
  const title = summary?.title?.trim()
  if (title !== undefined && title.length > 0) return title
  if (summary?.blank === true) return t('untitled')
  const displayed = summary?.displayTitle?.trim()
  return displayed !== undefined && displayed.length > 0 ? displayed : t('untitled')
}

function buildAgentRows(
  hub: HubState | undefined,
  sessionId: string,
  sessions: SessionListState,
  archived: ReadonlySet<string>,
): readonly AgentTreeRow[] {
  if (hub === undefined) return []
  const children = new Map<string, string[]>()
  const add = (parentId: string, childId: string): void => {
    const list = children.get(parentId) ?? []
    list.push(childId)
    children.set(parentId, list)
  }
  for (const member of hub.sessionGroups) add(member.parentSessionId, member.sessionId)
  for (const draft of hub.drafts) {
    if (draft.owner.kind === 'agent') add(draft.owner.sessionId, draft.sessionId)
  }
  const root =
    hub.sessionGroups.find((member) => member.sessionId === sessionId)?.parentSessionId ??
    (() => {
      const draft = hub.drafts.find(
        (candidate) => candidate.sessionId === sessionId && candidate.owner.kind === 'agent',
      )
      return draft?.owner.kind === 'agent' ? draft.owner.sessionId : undefined
    })()
  const rows: AgentTreeRow[] = []
  const seen = new Set<string>()
  if (root !== undefined) seen.add(root)
  const visit = (parent: string, depth: number): void => {
    for (const child of children.get(parent) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      const summary = sessions.byId[brandString<SessionId>(child)]
      if (summary === undefined) continue
      if (archived.has(child) && child !== sessionId) continue
      rows.push({ id: child, depth })
      visit(child, depth + 1)
    }
  }
  if (root !== undefined) visit(root, 0)
  if (rows.length === 0) rows.push({ id: sessionId, depth: 0 })
  return rows
}

export function HubHeaderLineage(props: HubHeaderLineageProps): ReactNode {
  const {
    lineageSessionId,
    displayTitle,
    openTitle,
    openSession,
    t,
    useSessions,
    useSessionStatus,
    useWorkspaces,
  } = props
  const sessions = useSessions((state) => state)
  const statuses = useSessionStatus((state) => state)
  const workspaces: WorkspaceSnapshot = useWorkspaces((state) => state)
  const hub = useHubStateSnapshot()
  const now = useNow()
  const [open, setOpen] = useState(false)
  const path = ownershipPathOf(hub, lineageSessionId)
  const archived = useMemo(
    () => new Set(workspaces.archivedSessionIds.map(String)),
    [workspaces.archivedSessionIds],
  )
  const rows = useMemo(
    () => buildAgentRows(hub, lineageSessionId, sessions, archived),
    [hub, lineageSessionId, sessions, archived],
  )
  if (path === undefined || !path.agentOwned) {
    const summary = sessions.byId[brandString<SessionId>(lineageSessionId)]
    if (summary?.origin !== 'subagent' && summary?.origin !== 'side') return null
    return openTitle !== undefined ? (
      <button type="button" className="ahb-lineageTrigger ahb-lineageAncestor" onClick={openTitle}>
        <span className="ahb-lineageTitle">{displayTitle}</span>
      </button>
    ) : (
      <span className="ahb-lineageCrumbCurrent">{displayTitle}</span>
    )
  }
  if (openTitle !== undefined) {
    return (
      <button
        type="button"
        className="ahb-lineageTrigger ahb-lineageAncestor"
        title={displayTitle}
        onClick={openTitle}
      >
        <span className="ahb-lineageTitle">{displayTitle}</span>
        <IconBranchOutlineRegular size={14} />
      </button>
    )
  }
  return (
    <span className="ahb-lineageSwitcherRoot">
      <style>{HEADER_LINEAGE_STYLES}</style>
      <Menu
        open={open}
        onClose={() => {
          setOpen(false)
        }}
        items={rows.map((row) => {
          const sessionId = brandString<SessionId>(row.id)
          const summary = sessions.byId[sessionId]
          const status = statuses.get(sessionId)
          const title = sessionLabel(summary, t)
          const updatedAt = summary?.updatedAt ?? 0
          return {
            id: row.id,
            label: (
              <span className="ahb-lineageRow" style={{ paddingLeft: row.depth * 12 }}>
                <SessionMark
                  pendingInteraction={status?.pendingInteraction?.kind}
                  running={status?.running ?? summary?.running ?? false}
                  unread={status?.completionUnread === true}
                  failed={status?.completionFailed === true}
                  cold={hubSessionCold(hub, row.id)}
                  t={t}
                />
                <span
                  className="ahb-lineageRowTitle"
                  data-current={row.id === lineageSessionId || undefined}
                >
                  {title}
                </span>
                {updatedAt > 0 ? (
                  <span className="ahb-lineageRowTime">{sessionTimeLabel(updatedAt, now, t)}</span>
                ) : null}
              </span>
            ),
          }
        })}
        selectedIds={[lineageSessionId]}
        onSelect={(selected) => {
          setOpen(false)
          if (selected !== lineageSessionId) openSession(selected)
        }}
        portal
        side="bottom"
        minWidthFromAnchor
        className="ahb-lineageMenu"
        anchor={
          <button
            type="button"
            className="ahb-lineageTrigger"
            title={displayTitle}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={() => {
              setOpen((value) => !value)
            }}
          >
            <span className="ahb-lineageTitle">{displayTitle}</span>
            <IconBranchOutlineRegular size={14} />
          </button>
        }
      />
    </span>
  )
}
