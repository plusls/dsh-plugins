/** Hub 会话菜单的归档确认弹窗：存在运行活动时列出活动并确认停止后归档。 */

import { type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { activityText, type ActivityEntry } from './activity.ts'
import { Dialog } from './Dialog.tsx'
import { createOverlayStore, useOverlayRequest } from './overlay-store.ts'
import { useDialogAction } from './use-dialog-action.ts'

export interface SessionArchiveConfirmRequest {
  readonly sessionId: string
  readonly displayTitle: string
  readonly activity: readonly ActivityEntry[]
  readonly stopAndArchive: () => Promise<void>
}

const overlay = createOverlayStore<SessionArchiveConfirmRequest>()

export function requestSessionArchiveConfirm(request: SessionArchiveConfirmRequest): void {
  overlay.request(request)
}

export type SessionArchiveOverlayProps = PropsRuntime<'shell.overlay'> & PropsLocale<'agentHub'>

function SessionArchiveForm(props: {
  readonly request: SessionArchiveConfirmRequest
  readonly t: PropsLocale<'agentHub'>['t']
  readonly onClose: () => void
}): ReactNode {
  const { request, t, onClose } = props
  const action = useDialogAction(t)

  const confirm = (): Promise<void> => action.run(async () => {
    await request.stopAndArchive()
    onClose()
  })

  return (
    <Dialog
      title={t('archiveSessionTitle')}
      closeLabel={t('close')}
      onClose={onClose}
      closeDisabled={action.busy}
      wide
      footer={<>
        <Button variant='outline' size='sm' disabled={action.busy} onClick={() => { if (!action.busy) onClose() }}>
          {t('cancel')}
        </Button>
        <Button variant='outline' size='sm' disabled={action.busy} onClick={() => { void confirm() }}>
          {t('stopAndArchive')}
        </Button>
      </>}
    >
      <p className='ahb-dialogText'>
        {t('archiveSessionConfirmActive', { name: request.displayTitle })}
      </p>
      <ul className='ahb-dialogList'>
        {request.activity.map((entry, index) => (
          <li key={String(index)} className='ahb-dialogListItem'>
            <span className='ahb-dialogListDetail'>{activityText(entry, t)}</span>
          </li>
        ))}
      </ul>
      {action.error === undefined ? null : <p className='ahb-error' role='alert'>{action.error}</p>}
    </Dialog>
  )
}

export function SessionArchiveOverlay({ t }: SessionArchiveOverlayProps): ReactNode {
  const request = useOverlayRequest(overlay)
  if (request === undefined) return null
  return <SessionArchiveForm key={request.sessionId + '\u0000' + request.displayTitle}
    request={request} t={t} onClose={overlay.close} />
}
