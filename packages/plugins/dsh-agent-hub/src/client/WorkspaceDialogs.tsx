/** Workspace 重命名与删除弹窗：通过 shell.overlay 渲染，动作由菜单注入。 */

import type { ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { Dialog } from './Dialog.tsx'
import { createOverlayStore, useOverlayRequest } from './overlay-store.ts'
import { RenameDialog } from './RenameDialog.tsx'
import { useDialogAction } from './use-dialog-action.ts'

export interface WorkspaceRenameRequest {
  readonly workspaceId: string
  readonly title: string
  readonly displayTitle: string
  readonly submit: (title: string) => Promise<void>
}

export interface WorkspaceDeleteRequest {
  readonly workspaceId: string
  readonly displayTitle: string
  readonly path: string
  readonly submit: () => Promise<void>
}

type WorkspaceDialogRequest =
  | ({ readonly kind: 'rename' } & WorkspaceRenameRequest)
  | ({ readonly kind: 'delete' } & WorkspaceDeleteRequest)

const overlay = createOverlayStore<WorkspaceDialogRequest>()

export function requestWorkspaceRename(request: WorkspaceRenameRequest): void {
  overlay.request({ kind: 'rename', ...request })
}

export function requestWorkspaceDelete(request: WorkspaceDeleteRequest): void {
  overlay.request({ kind: 'delete', ...request })
}

export type WorkspaceDialogOverlayProps = PropsRuntime<'shell.overlay'> & PropsLocale<'agentHub'>

function WorkspaceDeleteForm(props: {
  readonly request: WorkspaceDialogRequest & { readonly kind: 'delete' }
  readonly t: PropsLocale<'agentHub'>['t']
  readonly onClose: () => void
}): ReactNode {
  const { request, t, onClose } = props
  const action = useDialogAction(t)
  const confirm = (): Promise<void> =>
    action.run(async () => {
      await request.submit()
      onClose()
    })
  return (
    <Dialog
      title={t('deleteWorkspace')}
      closeLabel={t('close')}
      onClose={onClose}
      closeDisabled={action.busy}
      footer={
        <>
          <Button
            variant="outline"
            size="sm"
            disabled={action.busy}
            onClick={() => {
              if (!action.busy) onClose()
            }}
          >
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
            {t('deleteWorkspace')}
          </Button>
        </>
      }
    >
      <p className="ahb-dialogText">
        {t('deleteWorkspaceConfirm', { name: request.displayTitle })}
      </p>
      <p className="ahb-dialogHint ahb-code ahb-wrap">{request.path}</p>
      {action.error === undefined ? null : (
        <p className="ahb-error" role="alert">
          {action.error}
        </p>
      )}
    </Dialog>
  )
}

export function WorkspaceDialogOverlay({ t }: WorkspaceDialogOverlayProps): ReactNode {
  const request = useOverlayRequest(overlay)
  if (request === undefined) return null
  if (request.kind === 'rename') {
    return (
      <RenameDialog
        key={request.workspaceId + '\u0000' + request.title}
        title={t('renameWorkspaceTitle')}
        fieldLabel={t('workspaceName')}
        initialValue={request.title}
        t={t}
        onClose={overlay.close}
        onSubmit={async (value) => {
          await request.submit(value.trim())
          overlay.close()
        }}
      />
    )
  }
  return (
    <WorkspaceDeleteForm
      key={request.workspaceId}
      request={request}
      t={t}
      onClose={overlay.close}
    />
  )
}
