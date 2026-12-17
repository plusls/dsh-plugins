/** Checkout 重命名对话框：通过 shell.overlay 渲染，供侧栏与右侧面板的右键菜单共用。 */

import type { ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { renameHubCheckout } from './api.ts'
import { createOverlayStore, useOverlayRequest } from './overlay-store.ts'
import { RenameDialog } from './RenameDialog.tsx'

export interface CheckoutRenameRequest {
  readonly checkoutId: string
  readonly title: string | null
  readonly displayTitle: string
}

const overlay = createOverlayStore<CheckoutRenameRequest>()

export function requestCheckoutRename(request: CheckoutRenameRequest): void {
  overlay.request(request)
}

export type CheckoutRenameOverlayProps = PropsRuntime<'shell.overlay'> & PropsLocale<'agentHub'>

export function CheckoutRenameOverlay({ t }: CheckoutRenameOverlayProps): ReactNode {
  const request = useOverlayRequest(overlay)
  if (request === undefined) return null
  return (
    <RenameDialog
      key={request.checkoutId + '\u0000' + request.displayTitle}
      title={t('renameCheckoutTitle')}
      fieldLabel={t('checkoutTitle')}
      initialValue={request.title ?? request.displayTitle}
      t={t}
      onClose={overlay.close}
      onSubmit={async (title) => {
        await renameHubCheckout(request.checkoutId, title)
        overlay.close()
      }}
      actionLabel={t('followSessionTitle')}
      onAction={async () => {
        await renameHubCheckout(request.checkoutId, null)
        overlay.close()
      }}
    />
  )
}
