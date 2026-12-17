/** Hub 会话菜单的重命名对话框：通过 shell.overlay 渲染，调用方提供提交逻辑。 */

import type { ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createOverlayStore, useOverlayRequest } from './overlay-store.ts'
import { RenameDialog } from './RenameDialog.tsx'

export interface SessionRenameRequest {
  readonly sessionId: string
  readonly displayTitle: string
  readonly submit: (title: string) => Promise<void>
}

const overlay = createOverlayStore<SessionRenameRequest>()

export function requestSessionRename(request: SessionRenameRequest): void {
  overlay.request(request)
}

export type SessionRenameOverlayProps = PropsRuntime<'shell.overlay'> & PropsLocale<'agentHub'>

export function SessionRenameOverlay({ t }: SessionRenameOverlayProps): ReactNode {
  const request = useOverlayRequest(overlay)
  if (request === undefined) return null
  return (
    <RenameDialog
      key={request.sessionId + '\u0000' + request.displayTitle}
      title={t('renameSessionTitle')}
      fieldLabel={t('sessionTitle')}
      initialValue={request.displayTitle}
      t={t}
      onClose={overlay.close}
      onSubmit={async (title) => {
        await request.submit(title)
        overlay.close()
      }}
    />
  )
}
