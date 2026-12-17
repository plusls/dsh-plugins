/** Session Panel 的 Agent Hub section：当前 Hub Session 的 adapter 状态、Harness 配置控件与时间线条目。 */

import { createElement, useCallback, useEffect, useState, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionPanelSectionOwnerProps } from '@deepseek-ai/dsh-client-ui-session-panel/client'
import { Button, Checkbox, IconChevronDownOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { HUB_SESSION_PREFIX, timelineEntryId, type HubTimelineEntry, type PluginTimelineEntry } from '../shared/contract.ts'
import {
  configureHubSession,
  fetchHubSession,
  HubHttpError,
  type HubConfigChanges,
  type HubConfigControl,
  type HubTimelineView,
  type HubSessionState,
} from './api.ts'
import { ErrorBanner } from './ErrorBanner.tsx'
import { useHarnessTimelineRenderer } from './timeline.ts'
import { SESSION_PANEL_STYLES } from './styles.ts'

export type HubSessionPanelProps =
  & PropsRuntime<'conversation.session.panel.section'>
  & SessionPanelSectionOwnerProps
  & PropsLocale<'agentHub'>

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function statusLabel(t: TranslateNS<'agentHub'>, status: HubSessionState['status']): string {
  return status === 'running' ? t('running') : status === 'idle' ? t('idle') : t('cold')
}

interface TimelineRowProps {
  readonly view: HubTimelineView
  readonly sessionId: string
  readonly adapterId: string
  readonly t: TranslateNS<'agentHub'>
}

function statusText(t: TranslateNS<'agentHub'>, status: HubTimelineEntry['data']['status']): string {
  switch (status) {
    case 'running': return t('timelineStatusRunning')
    case 'completed': return t('timelineStatusCompleted')
    case 'failed': return t('timelineStatusFailed')
    case 'cancelled': return t('timelineStatusCancelled')
    default: return status
  }
}

function HubStandardTimelineRow(props: { readonly entry: HubTimelineEntry; readonly t: TranslateNS<'agentHub'> }): ReactNode {
  const { entry, t } = props
  return (
    <div className='ahb-timelineEntry'>
      <div className='ahb-timelineHeader'>
        <span>{entry.data.name}</span>
        <span className='ahb-muted'>{statusText(t, entry.data.status)}</span>
      </div>
      {entry.data.summary === undefined
        ? null
        : <p className='ahb-muted ahb-timelineSummary' title={entry.data.summary}>{entry.data.summary}</p>}
    </div>
  )
}

function PluginTimelineRow(props: TimelineRowProps & { readonly entry: PluginTimelineEntry }): ReactNode {
  const { view, entry, sessionId, adapterId, t } = props
  const renderer = useHarnessTimelineRenderer(adapterId, entry.kind, entry.version)
  return (
    <div className='ahb-timelineEntry'>
      <div className='ahb-timelineHeader'>
        <span className='ahb-code'>{entry.kind}</span>
        <span className='ahb-muted'>{t('version')}: {entry.version}</span>
      </div>
      {renderer === undefined
        ? <pre className='ahb-pre'>{JSON.stringify(entry.data, null, 2)}</pre>
        : createElement(renderer, { adapterId, sessionId, seq: view.seq, entry })}
    </div>
  )
}

function HarnessTimelineRow(props: TimelineRowProps): ReactNode {
  const { view, t } = props
  if (view.entry.owner === 'hub') return <HubStandardTimelineRow entry={view.entry} t={t} />
  return <PluginTimelineRow {...props} entry={view.entry} />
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
  const value = typeof current === 'string' ? current : control.defaultValue ?? ''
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
  const isHubSession = sessionId.startsWith(HUB_SESSION_PREFIX)
  const [session, setSession] = useState<HubSessionState | undefined>(undefined)
  const [loadError, setLoadError] = useState<string | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [hidden, setHidden] = useState(false)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (signal?: AbortSignal) => {
    if (!isHubSession) {
      setHidden(true)
      return
    }
    setLoading(true)
    try {
      const next = await fetchHubSession(sessionId, signal)
      setSession(next)
      setHidden(false)
      setLoadError(undefined)
    } catch (caught: unknown) {
      if (signal?.aborted === true) return
      if (caught instanceof HubHttpError && caught.status === 400) {
        // 非 Hub Session 与缺少 Hub record 都以 400 返回，这类 section 直接隐藏。
        setHidden(true)
        setSession(undefined)
        setLoadError(undefined)
      } else {
        setLoadError(errorText(caught))
      }
    } finally {
      if (signal?.aborted !== true) setLoading(false)
    }
  }, [isHubSession, sessionId])

  useEffect(() => {
    setActionError(undefined)
    const controller = new AbortController()
    void load(controller.signal)
    return () => { controller.abort() }
  }, [load])

  if (!isHubSession || hidden) return null

  const refresh = (): void => {
    setActionError(undefined)
    void load()
  }

  if (session === undefined) {
    return (
      <div className='ahb-harness'>
        <style>{SESSION_PANEL_STYLES}</style>
        {loadError === undefined
          ? <div className='ahb-panelNotice'>{t('loading')}</div>
          : <ErrorBanner message={t('loadFailed') + ': ' + loadError} />}
        <div data-session-panel-row='harness-status'>
          <span data-row-part='trailing'>
            <Button variant='ghost' size='sm' disabled={loading} onClick={refresh}>{t('refresh')}</Button>
          </span>
        </div>
      </div>
    )
  }

  const config = session.config
  const catalog = session.catalog
  const configurable = session.capabilities.configure && session.status !== 'cold' && catalog !== undefined

  const applyConfigure = async (changes: HubConfigChanges): Promise<void> => {
    setBusy(true)
    setActionError(undefined)
    try {
      setSession(await configureHubSession(sessionId, changes))
    } catch (caught: unknown) {
      setActionError(t('configureFailed') + ': ' + errorText(caught))
      await load()
    } finally {
      setBusy(false)
    }
  }

  const updateProviderOption = (key: string, value: string | boolean): void => {
    const providerOptions: Record<string, string | boolean> = { ...config.providerOptions }
    providerOptions[key] = value
    void applyConfigure({ providerOptions })
  }

  const controls = catalog?.controls ?? []
  return (
    <div className='ahb-harness'>
      <style>{SESSION_PANEL_STYLES}</style>
      {loadError === undefined ? null : <ErrorBanner message={t('loadFailed') + ': ' + loadError} />}
      {actionError === undefined ? null : <ErrorBanner message={actionError} />}
      <div data-session-panel-row='harness-status'>
        <span data-row-part='body'>
          <span className='ahb-harnessStatus'>
            <span className='ahb-code'>{session.adapterId}</span>
            <span className='ahb-muted'>{statusLabel(t, session.status)}</span>
          </span>
        </span>
        <span data-row-part='trailing'>
          <Button variant='ghost' size='sm' disabled={loading || busy} onClick={refresh}>{t('refresh')}</Button>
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
      <div className='ahb-harnessSection'>
        <div className='ahb-harnessFieldLabel'>{t('timeline')}</div>
        {session.timeline.length === 0
          ? <p className='ahb-harnessHint'>{t('noTimeline')}</p>
          : (
            <div className='ahb-timelineList'>
              {session.timeline.map(view => (
                <HarnessTimelineRow key={timelineEntryId(view.entry)} view={view} sessionId={sessionId}
                  adapterId={session.adapterId} t={t} />
              ))}
            </div>
          )}
      </div>
    </div>
  )
}
