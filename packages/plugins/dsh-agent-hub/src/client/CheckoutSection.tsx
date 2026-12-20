/** Session Panel 的 Checkout section：当前 Checkout 概览与成员 Agent 列表，交互对齐原生 Subagents 面板。 */

import { useEffect, useId, useState, type ReactNode } from 'react'
import type {
  InjectFace,
  PropsLocale,
  PropsRenderFactories,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionPanelSectionOwnerProps } from '@deepseek-ai/dsh-client-ui-session-panel/client'
import {
  HoverCardGroup,
  IconBranchOutlineRegular,
  IconPlusOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { beginHubDraftSession } from './api.ts'
import { CheckoutSessionRow } from './CheckoutSessionRow.tsx'
import { checkoutMenuTarget, type ContextMenuOpenerHooks } from './context-menu-targets.ts'
import { ErrorBanner } from './ErrorBanner.tsx'
import { checkoutDisplayTitle, mainViewSessionIds, sessionEntries, useHubData } from './hub-data.ts'
import { CHECKOUT_SECTION_STYLES } from './styles.ts'
import { useNow } from './use-now.ts'

const FOLD_LIMIT = 5

export interface AgentHubCheckoutSectionInjected {
  readonly openSession: (sessionId: string) => void
  readonly hooks: ContextMenuOpenerHooks
}

export type AgentHubCheckoutSectionProps = PropsRuntime<'conversation.session.panel.section'> &
  SessionPanelSectionOwnerProps &
  PropsLocale<'agentHub'> &
  PropsRenderFactories &
  InjectFace<AgentHubCheckoutSectionInjected>

function CheckoutSectionBody(props: AgentHubCheckoutSectionProps): ReactNode {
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
  const current = data.sessions.byId[sessionId]
  const hidden = current?.origin === 'subagent' || current?.origin === 'side'
  const checkout =
    data.hub === undefined
      ? undefined
      : data.hub.checkouts.find((candidate) => candidate.sessionIds.includes(sessionId))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [unfolded, setUnfolded] = useState(false)
  const { getTriggerProps } = useContextMenu()
  const menuOpener = useId()
  const menuOpen = useContextMenuOpener((opener) => opener === menuOpener)
  useEffect(() => {
    setUnfolded(false)
  }, [checkout?.id])
  if (hidden) return null
  if (checkout === undefined) {
    if (data.hub !== undefined) return null
    return (
      <div className="ahb-checkoutSection">
        <style>{CHECKOUT_SECTION_STYLES}</style>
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
  const entries = sessionEntries(
    checkout.sessionIds,
    data.sessions,
    data.archivedSessionIds,
    mainViewSessionIds(data.sessions),
    data.sessionStatuses,
    data.hub,
  )
  const title = checkoutDisplayTitle(checkout, data.sessions)
  const foldable = entries.length > FOLD_LIMIT + 1
  const shownEntries = foldable && !unfolded ? entries.slice(0, FOLD_LIMIT) : entries
  const foldLabel = unfolded
    ? t('showLessAgents')
    : t('showMoreAgents', { n: entries.length - FOLD_LIMIT })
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
  const checkoutTarget = checkoutMenuTarget({
    checkoutId: checkout.id,
    title: checkout.title,
    displayTitle: title,
    path: checkout.path,
    kind: checkout.kind,
    archived: checkout.archived,
  })
  const checkoutTriggerProps = getTriggerProps(checkoutTarget, { tabIndex: -1 }, menuOpener)
  return (
    <div className="ahb-checkoutSection">
      <style>{CHECKOUT_SECTION_STYLES}</style>
      <div
        data-session-panel-row="checkout"
        data-menu-open={menuOpen || undefined}
        {...checkoutTriggerProps}
      >
        <span data-row-part="body">
          <span data-row-part="icon">
            <span className="ahb-checkoutIcon">
              <IconBranchOutlineRegular size={16} />
            </span>
          </span>
          <span data-row-part="lines">
            <span data-row-part="content">{title}</span>
            <span data-row-part="detail" title={checkout.path}>
              {checkout.path}
            </span>
          </span>
        </span>
        <span data-row-part="menu">
          {renderFactorySlot('contextMenu.button', {
            target: checkoutTarget,
            label: t('checkoutActionsAria', { name: title }),
            size: 'row',
            opener: menuOpener,
          })}
          <button
            type="button"
            title={t('newSessionInCheckout', { name: title })}
            aria-label={t('newSessionInCheckout', { name: title })}
            disabled={busy}
            onClick={() => {
              void createSession()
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
      <HoverCardGroup className="ahb-checkoutRows">
        {entries.length === 0 ? (
          <div className="ahb-panelNotice">{t('checkoutSectionEmpty')}</div>
        ) : (
          shownEntries.map((entry) => (
            <CheckoutSessionRow
              key={entry.id}
              session={entry}
              now={now}
              t={t}
              onOpen={openSession}
              useContextMenu={useContextMenu}
              useContextMenuOpener={useContextMenuOpener}
              renderFactorySlot={renderFactorySlot}
            />
          ))
        )}
      </HoverCardGroup>
      {foldable
        ? renderFactorySlot('conversation.session.panel.fold', {
            expanded: unfolded,
            label: foldLabel,
            name: t('foldAgentsName', { label: foldLabel }),
            onToggle: () => {
              setUnfolded((value) => !value)
            },
          })
        : null}
    </div>
  )
}

export type AgentHubCheckoutProgressProps =
  PropsRuntime<'conversation.session.panel.section.actions'> & PropsLocale<'agentHub'>

export function AgentHubCheckoutProgress(props: AgentHubCheckoutProgressProps): ReactNode {
  const { sessionId, t, useSessions, useSessionStatus, useWorkspaces } = props
  const sessions = useSessions((state) => state)
  const workspaces = useWorkspaces((state) => state)
  const sessionStatuses = useSessionStatus((state) => state)
  const data = useHubData(sessions, workspaces, sessionStatuses)
  const current = data.sessions.byId[sessionId]
  if (current?.origin === 'subagent' || current?.origin === 'side') return null
  const checkout = data.hub?.checkouts.find((candidate) => candidate.sessionIds.includes(sessionId))
  if (checkout === undefined) return null
  const entries = sessionEntries(
    checkout.sessionIds,
    data.sessions,
    data.archivedSessionIds,
    mainViewSessionIds(data.sessions),
    data.sessionStatuses,
    data.hub,
  )
  if (entries.length === 0) return null
  const waiting = entries.filter((entry) => entry.pendingInteraction !== undefined).length
  const running = entries.filter(
    (entry) => entry.pendingInteraction === undefined && entry.running,
  ).length
  const idle = entries.length - waiting - running
  const parts = [
    ...(waiting > 0 ? [t('checkoutProgressWaiting', { n: waiting })] : []),
    ...(running > 0 ? [t('checkoutProgressRunning', { n: running })] : []),
    ...(idle > 0 ? [t('checkoutProgressIdle', { n: idle })] : []),
  ]
  return <span className="ahb-checkoutProgress">{parts.join('\u2002·\u2002')}</span>
}

export function AgentHubCheckoutSection(props: AgentHubCheckoutSectionProps): ReactNode {
  return <CheckoutSectionBody {...props} />
}
