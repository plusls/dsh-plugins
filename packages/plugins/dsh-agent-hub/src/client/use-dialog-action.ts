/** 对话框异步操作的共享状态：busy、错误提示与执行包装。 */

import { useState } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'

export interface DialogAction {
  readonly busy: boolean
  readonly error: string | undefined
  readonly clearError: () => void
  readonly run: (action: () => Promise<void>) => Promise<void>
}

export function useDialogAction(t: TranslateNS<'agentHub'>): DialogAction {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const clearError = (): void => {
    setError(undefined)
  }
  const run = async (action: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(undefined)
    try {
      await action()
    } catch (caught: unknown) {
      setError(
        t('actionFailed') + ': ' + (caught instanceof Error ? caught.message : String(caught)),
      )
      setBusy(false)
    }
  }
  return { busy, error, clearError, run }
}
