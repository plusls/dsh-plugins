/** 替换内置 sidebar.workspaces 的 Agent Hub 导航：注意力队列与 Workspace / Checkout；Agent 列表在右侧 Session Panel。 */

import { useEffect, useId, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import type {
  InjectFace,
  PropsLocale,
  PropsRenderFactories,
  PropsRuntime,
  TranslateNS,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SidebarSectionOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { UseContextMenu } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { DirectoryFlowOwnerProps } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import {
  Button,
  HoverCard,
  HoverCardGroup,
  IconArchiveOutlineRegular,
  IconBranchOutlineRegular,
  IconChevronRightOutlineRegular,
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconNewChatOutlineRegular,
  IconProjectAddOutlineRegular,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  beginHubDraftSession,
  setHubCheckoutArchived,
  type HubState,
  type HubWorkspaceView,
} from './api.ts'
import {
  buildArchivedSidebarTree,
  attentionSessions,
  buildSidebarTree,
  mainViewSessionIds,
  useHubData,
  type AttentionSessionView,
  type AttentionView,
  type CheckoutGroupView,
} from './hub-data.ts'
import {
  checkoutMenuTarget,
  hubSessionMenuTarget,
  workspaceMenuTarget,
  type ContextMenuOpenerHook,
  type ContextMenuOpenerHooks,
} from './context-menu-targets.ts'
import { Dialog } from './Dialog.tsx'
import { pendingKindLabel, sessionTimeLabel, type SessionState } from './session-status.tsx'
import { SIDEBAR_STYLES } from './styles.ts'
import { useNow } from './use-now.ts'

export interface AgentHubSidebarInjected {
  readonly openSession: (sessionId: string) => void
  readonly hooks: ContextMenuOpenerHooks
  readonly createWorkspace: (input: { path: string }) => Promise<WorkspaceView>
  readonly hasDirectoryFlow: () => boolean
  readonly subscribeDirectoryFlow: (listener: () => void) => () => void
}

interface HoverStatus {
  readonly state: SessionState
  readonly label: string
}

interface HubHoverContentProps {
  readonly title: string
  readonly path?: string | undefined
  readonly lines?: readonly string[] | undefined
  readonly time?: string | undefined
  readonly statuses?: readonly HoverStatus[] | undefined
  readonly archivedLabel?: string | undefined
}

/** 侧栏行悬停卡片，沿用原生侧栏深色悬停卡片的标题、路径、时间与状态行排版。 */
function HubHoverContent(props: HubHoverContentProps): ReactNode {
  const { title, path, lines = [], time, statuses = [], archivedLabel } = props
  return (
    <div className="ahb-hoverContent">
      <div className="ahb-hoverTitle">{title}</div>
      {path === undefined ? null : <div className="ahb-hoverPath">{path}</div>}
      {lines.map((line, index) => (
        <div className="ahb-hoverPath" key={String(index)}>
          {line}
        </div>
      ))}
      {time === undefined ? null : <div className="ahb-hoverTime">{time}</div>}
      {statuses.map((status) => (
        <div className="ahb-hoverStatus" key={status.label}>
          <StateDot state={status.state} />
          <span>{status.label}</span>
        </div>
      ))}
      {archivedLabel === undefined ? null : (
        <div className="ahb-hoverStatus">
          <IconArchiveOutlineRegular size={14} />
          <span>{archivedLabel}</span>
        </div>
      )}
    </div>
  )
}

function hoverStatusesOf(
  counts: {
    readonly waitingCount: number
    readonly runningCount: number
    readonly unreadCount: number
    readonly failedCount: number
  },
  t: TranslateNS<'agentHub'>,
): HoverStatus[] {
  const statuses: HoverStatus[] = []
  if (counts.waitingCount > 0)
    statuses.push({ state: 'warning', label: t('waitingCount', { n: counts.waitingCount }) })
  if (counts.runningCount > 0)
    statuses.push({ state: 'ongoing', label: t('runningCount', { n: counts.runningCount }) })
  if (counts.unreadCount > 0)
    statuses.push({ state: 'done', label: t('statusUnreadCount', { n: counts.unreadCount }) })
  if (counts.failedCount > 0)
    statuses.push({ state: 'error', label: t('statusFailedCount', { n: counts.failedCount }) })
  if (statuses.length === 0) statuses.push({ state: 'idle', label: t('idle') })
  return statuses
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotFactoryMap {
    'directory.browser': {
      scope: 'root'
      props: DirectoryFlowOwnerProps
    }
  }
}

export type AgentHubSidebarProps = PropsRuntime<'sidebar.workspaces'> &
  SidebarSectionOwnerProps &
  PropsLocale<'agentHub'> &
  PropsRenderFactories &
  InjectFace<AgentHubSidebarInjected>

const COLLAPSED_WORKSPACES_KEY = 'dsh.agentHub.sidebar.collapsedWorkspaces'
const UNGROUPED_KEY = '__ungrouped__'

function readCollapsed(key: string): ReadonlySet<string> {
  try {
    if (typeof localStorage === 'undefined') return new Set()
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((item): item is string => typeof item === 'string'))
  } catch {
    return new Set()
  }
}

function writeCollapsed(key: string, ids: ReadonlySet<string>): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(key, JSON.stringify([...ids]))
  } catch {
    // localStorage 不可用时只保留组件本地状态。
  }
}

interface StatusBadgesProps {
  readonly waitingCount: number
  readonly runningCount: number
  readonly unreadCount: number
  readonly failedCount: number
  readonly t: TranslateNS<'agentHub'>
}

/** 收起后的父行仍保留等待与运行计数。 */
function StatusBadges(props: StatusBadgesProps): ReactNode {
  const { waitingCount, runningCount, unreadCount, failedCount, t } = props
  if (waitingCount === 0 && runningCount === 0 && unreadCount === 0 && failedCount === 0)
    return null
  return (
    <span className="ahb-hubBadges">
      {waitingCount === 0 ? null : (
        <span
          className="ahb-hubBadge"
          data-state="warning"
          aria-label={t('waitingCount', { n: waitingCount })}
          title={t('waitingCount', { n: waitingCount })}
        >
          <span className="ahb-hubBadgeDot" />
          {waitingCount}
        </span>
      )}
      {runningCount === 0 ? null : (
        <span
          className="ahb-hubBadge"
          data-state="running"
          aria-label={t('runningCount', { n: runningCount })}
          title={t('runningCount', { n: runningCount })}
        >
          <StateDot state="ongoing" size={12} />
          {runningCount}
        </span>
      )}
      {unreadCount === 0 ? null : (
        <span
          className="ahb-hubBadge"
          data-state="done"
          aria-label={t('statusUnreadCount', { n: unreadCount })}
          title={t('statusUnreadCount', { n: unreadCount })}
        >
          <span className="ahb-hubBadgeDot" />
          {unreadCount}
        </span>
      )}
      {failedCount === 0 ? null : (
        <span
          className="ahb-hubBadge"
          data-state="error"
          aria-label={t('statusFailedCount', { n: failedCount })}
          title={t('statusFailedCount', { n: failedCount })}
        >
          <span className="ahb-hubBadgeDot" />
          {failedCount}
        </span>
      )}
    </span>
  )
}

interface AttentionProps {
  readonly attention: AttentionView
  readonly t: TranslateNS<'agentHub'>
  readonly now: number
  readonly openSession: (sessionId: string) => void
  readonly useContextMenu: UseContextMenu
  readonly useContextMenuOpener: ContextMenuOpenerHook
  readonly renderFactorySlot: PropsRenderFactories['renderFactorySlot']
}

interface AttentionRowProps {
  readonly entry: AttentionSessionView
  readonly checkoutLabel: string
  readonly now: number
  readonly t: TranslateNS<'agentHub'>
  readonly openSession: (sessionId: string) => void
  readonly useContextMenu: UseContextMenu
  readonly useContextMenuOpener: ContextMenuOpenerHook
  readonly renderFactorySlot: PropsRenderFactories['renderFactorySlot']
}

function AttentionRow(props: AttentionRowProps): ReactNode {
  const {
    entry,
    checkoutLabel,
    now,
    t,
    openSession,
    useContextMenu,
    useContextMenuOpener,
    renderFactorySlot,
  } = props
  const { getTriggerProps } = useContextMenu()
  const menuOpener = useId()
  const menuOpen = useContextMenuOpener((opener) => opener === menuOpener)
  const target = hubSessionMenuTarget({
    sessionId: entry.id,
    displayTitle: entry.title,
  })
  const triggerProps = getTriggerProps(target, undefined, menuOpener)
  const displayTitle = entry.title.length === 0 ? t('untitled') : entry.title
  const statusLabel =
    entry.state === 'waiting' ? t(pendingKindLabel(entry.pendingInteraction)) : t('running')
  const state: SessionState = entry.state === 'waiting' ? 'warning' : 'ongoing'
  const time = sessionTimeLabel(entry.updatedAt, now, t)
  const lines = [checkoutLabel, ...(entry.adapterLabel === undefined ? [] : [entry.adapterLabel])]
  const row = (
    <div className="ahb-hubAttentionRow" data-menu-open={menuOpen || undefined}>
      <button
        type="button"
        className="ahb-hubAttentionBody"
        {...triggerProps}
        onClick={() => {
          openSession(entry.id)
        }}
      >
        <span className="ahb-hubAttentionSlot">
          <StateDot state={state} />
        </span>
        <span className="ahb-hubAttentionText">
          <span className="ahb-hubAttentionName">{displayTitle}</span>
          <span className="ahb-hubAttentionMeta">
            {lines.join(' · ')}
            {' · '}
            {entry.state === 'waiting' ? statusLabel : time}
          </span>
        </span>
      </button>
      <span className="ahb-hubRowActions">
        {renderFactorySlot('contextMenu.button', {
          target,
          label: t('sessionActionsAria', { name: displayTitle }),
          size: 'row',
          opener: menuOpener,
        })}
      </span>
    </div>
  )
  return (
    <HoverCard
      anchor={row}
      content={
        <HubHoverContent
          title={displayTitle}
          lines={lines}
          time={time}
          statuses={[{ state, label: statusLabel }]}
        />
      }
      openDelayMs={800}
      grouped
      disabled={menuOpen}
      copyText={displayTitle}
      copyLabel={t('copy')}
      copiedLabel={t('copied')}
    />
  )
}

function AttentionQueue(props: AttentionProps): ReactNode {
  const {
    attention,
    t,
    now,
    openSession,
    useContextMenu,
    useContextMenuOpener,
    renderFactorySlot,
  } = props
  const [runningOpen, setRunningOpen] = useState(false)
  if (attention.waiting.length === 0 && attention.running.length === 0) return null
  const checkoutLabel = (entry: AttentionSessionView): string =>
    entry.checkoutTitle ?? t('ungrouped')
  const rowProps = {
    t,
    now,
    openSession,
    useContextMenu,
    useContextMenuOpener,
    renderFactorySlot,
  }
  return (
    <section className="ahb-hubAttention" aria-label={t('attention')}>
      <HoverCardGroup className="ahb-hubAttentionBlocks">
        {attention.waiting.length === 0 ? null : (
          <div className="ahb-hubAttentionBlock">
            <div className="ahb-hubAttentionTitle">
              {t('waitingCount', { n: attention.waiting.length })}
            </div>
            {attention.waiting.map((entry) => (
              <AttentionRow
                key={entry.id}
                entry={entry}
                checkoutLabel={checkoutLabel(entry)}
                {...rowProps}
              />
            ))}
          </div>
        )}
        {attention.running.length === 0 ? null : (
          <div className="ahb-hubAttentionBlock">
            <button
              type="button"
              className="ahb-hubAttentionToggle"
              aria-expanded={runningOpen}
              onClick={() => {
                setRunningOpen((open) => !open)
              }}
            >
              <span className="ahb-hubChevron">
                <IconChevronRightOutlineRegular size={14} />
              </span>
              <span>{t('runningCount', { n: attention.running.length })}</span>
            </button>
            {runningOpen
              ? attention.running.map((entry) => (
                  <AttentionRow
                    key={entry.id}
                    entry={entry}
                    checkoutLabel={checkoutLabel(entry)}
                    {...rowProps}
                  />
                ))
              : null}
          </div>
        )}
      </HoverCardGroup>
    </section>
  )
}

interface SidebarCheckoutProps {
  readonly group: CheckoutGroupView
  readonly hub: HubState | undefined
  readonly t: TranslateNS<'agentHub'>
  readonly now: number
  readonly openSession: (sessionId: string) => void
  readonly useContextMenu: UseContextMenu
  readonly useContextMenuOpener: ContextMenuOpenerHook
  readonly renderFactorySlot: PropsRenderFactories['renderFactorySlot']
  readonly showArchived: boolean
}

/** 点击 Checkout 打开当前或最近活跃的 Agent；空 Checkout 则创建或复用 blank Session 并打开。 */
function SidebarCheckout(props: SidebarCheckoutProps): ReactNode {
  const {
    group,
    t,
    now,
    openSession,
    useContextMenu,
    useContextMenuOpener,
    renderFactorySlot,
    showArchived,
  } = props
  const checkout = group.checkout
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const createSession = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(undefined)
    try {
      const created = await beginHubDraftSession({
        kind: 'existing-checkout',
        checkoutId: checkout.id,
      })
      openSession(created.sessionId)
    } catch (caught: unknown) {
      setError(
        t('createSessionFailed') +
          ': ' +
          (caught instanceof Error ? caught.message : String(caught)),
      )
    } finally {
      setBusy(false)
    }
  }
  const current = group.sessions.find((session) => session.current)
  const target = current ?? group.sessions[0]
  const open = async (): Promise<void> => {
    if (busy) return
    if (showArchived) {
      setConfirmOpen(true)
      return
    }
    if (target !== undefined) {
      openSession(target.id)
      return
    }
    await createSession()
  }
  const title = group.displayTitle
  const { getTriggerProps } = useContextMenu()
  const menuOpener = useId()
  const menuOpen = useContextMenuOpener((opener) => opener === menuOpener)
  const checkoutTarget = checkoutMenuTarget({
    checkoutId: checkout.id,
    title: checkout.title,
    displayTitle: title,
    path: checkout.path,
    kind: checkout.kind,
    archived: checkout.archived,
  })
  const triggerProps = getTriggerProps(checkoutTarget, { tabIndex: -1 }, menuOpener)
  const errorRow =
    error === undefined ? null : (
      <div className="ahb-hubError" role="alert">
        {error}
      </div>
    )
  const reactivate = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(undefined)
    try {
      await setHubCheckoutArchived(checkout.id, false)
      setConfirmOpen(false)
    } catch (caught: unknown) {
      setError(
        t('actionFailed') + ': ' + (caught instanceof Error ? caught.message : String(caught)),
      )
      setBusy(false)
    }
  }
  return (
    <div className="ahb-hubCheckout">
      <HoverCard
        anchor={
          <div
            className="ahb-hubCheckoutHead"
            data-menu-open={menuOpen || undefined}
            {...triggerProps}
          >
            <button
              type="button"
              className="ahb-hubCheckoutRow"
              aria-current={current === undefined ? undefined : 'page'}
              data-archived={showArchived || checkout.archived || undefined}
              aria-busy={busy || undefined}
              onClick={() => {
                void open()
              }}
            >
              <span className="ahb-hubCheckoutStatus">
                {showArchived ? null : (
                  <StatusBadges
                    waitingCount={group.waitingCount}
                    runningCount={group.runningCount}
                    unreadCount={group.unreadCount}
                    failedCount={group.failedCount}
                    t={t}
                  />
                )}
              </span>
              <span className="ahb-hubCheckoutIcon">
                <IconBranchOutlineRegular size={16} />
              </span>
              <span className="ahb-hubCheckoutTitle">{title}</span>
              {showArchived ? <span className="ahb-hubArchivedTag">{t('archived')}</span> : null}
            </button>
            {showArchived ? null : (
              <span className="ahb-hubRowActions">
                {renderFactorySlot('contextMenu.button', {
                  target: checkoutTarget,
                  label: t('checkoutActionsAria', { name: title }),
                  size: 'row',
                  opener: menuOpener,
                })}
                <Button
                  variant="ghost"
                  size="sm"
                  className="ahb-hubHeaderAction"
                  disabled={busy}
                  aria-label={t('newSessionInCheckout', { name: title })}
                  title={busy ? t('creatingSession') : t('newSessionInCheckout', { name: title })}
                  onClick={() => {
                    void createSession()
                  }}
                >
                  <IconNewChatOutlineRegular size={14} />
                </Button>
              </span>
            )}
          </div>
        }
        content={
          <HubHoverContent
            title={title}
            path={checkout.path}
            time={
              group.latestUpdatedAt > 0
                ? sessionTimeLabel(group.latestUpdatedAt, now, t)
                : undefined
            }
            statuses={checkout.archived ? [] : hoverStatusesOf(group, t)}
            archivedLabel={checkout.archived ? t('archived') : undefined}
          />
        }
        openDelayMs={800}
        grouped
        disabled={menuOpen}
        copyText={checkout.path}
        copyLabel={t('copy')}
        copiedLabel={t('copied')}
      />
      {errorRow}
      <CheckoutReactivateDialog
        open={confirmOpen}
        checkoutId={checkout.id}
        title={title}
        path={checkout.path}
        t={t}
        onClose={() => {
          if (!busy) setConfirmOpen(false)
        }}
        onConfirm={() => {
          void reactivate()
        }}
      />
    </div>
  )
}

interface CheckoutReactivateDialogProps {
  readonly open: boolean
  readonly checkoutId: string
  readonly title: string
  readonly path: string
  readonly t: TranslateNS<'agentHub'>
  readonly onClose: () => void
  readonly onConfirm: () => void
}

function CheckoutReactivateDialog(props: CheckoutReactivateDialogProps): ReactNode {
  const { open, title, path, t, onClose, onConfirm } = props
  if (!open) return null
  return (
    <Dialog
      title={t('unarchiveCheckoutTitle')}
      closeLabel={t('close')}
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" size="sm" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button variant="outline" size="sm" onClick={onConfirm}>
            {t('unarchive')}
          </Button>
        </>
      }
    >
      <p className="ahb-dialogText">{t('unarchiveCheckoutConfirm', { name: title })}</p>
      <p className="ahb-dialogHint ahb-code ahb-wrap">{path}</p>
    </Dialog>
  )
}

interface SidebarGroupProps {
  readonly workspace?: HubWorkspaceView | undefined
  readonly hub: HubState | undefined
  readonly title: string
  readonly checkouts: readonly CheckoutGroupView[]
  readonly waitingCount: number
  readonly runningCount: number
  readonly unreadCount: number
  readonly failedCount: number
  readonly expanded: boolean
  readonly t: TranslateNS<'agentHub'>
  readonly now: number
  readonly onToggle: () => void
  readonly openSession: (sessionId: string) => void
  readonly useContextMenu: UseContextMenu
  readonly useContextMenuOpener: ContextMenuOpenerHook
  readonly renderFactorySlot: PropsRenderFactories['renderFactorySlot']
  readonly showArchived: boolean
}

function SidebarGroup(props: SidebarGroupProps): ReactNode {
  const {
    workspace,
    hub,
    title,
    checkouts,
    waitingCount,
    runningCount,
    unreadCount,
    failedCount,
    expanded,
    t,
    now,
    onToggle,
    openSession,
    useContextMenu,
    useContextMenuOpener,
    renderFactorySlot,
    showArchived,
  } = props
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const { getTriggerProps } = useContextMenu()
  const menuOpener = useId()
  const menuOpen = useContextMenuOpener((opener) => opener === menuOpener)
  const workspaceTarget =
    workspace === undefined
      ? undefined
      : workspaceMenuTarget({
          workspaceId: workspace.id,
          title: workspace.title,
          displayTitle: title,
          path: workspace.path,
        })
  const triggerProps =
    workspaceTarget === undefined
      ? {}
      : getTriggerProps(workspaceTarget, { tabIndex: -1 }, menuOpener)
  const startNewCheckout = async (): Promise<void> => {
    if (workspace === undefined || busy) return
    if (!expanded) onToggle()
    setBusy(true)
    setError(undefined)
    try {
      const created = await beginHubDraftSession({
        kind: 'new-checkout',
        workspaceId: workspace.id,
      })
      openSession(created.sessionId)
    } catch (caught: unknown) {
      setError(
        t('beginCheckoutFailed') +
          ': ' +
          (caught instanceof Error ? caught.message : String(caught)),
      )
    } finally {
      setBusy(false)
    }
  }
  const header = (
    <div
      className="ahb-hubWorkspaceHeader"
      data-menu-open={menuOpen || undefined}
      {...triggerProps}
    >
      <button
        type="button"
        className="ahb-hubWorkspaceToggle"
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <span className="ahb-hubWorkspaceFolder">
          {expanded ? <IconFolderOpenRegular size={16} /> : <IconFolderCloseRegular size={16} />}
        </span>
        <span className="ahb-hubWorkspaceChevron">
          <IconChevronRightOutlineRegular size={14} />
        </span>
        <span className="ahb-hubWorkspaceTitle">{title}</span>
        <StatusBadges
          waitingCount={waitingCount}
          runningCount={runningCount}
          unreadCount={unreadCount}
          failedCount={failedCount}
          t={t}
        />
      </button>
      {workspace === undefined ? null : (
        <span className="ahb-hubRowActions">
          {workspaceTarget === undefined
            ? null
            : renderFactorySlot('contextMenu.button', {
                target: workspaceTarget,
                label: t('workspaceActionsAria', { name: title }),
                size: 'row',
                opener: menuOpener,
              })}
          {showArchived ? null : (
            <Button
              variant="ghost"
              size="sm"
              className="ahb-hubHeaderAction"
              disabled={busy}
              aria-label={t('newCheckoutInWorkspace', { name: title })}
              title={t('newCheckoutInWorkspace', { name: title })}
              onClick={() => {
                void startNewCheckout()
              }}
            >
              <IconNewChatOutlineRegular size={14} />
            </Button>
          )}
        </span>
      )}
    </div>
  )
  return (
    <section className="ahb-hubWorkspace">
      {workspace === undefined ? (
        header
      ) : (
        <HoverCard
          anchor={header}
          content={
            <HubHoverContent
              title={title}
              path={workspace.path}
              statuses={hoverStatusesOf(
                { waitingCount, runningCount, unreadCount, failedCount },
                t,
              )}
            />
          }
          openDelayMs={800}
          grouped
          disabled={menuOpen}
          copyText={workspace.path}
          copyLabel={t('copy')}
          copiedLabel={t('copied')}
        />
      )}
      {error === undefined ? null : (
        <div className="ahb-hubError" role="alert">
          {error}
        </div>
      )}
      {!expanded ? null : (
        <>
          {checkouts.map((group) => (
            <SidebarCheckout
              key={group.checkout.id}
              group={group}
              hub={hub}
              t={t}
              openSession={openSession}
              now={now}
              useContextMenu={useContextMenu}
              useContextMenuOpener={useContextMenuOpener}
              renderFactorySlot={renderFactorySlot}
              showArchived={showArchived}
            />
          ))}
        </>
      )}
    </section>
  )
}

export function AgentHubSidebar(props: AgentHubSidebarProps): ReactNode {
  // 收缩 rail 的外观由外壳负责，这里不渲染展开态树，避免窄列里挤出内容。
  if (!props.wide) return null
  return <AgentHubSidebarContent {...props} />
}

function AgentHubSidebarContent(props: AgentHubSidebarProps): ReactNode {
  const {
    t,
    openSession,
    useContextMenu,
    useContextMenuOpener,
    renderFactorySlot,
    useSessions,
    useSessionStatus,
    useWorkspaces,
    createWorkspace,
    hasDirectoryFlow,
    subscribeDirectoryFlow,
  } = props
  const sessions = useSessions((state) => state)
  const workspaces = useWorkspaces((state) => state)
  const sessionStatuses = useSessionStatus((state) => state)
  const data = useHubData(sessions, workspaces, sessionStatuses)
  const now = useNow()
  const currentIds = useMemo(() => mainViewSessionIds(data.sessions), [data.sessions])
  const [showArchived, setShowArchived] = useState(false)
  const tree = useMemo(
    () =>
      data.hub === undefined
        ? undefined
        : showArchived
          ? buildArchivedSidebarTree(
              data.hub,
              data.sessions,
              data.archivedSessionIds,
              currentIds,
              data.sessionStatuses,
            )
          : buildSidebarTree(
              data.hub,
              data.sessions,
              data.archivedSessionIds,
              currentIds,
              data.sessionStatuses,
            ),
    [
      data.hub,
      data.sessions,
      data.archivedSessionIds,
      currentIds,
      data.sessionStatuses,
      showArchived,
    ],
  )
  const attention = useMemo(
    () =>
      showArchived
        ? { waiting: [], running: [] }
        : attentionSessions(data.hub, data.sessions, data.archivedSessionIds, data.sessionStatuses),
    [data.hub, data.sessions, data.archivedSessionIds, data.sessionStatuses, showArchived],
  )
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<ReadonlySet<string>>(() =>
    readCollapsed(COLLAPSED_WORKSPACES_KEY),
  )
  const flowAvailable = useSyncExternalStore(
    subscribeDirectoryFlow,
    hasDirectoryFlow,
    hasDirectoryFlow,
  )
  const [flowOpen, setFlowOpen] = useState(false)
  const [adopting, setAdopting] = useState(false)
  const [folderError, setFolderError] = useState<string | undefined>(undefined)
  const [folderErrorOpen, setFolderErrorOpen] = useState(false)
  useEffect(() => {
    if (!flowAvailable) setFlowOpen(false)
  }, [flowAvailable])
  const closeFolderError = (): void => {
    setFolderErrorOpen(false)
    setFolderError(undefined)
  }
  const directoryFlow: DirectoryFlowOwnerProps = {
    open: flowOpen,
    busy: adopting,
    onPicked: (path) => {
      setAdopting(true)
      void (async () => {
        try {
          const workspace = await createWorkspace({ path })
          setFlowOpen(false)
          const created = await beginHubDraftSession({
            kind: 'new-checkout',
            workspaceId: workspace.workspaceId,
          })
          openSession(created.sessionId)
        } catch (caught: unknown) {
          setFlowOpen(false)
          setFolderError(caught instanceof Error ? caught.message : String(caught))
          setFolderErrorOpen(true)
        } finally {
          setAdopting(false)
        }
      })()
    },
    onCancel: () => {
      setFlowOpen(false)
    },
    onError: (message) => {
      setFlowOpen(false)
      setFolderError(message)
      setFolderErrorOpen(true)
    },
  }
  useEffect(() => {
    writeCollapsed(COLLAPSED_WORKSPACES_KEY, collapsedWorkspaces)
  }, [collapsedWorkspaces])
  const toggleWorkspace = (key: string): void => {
    setCollapsedWorkspaces((previous) => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  const retry = (): void => {
    data.refresh()
  }
  const errorNotice =
    data.error === undefined ? null : (
      <div className="ahb-hubError" role="alert">
        {t('loadFailed')}: {data.error}
        <button type="button" className="ahb-hubRetry" onClick={retry}>
          {t('refresh')}
        </button>
      </div>
    )
  const workspaceById = new Map(
    data.hub?.workspaces.map((workspace) => [workspace.id, workspace]) ?? [],
  )
  return (
    <div className="ahb-hubSidebar">
      <style>{SIDEBAR_STYLES}</style>
      <div className="ahb-hubSidebarHeader">
        <span className="ahb-hubSidebarTitle">
          {showArchived ? t('archivedCheckouts') : t('checkouts')}
        </span>
        <span className="ahb-hubHeaderActions">
          <Button
            variant="ghost"
            size="sm"
            className="ahb-hubViewToggle"
            data-active={showArchived || undefined}
            aria-pressed={showArchived}
            aria-label={showArchived ? t('backToCheckouts') : t('showArchivedCheckouts')}
            title={showArchived ? t('backToCheckouts') : t('showArchivedCheckouts')}
            onClick={() => {
              setShowArchived((value) => !value)
            }}
          >
            <IconArchiveOutlineRegular size={14} />
          </Button>
          {flowAvailable ? (
            <Button
              variant="ghost"
              size="sm"
              className="ahb-hubIconButton"
              aria-label={t('addWorkspace')}
              title={t('addWorkspace')}
              onClick={() => {
                closeFolderError()
                setFlowOpen(true)
              }}
            >
              <IconProjectAddOutlineRegular size={16} />
            </Button>
          ) : null}
        </span>
      </div>
      {renderFactorySlot('directory.browser', directoryFlow, { fallback: null })}
      {folderErrorOpen && folderError !== undefined ? (
        <Dialog
          title={t('folderErrorTitle')}
          closeLabel={t('close')}
          onClose={closeFolderError}
          footer={
            <>
              <Button variant="outline" size="sm" onClick={closeFolderError}>
                {t('cancel')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!flowAvailable}
                onClick={() => {
                  closeFolderError()
                  setFlowOpen(true)
                }}
              >
                {t('folderErrorRetry')}
              </Button>
            </>
          }
        >
          <p className="ahb-dialogText" role="alert">
            {folderError}
          </p>
        </Dialog>
      ) : null}
      {showArchived ? null : (
        <AttentionQueue
          attention={attention}
          t={t}
          now={now}
          openSession={openSession}
          useContextMenu={useContextMenu}
          useContextMenuOpener={useContextMenuOpener}
          renderFactorySlot={renderFactorySlot}
        />
      )}
      <div className="ahb-hubSidebarBody">
        {tree === undefined ? (
          data.error === undefined ? (
            <div className="ahb-hubNotice">{t('loading')}</div>
          ) : (
            errorNotice
          )
        ) : tree.workspaces.length === 0 && tree.ungrouped.length === 0 ? (
          <>
            {errorNotice}
            <div className="ahb-hubNotice">
              {showArchived ? t('noArchivedCheckouts') : t('sidebarEmpty')}
            </div>
          </>
        ) : (
          <>
            {errorNotice}
            <HoverCardGroup className="ahb-hubTree">
              {tree.workspaces.map((group) => (
                <SidebarGroup
                  key={group.id}
                  workspace={workspaceById.get(group.id)}
                  hub={data.hub}
                  title={group.title}
                  checkouts={group.checkouts}
                  waitingCount={group.waitingCount}
                  runningCount={group.runningCount}
                  unreadCount={group.unreadCount}
                  failedCount={group.failedCount}
                  expanded={!collapsedWorkspaces.has(group.id)}
                  t={t}
                  now={now}
                  onToggle={() => {
                    toggleWorkspace(group.id)
                  }}
                  openSession={openSession}
                  useContextMenu={useContextMenu}
                  useContextMenuOpener={useContextMenuOpener}
                  renderFactorySlot={renderFactorySlot}
                  showArchived={showArchived}
                />
              ))}
              {tree.ungrouped.length === 0 ? null : (
                <SidebarGroup
                  title={t('ungrouped')}
                  hub={data.hub}
                  checkouts={tree.ungrouped}
                  waitingCount={tree.ungrouped.reduce((sum, group) => sum + group.waitingCount, 0)}
                  runningCount={tree.ungrouped.reduce((sum, group) => sum + group.runningCount, 0)}
                  unreadCount={tree.ungrouped.reduce((sum, group) => sum + group.unreadCount, 0)}
                  failedCount={tree.ungrouped.reduce((sum, group) => sum + group.failedCount, 0)}
                  expanded={!collapsedWorkspaces.has(UNGROUPED_KEY)}
                  t={t}
                  now={now}
                  onToggle={() => {
                    toggleWorkspace(UNGROUPED_KEY)
                  }}
                  openSession={openSession}
                  useContextMenu={useContextMenu}
                  useContextMenuOpener={useContextMenuOpener}
                  renderFactorySlot={renderFactorySlot}
                  showArchived={showArchived}
                />
              )}
            </HoverCardGroup>
          </>
        )}
      </div>
    </div>
  )
}
