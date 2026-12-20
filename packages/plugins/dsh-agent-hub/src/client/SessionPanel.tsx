/** Session Panel 的 Agent Hub section：当前 Hub Session 的 adapter 状态、Harness 配置控件与时间线条目。 */

import { useEffect, useState, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionPanelSectionOwnerProps } from '@deepseek-ai/dsh-client-ui-session-panel/client'
import { Button, Checkbox, IconChevronDownOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { configureHubSession, type HubConfigChanges, type HubConfigControl, type HubSessionState } from './api.ts'
import { ErrorBanner } from './ErrorBanner.tsx'
import { SESSION_PANEL_STYLES } from './styles.ts'
import { useHubSessionState } from './useHubSession.ts'
import { errorText } from '../shared/error-text.ts'
import { isHubAdapterSession, useHubStateSnapshot } from './hub-data.ts'

export type HubSessionPanelProps =
  & PropsRuntime<'conversation.session.panel.section'>
  & SessionPanelSectionOwnerProps
  & PropsLocale<'agentHub'>

function statusLabel(t: TranslateNS<'agentHub'>, status: HubSessionState['status']): string {
  return status === 'running' ? t('running') : status === 'idle' ? t('idle') : t('cold')
}

interface ControlProps {
  readonly control: HubConfigControl
  readonly config: HubSessionState['config']
  readonly disabled: boolean
  readonly onChange: (key: string, value: string | boolean) => void
}

function ConfigControl(props: ControlProps): ReactNode {
  const { control, config, disabled, onChange } = props
  const current = config.providerOptions[control.key]
  if (control.type === 'toggle') {
    const checked = typeof current === 'boolean' ? current : control.defaultValue ?? false
    return (
      <div className='ahb-harnessField'>
        <Checkbox checked={checked} disabled={disabled} label={control.label}
          title={control.description} className='ahb-harnessCheck'
          onChange={(next) => { onChange(control.key, next) }} />
        {control.description === undefined ? null : <p className='ahb-harnessHint'>{control.description}</p>}
      </div>
    )
  }
  const value = typeof current === 'string' ? current : control.defaultValue ?? control.choices[0]?.value
  const id = 'ahb-harness-control-' + control.key
  return (
    <div className='ahb-harnessField'>
      <label className='ahb-harnessFieldLabel' htmlFor={id}>{control.label}</label>
      <span className='ahb-harnessSelectWrap'>
        <select id={id} className='ahb-harnessSelect' value={value} disabled={disabled} title={control.description}
          onChange={(event) => { onChange(control.key, event.currentTarget.value) }}>
          {control.choices.map(choice => (
            <option key={choice.value} value={choice.value} title={choice.description}>{choice.label}</option>
          ))}
        </select>
        <span className='ahb-harnessSelectChevron' aria-hidden='true'><IconChevronDownOutlineRegular size={12} /></span>
      </span>
      {control.description === undefined ? null : <p className='ahb-harnessHint'>{control.description}</p>}
    </div>
  )
}
export function AgentHubSessionPanel(props: HubSessionPanelProps): ReactNode {
  const { sessionId, t } = props
  const hubState = useHubStateSnapshot()
  const isHubSession = isHubAdapterSession(hubState, sessionId)
  const { session, error, errorStatus, loading, refresh } = useHubSessionState(sessionId, isHubSession)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setActionError(undefined)
  }, [sessionId])

  // 非 Hub Session 与缺少 Hub record 以 404 返回，这类 section 直接隐藏；其他错误显示横幅便于刷新重试。
  if (!isHubSession || errorStatus === 404) return null

  const refreshNow = (): void => {
    setActionError(undefined)
    void refresh()
  }

  if (session === undefined) {
    return (
      <div className='ahb-harness'>
        <style>{SESSION_PANEL_STYLES}</style>
        {error === undefined
          ? <div className='ahb-panelNotice'>{t('loading')}</div>
          : <ErrorBanner message={t('loadFailed') + ': ' + error} />}
        <div data-session-panel-row='harness-status'>
          <span data-row-part='trailing'>
            <Button variant='ghost' size='sm' disabled={loading} onClick={refreshNow}>{t('refresh')}</Button>
          </span>
        </div>
      </div>
    )
  }

  const config = session.config
  const configurable = session.status !== 'cold' && session.capabilities.configure

  const applyConfigure = async (changes: HubConfigChanges): Promise<void> => {
    setBusy(true)
    setActionError(undefined)
    try {
      await configureHubSession(sessionId, changes)
    } catch (caught: unknown) {
      setActionError(t('configureFailed') + ': ' + errorText(caught))
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  const updateProviderOption = (key: string, value: string | boolean): void => {
    const providerOptions: Record<string, string | boolean> = { ...config.providerOptions }
    providerOptions[key] = value
    void applyConfigure({ providerOptions })
  }

  const controls = session.status === 'cold' ? [] : session.catalog.controls
  return (
    <div className='ahb-harness'>
      <style>{SESSION_PANEL_STYLES}</style>
      {error === undefined ? null : <ErrorBanner message={t('loadFailed') + ': ' + error} />}
      {actionError === undefined ? null : <ErrorBanner message={actionError} />}
      <div data-session-panel-row='harness-status'>
        <span data-row-part='body'>
          <span className='ahb-harnessStatus'>
            <span className='ahb-code'>{session.adapterId}</span>
            <span className='ahb-muted'>{statusLabel(t, session.status)}</span>
          </span>
        </span>
        <span data-row-part='trailing'>
          <Button variant='ghost' size='sm' disabled={loading || busy} onClick={refreshNow}>{t('refresh')}</Button>
        </span>
      </div>
      {controls.length === 0
        ? null
        : (
          <div className='ahb-harnessFields'>
            {controls.map(control => (
              <ConfigControl key={control.key} control={control} config={config} disabled={!configurable || busy}
                onChange={updateProviderOption} />
            ))}
          </div>
        )}
    </div>
  )
}
