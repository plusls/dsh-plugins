/** Hub 原生风格对话框外壳：复用 ui-primitives Modal，只保留 Hub 业务内容布局。 */

import type { ReactNode } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { CHECKOUT_DIALOG_STYLES } from './styles.ts'

export interface DialogProps {
  readonly title: string
  readonly closeLabel: string
  readonly onClose: () => void
  readonly closeDisabled?: boolean
  readonly wide?: boolean
  readonly children: ReactNode
  readonly footer?: ReactNode
}

export function Dialog(props: DialogProps): ReactNode {
  const {
    title,
    closeLabel,
    onClose,
    closeDisabled = false,
    wide = false,
    children,
    footer,
  } = props
  const close = (): void => {
    if (!closeDisabled) onClose()
  }
  return (
    <>
      <style>{CHECKOUT_DIALOG_STYLES}</style>
      <Modal
        open
        title={title}
        closeLabel={closeLabel}
        onClose={close}
        {...(wide ? { className: 'ahb-dialogWide' } : {})}
        footer={footer}
      >
        <div className="ahb-dialogBody">{children}</div>
      </Modal>
    </>
  )
}
