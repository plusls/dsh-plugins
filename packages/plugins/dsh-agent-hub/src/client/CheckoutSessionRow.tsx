/** 右侧 Session Panel Checkout section 的成员 Agent 行；行结构、右键菜单与悬停详情复用原生 Session Panel 约定。 */

import { useId, type ReactNode } from 'react'
import type { UseContextMenu } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { PropsRenderFactories, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { HoverCard } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { hubSessionMenuTarget, type ContextMenuOpenerHook } from './context-menu-targets.ts'
import type { SessionEntryView } from './hub-data.ts'
import { pendingKindLabel, SessionMark, sessionStateOf, sessionTimeLabel } from './session-status.tsx'

export interface CheckoutSessionRowProps {
  readonly session: SessionEntryView
  readonly now: number
  readonly t: TranslateNS<'agentHub'>
  readonly onOpen: (sessionId: string) => void
  readonly useContextMenu: UseContextMenu
  readonly useContextMenuOpener: ContextMenuOpenerHook
  readonly renderFactorySlot: PropsRenderFactories['renderFactorySlot']
  readonly forkable: boolean
  readonly pinned: boolean
}

export function CheckoutSessionRow(props: CheckoutSessionRowProps): ReactNode {
  const { session, now, t, onOpen, useContextMenu, useContextMenuOpener, renderFactorySlot, forkable, pinned } = props
  const stateView = sessionStateOf({
    pendingInteraction: session.pendingInteraction,
    running: session.running,
    unread: session.unread,
    failed: session.failed,
    cold: session.cold,
    t,
  })
  const displayTitle = session.title.length === 0 ? t('untitled') : session.title
  const target = session.blank
    ? undefined
    : hubSessionMenuTarget({
      sessionId: session.id,
      displayTitle: session.title,
      forkable,
      unread: session.unread,
      pinned,
    })
  const { getTriggerProps } = useContextMenu()
  const menuOpener = useId()
  const menuOpen = useContextMenuOpener(opener => opener === menuOpener)
  const triggerProps = target === undefined ? {} : getTriggerProps(target, { tabIndex: -1 }, menuOpener)
  const row = (
    <div data-session-panel-row='session' data-menu-open={menuOpen || undefined} {...triggerProps}>
      <button type='button' data-row-part='body'
        aria-current={session.current ? 'page' : undefined}
        onClick={() => { onOpen(session.id) }}>
        <span data-row-part='icon'>
          <span className='ahb-hubSessionSlot'>
            <SessionMark pendingInteraction={session.pendingInteraction} running={session.running}
              unread={session.unread} failed={session.failed} cold={session.cold} t={t} />
          </span>
        </span>
        <span data-row-part='content'>{displayTitle}</span>
      </button>
      {session.pendingInteraction === undefined
        ? session.blank
          ? null
          : (
            <span data-row-part='trailing' aria-hidden='true'>
              {session.adapterLabel === undefined
                ? null
                : <span className='ahb-checkoutAdapterTag'>{session.adapterLabel}</span>}
              {session.cold ? <span className='ahb-checkoutColdTag'>{t('cold')}</span> : null}
              {sessionTimeLabel(session.updatedAt, now, t)}
            </span>
          )
        : (
          <span data-row-part='trailing' className='ahb-checkoutTrailing' data-state='warning'>
            {t(pendingKindLabel(session.pendingInteraction))}
          </span>
        )}
      {target === undefined
        ? null
        : (
          <span data-row-part='menu'>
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
  if (session.adapterLabel !== undefined) lines.push(t('adapterName') + ': ' + session.adapterLabel)
  if (session.cwd !== undefined) lines.push(session.cwd)
  const details = renderFactorySlot('conversation.session.panel.details', {
    title: displayTitle,
    ...(lines.length === 0 ? {} : { lines }),
    status: stateView,
    ...(session.blank ? {} : { facts: [{ kind: 'duration', label: sessionTimeLabel(session.updatedAt, now, t) }] }),
  })
  return (
    <HoverCard
      anchor={row}
      content={details}
      grouped
      side='start'
      gap={16}
      surface='theme'
      disabled={menuOpen}
    />
  )
}
