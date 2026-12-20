/** 面板错误提示条：可附带刷新动作，统一 Session Panel 与侧栏 section 的错误外观。 */

import type { ReactNode } from 'react'

export interface ErrorBannerProps {
  readonly message: string
  readonly refreshLabel?: string | undefined
  readonly onRefresh?: (() => void) | undefined
}

export function ErrorBanner(props: ErrorBannerProps): ReactNode {
  const { message, refreshLabel, onRefresh } = props
  return (
    <div className="ahb-panelError" role="alert">
      {message}
      {refreshLabel === undefined || onRefresh === undefined ? null : (
        <button type="button" className="ahb-panelErrorAction" onClick={onRefresh}>
          {refreshLabel}
        </button>
      )}
    </div>
  )
}
