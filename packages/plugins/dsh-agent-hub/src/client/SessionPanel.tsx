/** Session Panel 的 Agent Hub section：当前 Hub Session 的 adapter 状态与刷新。 */

import type { ReactNode } from 'react'
import type {
  PropsLocale,
  PropsRuntime,
  TranslateNS,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionPanelSectionOwnerProps } from '@deepseek-ai/dsh-client-ui-session-panel/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HubSessionState } from './api.ts'
import { ErrorBanner } from './ErrorBanner.tsx'
import { SESSION_PANEL_STYLES } from './styles.ts'
import { useHubSessionState } from './useHubSession.ts'
import { isHubAdapterSession, useHubStateSnapshot } from './hub-data.ts'

export type HubSessionPanelProps = PropsRuntime<'conversation.session.panel.section'> &
  SessionPanelSectionOwnerProps &
  PropsLocale<'agentHub'>

function statusLabel(t: TranslateNS<'agentHub'>, status: HubSessionState['status']): string {
  return status === 'running' ? t('running') : status === 'idle' ? t('idle') : t('cold')
}

export function AgentHubSessionPanel(props: HubSessionPanelProps): ReactNode {
  const { sessionId, t } = props
  const hubState = useHubStateSnapshot()
  const isHubSession = isHubAdapterSession(hubState, sessionId)
  const { session, error, errorStatus, loading, refresh } = useHubSessionState(
    sessionId,
    isHubSession,
  )
  const refreshNow = (): void => {
    void refresh()
  }

  // 非 Hub Session 与缺少 Hub record 以 404 返回，这类 section 直接隐藏；其他错误显示横幅便于刷新重试。
  if (!isHubSession || errorStatus === 404) return null

  if (session === undefined) {
    return (
      <div className="ahb-harness">
        <style>{SESSION_PANEL_STYLES}</style>
        {error === undefined ? (
          <div className="ahb-panelNotice">{t('loading')}</div>
        ) : (
          <ErrorBanner message={t('loadFailed') + ': ' + error} />
        )}
        <div data-session-panel-row="harness-status">
          <span data-row-part="trailing">
            <Button variant="ghost" size="sm" disabled={loading} onClick={refreshNow}>
              {t('refresh')}
            </Button>
          </span>
        </div>
      </div>
    )
  }

  return (
    <div className="ahb-harness">
      <style>{SESSION_PANEL_STYLES}</style>
      {error === undefined ? null : <ErrorBanner message={t('loadFailed') + ': ' + error} />}
      <div data-session-panel-row="harness-status">
        <span data-row-part="body">
          <span className="ahb-harnessStatus">
            <span className="ahb-code">{session.adapterId}</span>
            <span className="ahb-muted">{statusLabel(t, session.status)}</span>
          </span>
        </span>
        <span data-row-part="trailing">
          <Button variant="ghost" size="sm" disabled={loading} onClick={refreshNow}>
            {t('refresh')}
          </Button>
        </span>
      </div>
    </div>
  )
}
