/** Session Panel 的 Agents section：复用原生 Session 行样式展示当前会话与 session_group 下级树。 */

import { Fragment, useId, useState, type ReactNode } from 'react'
import type {
  InjectFace,
  PropsLocale,
  PropsRenderFactories,
  PropsRuntime,
  TranslateNS,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionPanelSectionOwnerProps } from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type { UseContextMenu } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  HoverCard,
  HoverCardGroup,
  IconBranchOutlineRegular,
  IconPlusOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { beginHubDraftSession } from './api.ts'
import { ErrorBanner } from './ErrorBanner.tsx'
import {
  draftOfSession,
  hubSessionAdapter,
  hubSessionCold,
  rememberHubDraft,
  sessionDirectoryOf,
  useHubData,
} from './hub-data.ts'
import { hubSessionMenuTarget, type ContextMenuOpenerHooks } from './context-menu-targets.ts'
import {
  pendingKindLabel,
  SessionMark,
  sessionStateOf,
  sessionTimeLabel,
} from './session-status.tsx'
import { AGENTS_SECTION_STYLES } from './styles.ts'
import { useNow } from './use-now.ts'
import { errorText } from '../shared/error-text.ts'

const AGENTS_TREE_STYLES = `
.ahb-agentsBranch { margin-left: 11px; padding-left: 8px; border-left: 1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,.2)); }
`

export interface AgentsPanelInjected {
  readonly openSession: (sessionId: string) => void | Promise<void>
  readonly hooks: ContextMenuOpenerHooks
}

export type AgentsPanelProps = PropsRuntime<'conversation.session.panel.section'> &
  SessionPanelSectionOwnerProps &
  PropsLocale<'agentHub'> &
  PropsRenderFactories &
  InjectFace<AgentsPanelInjected>

interface AgentRowData {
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
  readonly adapterLabel?: string
  readonly cold: boolean
}

function rowRank(row: AgentRowData): number {
  if (row.pendingInteraction !== undefined) return 0
  return row.running ? 1 : 2
}

function compareRows(left: AgentRowData, right: AgentRowData): number {
  return (
    rowRank(left) - rowRank(right) ||
    right.updatedAt - left.updatedAt ||
    left.id.localeCompare(right.id)
  )
}

interface RowProps {
  readonly row: AgentRowData
  readonly now: number
  readonly t: TranslateNS<'agentHub'>
  readonly onOpen: (sessionId: string) => void
  readonly useContextMenu: UseContextMenu
  readonly useContextMenuOpener: AgentsPanelProps['useContextMenuOpener']
  readonly renderFactorySlot: PropsRenderFactories['renderFactorySlot']
}

function AgentSessionRow(props: RowProps): ReactNode {
  const { row, now, t, onOpen, useContextMenu, useContextMenuOpener, renderFactorySlot } = props
  const stateView = sessionStateOf({
    pendingInteraction: row.pendingInteraction,
    running: row.running,
    unread: row.unread,
    failed: row.failed,
    cold: row.cold,
    t,
  })
  const displayTitle = row.title.length === 0 ? t('untitled') : row.title
  const target = row.blank
    ? undefined
    : hubSessionMenuTarget({ sessionId: row.id, displayTitle: row.title })
  const { getTriggerProps } = useContextMenu()
  const menuOpener = useId()
  const menuOpen = useContextMenuOpener((opener) => opener === menuOpener)
  const triggerProps =
    target === undefined ? {} : getTriggerProps(target, { tabIndex: -1 }, menuOpener)
  const rowView = (
    <div data-session-panel-row="session" data-menu-open={menuOpen || undefined} {...triggerProps}>
      <button
        type="button"
        data-row-part="body"
        aria-current={row.current ? 'page' : undefined}
        onClick={() => {
          onOpen(row.id)
        }}
      >
        <span data-row-part="icon">
          <span className="ahb-hubSessionSlot">
            <SessionMark
              pendingInteraction={row.pendingInteraction}
              running={row.running}
              unread={row.unread}
              failed={row.failed}
              cold={row.cold}
              t={t}
            />
          </span>
        </span>
        <span data-row-part="content">{displayTitle}</span>
      </button>
      {row.pendingInteraction === undefined ? (
        row.blank ? null : (
          <span data-row-part="trailing" aria-hidden="true">
            {row.adapterLabel === undefined ? null : (
              <span className="ahb-agentsAdapterTag">{row.adapterLabel}</span>
            )}
            {row.cold ? <span className="ahb-agentsColdTag">{t('cold')}</span> : null}
            {sessionTimeLabel(row.updatedAt, now, t)}
          </span>
        )
      ) : (
        <span data-row-part="trailing" className="ahb-agentsTrailing" data-state="warning">
          {t(pendingKindLabel(row.pendingInteraction))}
        </span>
      )}
      {target === undefined ? null : (
        <span data-row-part="menu">
          {renderFactorySlot('contextMenu.button', {
            target,
            label: t('sessionActionsAria', { name: displayTitle }),
            size: 'row',
            opener: menuOpener,
          })}
        </span>
      )}
    </div>
  )
  const lines: string[] = []
  if (row.adapterLabel !== undefined) lines.push(t('adapterName') + ': ' + row.adapterLabel)
  if (row.cwd !== undefined) lines.push(row.cwd)
  const details = renderFactorySlot('conversation.session.panel.details', {
    title: displayTitle,
    ...(lines.length === 0 ? {} : { lines }),
    status: stateView,
    ...(row.blank
      ? {}
      : { facts: [{ kind: 'duration', label: sessionTimeLabel(row.updatedAt, now, t) }] }),
  })
  return (
    <HoverCard
      anchor={rowView}
      content={details}
      grouped
      side="start"
      gap={16}
      surface="theme"
      disabled={menuOpen}
    />
  )
}

export function AgentsPanel(props: AgentsPanelProps): ReactNode {
  const {
    sessionId,
    t,
    openSession,
    useContextMenu,
    useContextMenuOpener,
    renderFactorySlot,
    useSessions,
    useSessionStatus,
    useWorkspaces,
  } = props
  const sessions = useSessions((state) => state)
  const workspaces = useWorkspaces((state) => state)
  const sessionStatuses = useSessionStatus((state) => state)
  const data = useHubData(sessions, workspaces, sessionStatuses)
  const now = useNow()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const children = new Map<string, string[]>()
  for (const member of data.hub?.sessionGroups ?? []) {
    const list = children.get(member.parentSessionId) ?? []
    list.push(member.sessionId)
    children.set(member.parentSessionId, list)
  }
  const currentSummary = sessions.byId[brandString<SessionId>(sessionId)]
  const hubOwned =
    data.hub !== undefined &&
    (draftOfSession(data.hub, sessionId) !== undefined ||
      data.hub.sessionGroups.some((member) => member.sessionId === sessionId))
  if (
    currentSummary?.origin === 'side' ||
    (currentSummary?.origin === 'subagent' && currentSummary.parentId !== undefined && !hubOwned)
  ) {
    return null
  }
  if (data.hub === undefined) {
    return (
      <div className="ahb-agentsSection">
        <style>{AGENTS_SECTION_STYLES + AGENTS_TREE_STYLES}</style>
        {data.error === undefined ? (
          <div className="ahb-panelNotice">{t('loading')}</div>
        ) : (
          <ErrorBanner
            message={t('loadFailed') + ': ' + data.error}
            refreshLabel={t('refresh')}
            onRefresh={() => {
              data.refresh()
            }}
          />
        )}
      </div>
    )
  }

  const rowOf = (id: string, current: boolean): AgentRowData | undefined => {
    if (!current && data.archivedSessionIds.has(id)) return undefined
    const summary = sessions.byId[brandString<SessionId>(id)]
    if (summary === undefined) return undefined
    const status = sessionStatuses.get(brandString<SessionId>(id))
    const adapter = hubSessionAdapter(data.hub, id)
    return {
      id,
      title: summary.displayTitle,
      cwd: sessionDirectoryOf(sessions, id),
      updatedAt: summary.updatedAt,
      blank: summary.blank,
      running: status?.running ?? summary.running,
      pendingInteraction: status?.pendingInteraction?.kind,
      unread: status?.completionUnread === true,
      failed: status?.completionFailed === true,
      current,
      ...(adapter === undefined ? {} : { adapterLabel: adapter.adapterLabel }),
      cold: hubSessionCold(data.hub, id),
    }
  }

  const newChild = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(undefined)
    try {
      const owner = { kind: 'agent' as const, sessionId }
      const created = await beginHubDraftSession(owner)
      rememberHubDraft({
        sessionId: created.sessionId,
        runtime: { kind: 'dsh' },
        owner,
        config: null,
      })
      await openSession(created.sessionId)
    } catch (caught: unknown) {
      setError(t('createSessionFailed') + ': ' + errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  const renderChildren = (parentId: string): ReactNode => {
    const ids = children.get(parentId) ?? []
    if (ids.length === 0) return null
    const rows = ids
      .flatMap((id) => {
        const row = rowOf(id, false)
        return row === undefined ? [] : [row]
      })
      .toSorted(compareRows)
    if (rows.length === 0) return null
    return (
      <div className="ahb-agentsBranch">
        <HoverCardGroup className="ahb-agentsRows">
          {rows.map((row) => (
            <Fragment key={row.id}>
              <AgentSessionRow
                row={row}
                now={now}
                t={t}
                onOpen={openSession}
                useContextMenu={useContextMenu}
                useContextMenuOpener={useContextMenuOpener}
                renderFactorySlot={renderFactorySlot}
              />
              {renderChildren(row.id)}
            </Fragment>
          ))}
        </HoverCardGroup>
      </div>
    )
  }

  const rootRow = rowOf(sessionId, true)
  const hasVisibleChildren = (children.get(sessionId) ?? []).some(
    (id) => rowOf(id, false) !== undefined,
  )
  const title =
    rootRow?.title !== undefined && rootRow.title.length > 0 ? rootRow.title : t('untitled')
  return (
    <div className="ahb-agentsSection">
      <style>{AGENTS_SECTION_STYLES + AGENTS_TREE_STYLES}</style>
      <div data-session-panel-row="agents">
        <span data-row-part="body">
          <span data-row-part="icon">
            <span className="ahb-agentsIcon">
              <IconBranchOutlineRegular size={16} />
            </span>
          </span>
          <span data-row-part="lines">
            <span data-row-part="content">{title}</span>
            {rootRow?.cwd === undefined ? null : (
              <span data-row-part="detail" title={rootRow.cwd}>
                {rootRow.cwd}
              </span>
            )}
          </span>
        </span>
        <span data-row-part="menu">
          <button
            type="button"
            title={t('newChildAgent')}
            aria-label={t('newChildAgent')}
            disabled={busy}
            onClick={() => {
              void newChild()
            }}
          >
            <IconPlusOutlineRegular size={14} />
          </button>
        </span>
      </div>
      {error === undefined ? null : <ErrorBanner message={error} />}
      {data.error === undefined ? null : (
        <ErrorBanner
          message={t('loadFailed') + ': ' + data.error}
          refreshLabel={t('refresh')}
          onRefresh={() => {
            data.refresh()
          }}
        />
      )}
      {hasVisibleChildren ? renderChildren(sessionId) : null}
    </div>
  )
}
