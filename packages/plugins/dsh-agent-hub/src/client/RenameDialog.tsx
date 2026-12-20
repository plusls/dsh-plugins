/** 重命名对话框表单：共享输入焦点、提交与可选附加动作。 */

import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Dialog } from './Dialog.tsx'
import { useDialogAction } from './use-dialog-action.ts'

export interface RenameDialogProps {
  readonly title: string
  readonly fieldLabel: string
  readonly initialValue: string
  readonly t: TranslateNS<'agentHub'>
  readonly onClose: () => void
  readonly onSubmit: (value: string) => Promise<void>
  readonly actionLabel?: string | undefined
  readonly onAction?: (() => Promise<void>) | undefined
}

export function RenameDialog(props: RenameDialogProps): ReactNode {
  const { title, fieldLabel, initialValue, t, onClose, onSubmit, actionLabel, onAction } = props
  const [draft, setDraft] = useState(initialValue)
  const action = useDialogAction(t)
  const inputRef = useRef<HTMLInputElement>(null)
  const formId = useId()

  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  const submit = (): Promise<void> => action.run(() => onSubmit(draft))
  const runAction = onAction === undefined ? undefined : (): Promise<void> => action.run(onAction)
  const close = (): void => {
    if (!action.busy) onClose()
  }

  return (
    <Dialog
      title={title}
      closeLabel={t('close')}
      onClose={onClose}
      closeDisabled={action.busy}
      footer={
        <>
          <Button variant="outline" size="sm" disabled={action.busy} onClick={close}>
            {t('cancel')}
          </Button>
          <Button variant="outline" size="sm" type="submit" form={formId} disabled={action.busy}>
            {t('save')}
          </Button>
          {actionLabel === undefined || runAction === undefined ? null : (
            <Button
              variant="outline"
              size="sm"
              disabled={action.busy}
              onClick={() => {
                void runAction()
              }}
            >
              {actionLabel}
            </Button>
          )}
        </>
      }
    >
      <form
        id={formId}
        className="ahb-dialogForm"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <label className="ahb-dialogField">
          <span>{fieldLabel}</span>
          <Input
            ref={inputRef}
            className="ahb-dialogInput"
            type="text"
            value={draft}
            disabled={action.busy}
            aria-label={fieldLabel}
            onChange={(event) => {
              setDraft(event.currentTarget.value)
              action.clearError()
            }}
          />
        </label>
        {action.error === undefined ? null : (
          <p className="ahb-error" role="alert">
            {action.error}
          </p>
        )}
      </form>
    </Dialog>
  )
}
