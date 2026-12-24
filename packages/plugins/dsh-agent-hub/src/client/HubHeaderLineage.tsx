/** Hub 子 Agent 头部归属切换器：按 DSH 原生 subagent 头部面包屑与树形切换器的展示和交互实现，数据来自 Hub 归属树。 */

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  SessionListState,
  SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {
  GlobalStandardProps,
  InjectFace,
  PropsLocale,
  PropsRuntime,
  TranslateNS,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  IconCheckOutlineRegular,
  IconChevronRightOutlineRegular,
  MenuSurface,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { HubState } from '../shared/schema/hub.ts'
import { hubSessionCold, useHubStateSnapshot } from './hub-data.ts'
import { hubParentOf, ownershipPathOf } from './ownership.ts'
import { SessionMark, sessionStateOf, sessionTimeLabel } from './session-status.tsx'
import { HEADER_LINEAGE_STYLES } from './styles.ts'
import { useNow } from './use-now.ts'

export interface HubHeaderLineageInjected {
  readonly openSession: (sessionId: string) => void
}

export type HubHeaderLineageProps = PropsRuntime<'conversation.session.header.lineage'> &
  PropsLocale<'agentHub'> &
  InjectFace<HubHeaderLineageInjected>

type Translate = TranslateNS<'agentHub'>

interface AgentTreeNode {
  readonly id: string
  readonly children: readonly AgentTreeNode[]
}

function sessionLabel(summary: SessionSummary | undefined, t: Translate): string {
  const title = summary?.title?.trim()
  if (title !== undefined && title.length > 0) return title
  if (summary?.blank === true) return t('untitled')
  const displayed = summary?.displayTitle?.trim()
  return displayed !== undefined && displayed.length > 0 ? displayed : t('untitled')
}

function buildAgentTree(
  hub: HubState | undefined,
  rootParentId: string,
  currentId: string,
  sessions: SessionListState,
  archived: ReadonlySet<string>,
): readonly AgentTreeNode[] {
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
  const seen = new Set<string>([rootParentId])
  const visit = (parentId: string): readonly AgentTreeNode[] => {
    const nodes: AgentTreeNode[] = []
    for (const child of children.get(parentId) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      const summary = sessions.byId[brandString<SessionId>(child)]
      if (summary === undefined) continue
      if (archived.has(child) && child !== currentId) continue
      nodes.push({ id: child, children: visit(child) })
    }
    return nodes
  }
  const nodes = visit(rootParentId)
  return nodes.length === 0 ? [{ id: currentId, children: [] }] : nodes
}

function tokenTotal(usage: unknown): number | undefined {
  if (usage === undefined || usage === null || typeof usage !== 'object') return undefined
  const read = (key: string): number => {
    const value: unknown = Reflect.get(usage, key)
    return typeof value === 'number' ? value : 0
  }
  return (
    read('uncachedInputTokens') +
    read('outputTokens') +
    read('cacheReadTokens') +
    read('cacheWriteTokens')
  )
}

function scaledToken(value: number): string {
  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10
  return String(rounded)
}

function formatTokens(value: number, t: Translate): string {
  if (value < 1_000) return String(value)
  if (value < 1_000_000) return t('tokensThousand', { value: scaledToken(value / 1_000) })
  return t('tokensMillion', { value: scaledToken(value / 1_000_000) })
}

function splitDuration(ms: number): {
  readonly seconds: number
  readonly minutes: number
  readonly hours: number
  readonly days: number
  readonly totalMinutes: number
  readonly totalHours: number
} {
  const totalSeconds = Math.floor(Math.max(0, ms) / 1_000)
  const totalMinutes = Math.floor(totalSeconds / 60)
  const totalHours = Math.floor(totalMinutes / 60)
  return {
    seconds: totalSeconds % 60,
    minutes: totalMinutes % 60,
    hours: totalHours % 24,
    days: Math.floor(totalHours / 24),
    totalMinutes,
    totalHours,
  }
}

function formatDuration(ms: number, t: Translate): string {
  const { seconds, minutes, hours, days, totalMinutes, totalHours } = splitDuration(ms)
  if (days >= 365) {
    const years = Math.floor(days / 365)
    const months = Math.floor((days % 365) / 30)
    return months === 0
      ? t('durationYears', { years })
      : t('durationYearsMonths', { years, months })
  }
  if (days >= 30) {
    const months = Math.floor(days / 30)
    const remainingDays = days % 30
    return remainingDays === 0
      ? t('durationMonths', { months })
      : t('durationMonthsDays', { months, days: remainingDays })
  }
  if (days > 0) {
    return hours === 0 ? t('durationDays', { days }) : t('durationDaysHours', { days, hours })
  }
  if (totalHours > 0) {
    return t('durationHours', {
      hours: totalHours,
      minutes: String(minutes).padStart(2, '0'),
      seconds: String(seconds).padStart(2, '0'),
    })
  }
  if (totalMinutes > 0) {
    return t('durationMinutes', {
      minutes: totalMinutes,
      seconds: String(seconds).padStart(2, '0'),
    })
  }
  return t('durationSeconds', { seconds })
}

function activityDuration(
  summary: SessionSummary | undefined,
  running: boolean,
  now: number,
): number | undefined {
  const timing: unknown = summary?.projectionValues?.subagentTiming
  if (timing === undefined || timing === null || typeof timing !== 'object') return undefined
  const settled = Reflect.get(timing, 'settledMs')
  if (typeof settled !== 'number') return undefined
  const active: unknown = Reflect.get(timing, 'active')
  if (active === undefined || active === null || typeof active !== 'object') return settled
  const since: unknown = Reflect.get(active, 'since')
  const through: unknown = Reflect.get(active, 'through')
  if (typeof since !== 'number') return settled
  const end = running ? now : typeof through === 'number' ? through : now
  return settled + Math.max(0, end - since)
}

interface RowProps {
  readonly node: AgentTreeNode
  readonly depth: number
  readonly currentId: string
  readonly expanded: ReadonlySet<string>
  readonly toggleBranch: (id: string) => void
  readonly sessions: SessionListState
  readonly statuses: ReadonlyMap<
    SessionId,
    import('@deepseek-ai/dsh-client-ui-session-status/client').SessionStatus
  >
  readonly hub: HubState | undefined
  readonly now: number
  readonly t: Translate
  readonly openSession: (id: string) => void
  readonly closeMenu: () => void
}

function AgentTreeRows(props: RowProps): ReactNode {
  return props.node.children.length > 0 && props.expanded.has(props.node.id) ? (
    <div role="group" className="ahb-lineageChildren">
      {props.node.children.map((child) => (
        <AgentRow key={child.id} {...props} node={child} depth={props.depth + 1} />
      ))}
    </div>
  ) : null
}

function AgentRow(props: RowProps): ReactNode {
  const {
    node,
    depth,
    currentId,
    expanded,
    toggleBranch,
    sessions,
    statuses,
    hub,
    now,
    t,
    openSession,
    closeMenu,
  } = props
  const sessionId = brandString<SessionId>(node.id)
  const summary = sessions.byId[sessionId]
  if (summary === undefined) return null
  const status = statuses.get(sessionId)
  const title = sessionLabel(summary, t)
  const state = sessionStateOf({
    pendingInteraction: status?.pendingInteraction?.kind,
    running: status?.running ?? summary.running,
    unread: status?.completionUnread === true,
    failed: status?.completionFailed === true,
    cold: hubSessionCold(hub, node.id),
    t,
  })
  const usage =
    summary.projectionValues === undefined
      ? undefined
      : tokenTotal(Reflect.get(summary.projectionValues, 'tokenUsage'))
  const durationMs = activityDuration(summary, state.state === 'ongoing', now)
  const totalTokens = usage
  const tokenMetric =
    totalTokens === undefined
      ? undefined
      : t('tokensTotal', { value: formatTokens(totalTokens, t) })
  const durationMetric = durationMs === undefined ? undefined : formatDuration(durationMs, t)
  const timeMetric =
    durationMetric ??
    (summary.updatedAt > 0 ? sessionTimeLabel(summary.updatedAt, now, t) : undefined)
  const metricsText = [tokenMetric, durationMetric ?? timeMetric]
    .filter((value) => value !== undefined)
    .join(' · ')
  const canExpand = node.children.length > 0
  const isExpanded = canExpand && expanded.has(node.id)
  const current = node.id === currentId
  const open = (): void => {
    closeMenu()
    if (!current) openSession(node.id)
  }
  const handleKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      event.stopPropagation()
      open()
      return
    }
    if (event.key === 'ArrowRight' && canExpand && !isExpanded) {
      event.preventDefault()
      toggleBranch(node.id)
    } else if (event.key === 'ArrowLeft' && isExpanded) {
      event.preventDefault()
      toggleBranch(node.id)
    }
  }
  return (
    <div className="ahb-lineageNode">
      <div
        role="treeitem"
        tabIndex={0}
        aria-level={depth + 1}
        aria-current={current || undefined}
        aria-label={[title, node.id, metricsText].filter((value) => value !== '').join(' ')}
        aria-expanded={canExpand ? isExpanded : undefined}
        className="ahb-lineageRow"
        onClick={open}
        onKeyDown={handleKey}
      >
        {canExpand ? (
          <button
            type="button"
            tabIndex={-1}
            className={
              isExpanded
                ? 'ahb-lineageDisclosure ahb-lineageDisclosureOpen'
                : 'ahb-lineageDisclosure'
            }
            aria-label={t(isExpanded ? 'agentBranchCollapse' : 'agentBranchExpand', {
              label: title,
            })}
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              toggleBranch(node.id)
            }}
          >
            <IconChevronRightOutlineRegular />
          </button>
        ) : (
          <span className="ahb-lineageDisclosureSpace" />
        )}
        <div className="ahb-lineageClickarea">
          <span className="ahb-lineageRowActivitySlot">
            <SessionMark
              pendingInteraction={status?.pendingInteraction?.kind}
              running={status?.running ?? summary.running}
              unread={status?.completionUnread === true}
              failed={status?.completionFailed === true}
              cold={hubSessionCold(hub, node.id)}
              t={t}
            />
          </span>
          <span className="ahb-lineageRowContent">
            <span
              className={
                current ? 'ahb-lineageRowLabel ahb-lineageCurrentLabel' : 'ahb-lineageRowLabel'
              }
            >
              {title}
            </span>
            <span className="ahb-lineageSecondaryLabel" title={node.id}>
              {node.id}
            </span>
          </span>
          {metricsText !== '' ? (
            <span className="ahb-lineageMetrics">
              {tokenMetric !== undefined ? (
                <span className="ahb-lineageMetricToken">{tokenMetric}</span>
              ) : null}
              {timeMetric !== undefined ? (
                <span className="ahb-lineageMetricDuration">{timeMetric}</span>
              ) : null}
            </span>
          ) : null}
          {current ? (
            <span className="ahb-lineageSidebarSpace ahb-lineageCurrentCheck" aria-hidden="true">
              <IconCheckOutlineRegular size={16} />
            </span>
          ) : (
            <button
              type="button"
              className="ahb-lineageSidebarButton"
              title={t('openAgent')}
              aria-label={t('openAgentAria', { name: title })}
              onClick={(event) => {
                event.preventDefault()
                event.stopPropagation()
                open()
              }}
              onKeyDown={(event) => {
                event.stopPropagation()
              }}
            >
              <IconChevronRightOutlineRegular size={14} />
            </button>
          )}
        </div>
      </div>
      <AgentTreeRows {...props} />
    </div>
  )
}

interface SwitcherProps {
  readonly lineageSessionId: string
  readonly displayTitle: string
  readonly openTitle?: (() => void) | undefined
  readonly openSession: (id: string) => void
  readonly t: Translate
  readonly useSessions: HubHeaderLineageProps['useSessions']
  readonly useSessionStatus: HubHeaderLineageProps['useSessionStatus']
  readonly useWorkspaces: HubHeaderLineageProps['useWorkspaces']
  readonly useDocumentPortal: GlobalStandardProps['useDocumentPortal']
  readonly hub: HubState | undefined
  readonly now: number
}

function HubSubagentSwitcherIcon(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path
        d="M5.99951 12.7L8.95546 14.9478C9.40011 15.2859 9.62244 15.455 9.87526 15.488C9.95774 15.4988 10.0413 15.4988 10.1238 15.488C10.3766 15.455 10.5989 15.2859 11.0436 14.9478L13.9995 12.7"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M13.9995 7.7417L11.0436 5.49387C10.5989 5.15574 10.3766 4.98668 10.1238 4.95362C10.0413 4.94283 9.95775 4.94283 9.87527 4.95362C9.62245 4.98668 9.40012 5.15574 8.95547 5.49387L5.99952 7.7417"
        stroke="currentColor"
        strokeWidth="1.5"
      />
    </svg>
  )
}

function HubAgentSwitcher(props: SwitcherProps): ReactNode {
  const {
    lineageSessionId,
    displayTitle,
    openTitle,
    openSession,
    t,
    useSessions,
    useSessionStatus,
    useWorkspaces,
    useDocumentPortal,
    hub,
    now,
  } = props
  const sessions = useSessions((state) => state)
  const statuses = useSessionStatus((state) => state)
  const workspaces: WorkspaceSnapshot = useWorkspaces((state) => state)
  const Portal = useDocumentPortal()
  const [open, setOpen] = useState<'closed' | 'hover' | 'pinned' | 'keyboard'>('closed')
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const treeRef = useRef<HTMLDivElement>(null)
  const id = useId()
  const anchorName = `--dsh-hub-agents-${id.replace(/[^\w-]/g, '')}`
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const archived = useMemo(
    () => new Set(workspaces.archivedSessionIds.map(String)),
    [workspaces.archivedSessionIds],
  )
  const rootParentId =
    hub === undefined ? lineageSessionId : (hubParentOf(hub, lineageSessionId) ?? lineageSessionId)
  const nodes = useMemo(
    () => buildAgentTree(hub, rootParentId, lineageSessionId, sessions, archived),
    [hub, rootParentId, lineageSessionId, sessions, archived],
  )
  const shown = open !== 'closed'
  const close = useCallback((restoreFocus = false): void => {
    if (hoverTimer.current !== undefined) clearTimeout(hoverTimer.current)
    hoverTimer.current = undefined
    setOpen('closed')
    if (restoreFocus)
      queueMicrotask(() => {
        triggerRef.current?.focus()
      })
  }, [])
  const dismiss = useCallback(
    (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      close(menuRef.current?.contains(document.activeElement) === true)
    },
    [close],
  )
  useEffect(() => {
    if (!shown) return undefined
    const closeOutside = (event: PointerEvent): void => {
      const target = event.target instanceof Node ? event.target : null
      if (target === null) return
      if (!rootRef.current?.contains(target) && !menuRef.current?.contains(target)) close()
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
    }
  }, [shown, close])
  useEffect(
    () => () => {
      if (hoverTimer.current !== undefined) clearTimeout(hoverTimer.current)
    },
    [],
  )
  const hoverIn = (pointerType: string): void => {
    if (pointerType === 'touch') return
    if (hoverTimer.current !== undefined) clearTimeout(hoverTimer.current)
    if (shown) return
    hoverTimer.current = setTimeout(() => {
      setOpen('hover')
    }, 150)
  }
  const hoverOut = useCallback((): void => {
    if (hoverTimer.current !== undefined) clearTimeout(hoverTimer.current)
    if (open !== 'hover') return
    hoverTimer.current = setTimeout(() => {
      setOpen('closed')
    }, 120)
  }, [open])
  const toggleBranch = useCallback((childId: string): void => {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(childId)) next.delete(childId)
      else next.add(childId)
      return next
    })
  }, [])
  const treeItems = (): HTMLElement[] =>
    treeRef.current === null
      ? []
      : Array.from(
          treeRef.current.querySelectorAll<HTMLElement>(
            '[role="treeitem"]:not([aria-disabled="true"])',
          ),
        )
  const menuKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return
    const items = treeItems()
    const row =
      event.key === 'ArrowDown' || event.key === 'Home'
        ? items[0]
        : event.key === 'ArrowUp' || event.key === 'End'
          ? items.at(-1)
          : undefined
    if (row === undefined) return
    event.preventDefault()
    row.focus()
  }, [])
  const menuPointerEnter = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.pointerType !== 'touch' && hoverTimer.current !== undefined) {
      clearTimeout(hoverTimer.current)
      hoverTimer.current = undefined
    }
  }, [])
  const openFromTrigger = (): void => {
    if (openTitle !== undefined) {
      close()
      openTitle()
      return
    }
    setOpen('pinned')
    queueMicrotask(() => {
      menuRef.current?.focus()
    })
  }
  return (
    <div
      className="ahb-lineageRoot ahb-lineageSwitcherRoot"
      ref={rootRef}
      onPointerLeave={hoverOut}
    >
      <style>{HEADER_LINEAGE_STYLES}</style>
      <button
        ref={triggerRef}
        style={{ anchorName }}
        type="button"
        className={
          openTitle !== undefined
            ? 'ahb-lineageTrigger ahb-lineageAncestorTrigger'
            : 'ahb-lineageTrigger'
        }
        aria-haspopup="dialog"
        aria-expanded={shown}
        aria-label={t('agentSwitcherAria', { title: displayTitle })}
        onPointerEnter={(event) => {
          hoverIn(event.pointerType)
        }}
        onClick={openFromTrigger}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown') return
          event.preventDefault()
          if (shown && menuRef.current !== null) {
            const first = treeItems()[0]
            ;(first ?? menuRef.current).focus()
            return
          }
          setOpen('keyboard')
        }}
      >
        <span className="ahb-lineageTitle">{displayTitle}</span>
        <HubSubagentSwitcherIcon />
      </button>
      {shown && (
        <Portal onKeyDown={dismiss}>
          <MenuSurface
            ref={menuRef}
            className="ahb-lineageMenu"
            style={{ positionAnchor: anchorName }}
            role="dialog"
            tabIndex={-1}
            aria-label={t('agentTreeAria')}
            onKeyDown={menuKeyDown}
            onPointerEnter={menuPointerEnter}
            onPointerLeave={hoverOut}
          >
            <div className="ahb-lineageMenuBody">
              <div ref={treeRef} role="tree" aria-label={t('agentTreeAria')}>
                {nodes.map((node) => (
                  <AgentRow
                    key={node.id}
                    node={node}
                    depth={0}
                    currentId={lineageSessionId}
                    expanded={expanded}
                    toggleBranch={toggleBranch}
                    sessions={sessions}
                    statuses={statuses}
                    hub={hub}
                    now={now}
                    t={t}
                    openSession={openSession}
                    closeMenu={() => {
                      close()
                    }}
                  />
                ))}
              </div>
            </div>
          </MenuSurface>
        </Portal>
      )}
    </div>
  )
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
    useDocumentPortal,
  } = props
  const sessions = useSessions((state) => state)
  const hub = useHubStateSnapshot()
  const now = useNow()
  const path = ownershipPathOf(hub, lineageSessionId)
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
  return (
    <HubAgentSwitcher
      lineageSessionId={lineageSessionId}
      displayTitle={displayTitle}
      openTitle={openTitle}
      openSession={openSession}
      t={t}
      useSessions={useSessions}
      useSessionStatus={useSessionStatus}
      useWorkspaces={useWorkspaces}
      useDocumentPortal={useDocumentPortal}
      hub={hub}
      now={now}
    />
  )
}
