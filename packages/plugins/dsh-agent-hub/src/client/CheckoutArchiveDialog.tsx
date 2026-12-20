/** Checkout 级联归档确认弹窗：预览成员活动、停止活动并归档、取消。 */

import { type ReactNode } from 'react'
import type {
  PropsLocale,
  PropsRuntime,
  TranslateNS,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  previewHubCheckoutArchive,
  setHubCheckoutArchived,
  type HubCheckoutArchivePreview,
} from './api.ts'
import { activityText } from './activity.ts'
import type { AgentHubCheckoutMenuTarget } from './context-menu-targets.ts'
import { Dialog } from './Dialog.tsx'
import { createOverlayStore, useOverlayRequest } from './overlay-store.ts'
import { useDialogAction } from './use-dialog-action.ts'

export interface CheckoutArchiveFlowOptions {
  readonly t: TranslateNS<'agentHub'>
  readonly sessionTitle: (sessionId: string) => string
  readonly notify?: (text: string, success?: boolean) => void
}

interface CheckoutArchiveDialogState {
  readonly target: AgentHubCheckoutMenuTarget
  readonly preview: HubCheckoutArchivePreview
  readonly titles: ReadonlyMap<string, string>
  readonly options: CheckoutArchiveFlowOptions
}

const overlay = createOverlayStore<CheckoutArchiveDialogState>()

/**
 * 统一的 Checkout 归档/取消归档入口：取消归档直接调用；归档前读取预览，
 * 空闲本地 Checkout 直接归档，存在活动或 worktree Checkout 时打开确认弹窗。
 */
export async function toggleCheckoutArchive(
  target: AgentHubCheckoutMenuTarget,
  options: CheckoutArchiveFlowOptions,
): Promise<'completed' | 'confirm'> {
  if (target.archived) {
    await setHubCheckoutArchived(target.checkoutId, false)
    options.notify?.(options.t('unarchiveCheckoutDone'), true)
    return 'completed'
  }
  const preview = await previewHubCheckoutArchive(target.checkoutId)
  if (preview.active.length === 0 && target.kind !== 'worktree') {
    await setHubCheckoutArchived(target.checkoutId, true)
    options.notify?.(options.t('archiveCheckoutDone'), true)
    return 'completed'
  }
  const titles = new Map(
    preview.active.map((entry) => [entry.sessionId, options.sessionTitle(entry.sessionId)]),
  )
  overlay.request({ target, preview, titles, options })
  return 'confirm'
}

function CheckoutArchiveForm(props: {
  readonly state: CheckoutArchiveDialogState
  readonly onClose: () => void
}): ReactNode {
  const { state, onClose } = props
  const { target, preview, titles, options } = state
  const { t } = options
  const action = useDialogAction(t)

  const confirm = (): Promise<void> =>
    action.run(async () => {
      await setHubCheckoutArchived(target.checkoutId, true, { stopActivity: true })
      options.notify?.(t('archiveCheckoutDone'), true)
      onClose()
    })

  const cancel = (): void => {
    if (!action.busy) onClose()
  }

  return (
    <Dialog
      title={t('archiveCheckoutTitle')}
      closeLabel={t('close')}
      onClose={onClose}
      closeDisabled={action.busy}
      wide
      footer={
        <>
          <Button variant="outline" size="sm" disabled={action.busy} onClick={cancel}>
            {t('cancel')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={action.busy}
            onClick={() => {
              void confirm()
            }}
          >
            {preview.active.length > 0 ? t('stopAndArchive') : t('archive')}
          </Button>
        </>
      }
    >
      <p className="ahb-dialogText">
        {preview.active.length > 0
          ? t('archiveCheckoutConfirmActive', {
              name: target.displayTitle,
              n: preview.active.length,
            })
          : t('archiveCheckoutConfirm', { name: target.displayTitle })}
      </p>
      {preview.active.length === 0 ? null : (
        <ul className="ahb-dialogList">
          {preview.active.map((entry) => (
            <li key={entry.sessionId} className="ahb-dialogListItem">
              <span className="ahb-dialogListTitle">
                {titles.get(entry.sessionId) ?? entry.sessionId}
              </span>
              <span className="ahb-dialogListDetail">
                {entry.activities.map((activity) => activityText(activity, t)).join('；')}
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="ahb-dialogText">
        {t('archiveCheckoutMembers', { n: preview.sessionIds.length })}
      </p>
      {target.kind === 'worktree' ? (
        <p className="ahb-dialogHint">{t('archiveCheckoutWorktreeHint')}</p>
      ) : null}
      {action.error === undefined ? null : (
        <p className="ahb-error" role="alert">
          {action.error}
        </p>
      )}
    </Dialog>
  )
}

export type CheckoutArchiveOverlayProps = PropsRuntime<'shell.overlay'> & PropsLocale<'agentHub'>

export function CheckoutArchiveOverlay(_props: CheckoutArchiveOverlayProps): ReactNode {
  const state = useOverlayRequest(overlay)
  if (state === undefined) return null
  return <CheckoutArchiveForm state={state} onClose={overlay.close} />
}
