/** Hub 接管 Hero 工作区：草稿会话与已绑定 Checkout 的会话显示锁定标签，其余会话委托原生选择器。 */

import { useEffect, useLayoutEffect, type ReactNode } from 'react'
import type {
  PropsLocale,
  PropsRenderFactories,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { EmptyWorkspaceOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { IconFolderOpenRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  checkoutDisplayTitle,
  checkoutOfSession,
  draftOfSession,
  mainViewSessionId,
  useHubData,
  workspaceTitleOf,
} from './hub-data.ts'
import { NEW_CHECKOUT_STYLES } from './styles.ts'

function LockIcon(): ReactNode {
  return (
    <svg
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      strokeWidth="1.2"
      aria-hidden="true"
    >
      <rect x="3.2" y="7" width="9.6" height="6.8" rx="1.4" stroke="currentColor" />
      <path d="M5.4 7V5.3a2.6 2.6 0 0 1 5.2 0V7" stroke="currentColor" strokeLinecap="round" />
    </svg>
  )
}

export type HubWorkspacePickerProps = PropsRuntime<'conversation.hero.workspace'> &
  PropsLocale<'agentHub'> &
  PropsRenderFactories

export function HubWorkspacePicker(props: HubWorkspacePickerProps): ReactNode {
  const {
    open,
    anchorRef,
    selectedId,
    onPick,
    onClose,
    renderFactorySlot,
    t,
    useSessions,
    useWorkspaces,
    useSessionStatus,
  } = props
  const sessions = useSessions((state) => state)
  const workspaces = useWorkspaces((state) => state)
  const sessionStatuses = useSessionStatus((state) => state)
  const data = useHubData(sessions, workspaces, sessionStatuses)
  const current = mainViewSessionId(sessions)
  const checkout = current === undefined ? undefined : checkoutOfSession(data.hub, current)
  const draft = current === undefined ? undefined : draftOfSession(data.hub, current)
  const locked = checkout !== undefined || draft !== undefined
  const draftTarget = draft?.target
  const draftCheckout =
    draftTarget?.kind === 'existing-checkout'
      ? data.hub?.checkouts.find((candidate) => candidate.id === draftTarget.checkoutId)
      : undefined

  useEffect(() => {
    if (locked && open) onClose()
  }, [locked, open, onClose])

  useLayoutEffect(() => {
    if (!locked) return undefined
    const element = anchorRef?.current
    if (element === null || element === undefined) return undefined
    const previous = element.style.display
    element.style.display = 'none'
    return () => {
      element.style.display = previous
    }
  }, [locked, anchorRef, current])

  if (!locked) {
    const pickerInput: EmptyWorkspaceOwnerProps = {
      open,
      ...(anchorRef === undefined ? {} : { anchorRef }),
      ...(selectedId === undefined ? {} : { selectedId }),
      onPick,
      onClose,
    }
    return renderFactorySlot('workspace.picker', pickerInput)
  }

  const draftWorkspaceId =
    draft?.target.kind === 'new-checkout' ? draft.target.workspaceId : undefined
  const workspaceId = checkout?.workspaceId ?? draftCheckout?.workspaceId ?? draftWorkspaceId
  const workspace =
    workspaceId === undefined
      ? undefined
      : data.hub?.workspaces.find((candidate) => candidate.id === workspaceId)
  const workspaceTitle = workspaceTitleOf(data.hub, workspaceId)
  const tail =
    checkout !== undefined
      ? checkoutDisplayTitle(checkout, sessions)
      : draftCheckout !== undefined
        ? checkoutDisplayTitle(draftCheckout, sessions)
        : t('newCheckoutLabel')
  const label = workspaceTitle === undefined ? tail : workspaceTitle + ' / ' + tail
  const tooltip = [
    checkout?.path ?? draftCheckout?.path ?? workspace?.path,
    t('workspaceLockedHint'),
  ]
    .filter((part): part is string => part !== undefined && part.length > 0)
    .join('\n')
  return (
    <>
      <style>{NEW_CHECKOUT_STYLES}</style>
      <span className="ahb-heroWorkspaceChip" data-locked="true" aria-label={label} title={tooltip}>
        <span className="ahb-heroWorkspaceFolder">
          <IconFolderOpenRegular size={16} />
        </span>
        <span className="ahb-heroWorkspaceLabel">{label}</span>
        <span className="ahb-heroWorkspaceLock" aria-hidden="true">
          <LockIcon />
        </span>
      </span>
    </>
  )
}
