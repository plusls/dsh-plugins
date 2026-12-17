/** Composer 运行时选择器：首条消息前可在原生与 harness 之间切换，发出后固定。 */

import { useState, type ReactNode } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { HUB_SESSION_PREFIX } from '../shared/contract.ts'
import { flushPendingCheckoutTitleSync, replaceBlankRuntime, type HubAdapterView } from './api.ts'
import { ComposerSelect } from './ComposerSelect.tsx'
import { hubSessionAdapter, isHubSessionId, pendingCheckoutOfSession, useHubData } from './hub-data.ts'
import { COMPOSER_STYLES } from './styles.ts'

const NATIVE_RUNTIME = 'native'

export interface RuntimeSelectInjected {
  readonly openSession: (sessionId: string) => void
}

export type RuntimeSelectProps =
  & PropsRuntime<'conversation.input.right'>
  & PropsLocale<'agentHub'>
  & InjectFace<RuntimeSelectInjected>

function adapterLabel(adapter: HubAdapterView): string {
  return adapter.displayName === undefined ? adapter.id : adapter.displayName
}

export function RuntimeSelect(props: RuntimeSelectProps): ReactNode {
  const {
    sessionId, t, openSession, useInput, useSessions, useSessionStatus, useWorkspaces,
  } = props
  const input: InputState = useInput(state => state)
  const sessions = useSessions(state => state)
  const workspaces = useWorkspaces(state => state)
  const sessionStatuses = useSessionStatus(state => state)
  const data = useHubData(sessions, workspaces, sessionStatuses)
  const summary = data.sessions.byId[sessionId]
  const hub = isHubSessionId(sessionId)
  const checkout = data.hub?.checkouts.find(candidate => candidate.sessionIds.includes(sessionId))
  const pending = pendingCheckoutOfSession(data.hub, sessionId)
  const hubAdapterId = hub
    ? hubSessionAdapter(data.hub, sessionId)?.adapterId
      ?? data.hub?.agents.find(agent => agent.sessionId === sessionId)?.adapterId
      ?? data.hub?.adapters.find(adapter => sessionId.startsWith(HUB_SESSION_PREFIX + adapter.id + '-'))?.id
    : undefined
  const [busy, setBusy] = useState(false)
  const [pendingValue, setPendingValue] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const available = (data.hub?.adapters ?? []).filter(adapter => adapter.status.available)
  const currentValue = hub ? (hubAdapterId ?? NATIVE_RUNTIME) : NATIVE_RUNTIME
  const value = pendingValue ?? currentValue
  const hubAdapter = available.find(adapter => adapter.id === hubAdapterId)
  const hubLabel = hubAdapter === undefined ? (hubAdapterId ?? t('runtimeHarness')) : adapterLabel(hubAdapter)

  if (summary === undefined || summary.origin === 'subagent' || summary.origin === 'side') return null
  const blank = summary.blank
  if (!blank) {
    if (!hub) return null
    return (
      <div className='ahb-runtimeControl'>
        <style>{COMPOSER_STYLES}</style>
        <span className='ahb-runtimeBadge' data-runtime='hub' aria-label={t('runtime')}
          title={t('runtimeLockedHint', { name: hubLabel })}>
          <span className='ahb-composerSelectLabel'>{hubLabel}</span>
        </span>
      </div>
    )
  }
  if (!hub && checkout === undefined && pending === undefined) return null
  if (!hub && available.length === 0) return null

  const change = async (next: string): Promise<void> => {
    if (next === currentValue) return
    if (input.draft.length > 0 || input.attachmentIds.length > 0) {
      setError(t('runtimeDraftBlocked'))
      return
    }
    setBusy(true)
    setPendingValue(next)
    setError(undefined)
    try {
      await flushPendingCheckoutTitleSync(sessionId)
      const created = await replaceBlankRuntime({
        sessionId,
        runtime: next === NATIVE_RUNTIME
          ? { kind: 'native' }
          : { kind: 'hub', adapterId: next },
      })
      openSession(created.sessionId)
    } catch (caught: unknown) {
      setError(t('runtimeSwitchFailed') + ': ' + (caught instanceof Error ? caught.message : String(caught)))
    } finally {
      setBusy(false)
      setPendingValue(undefined)
    }
  }

  const missingHubAdapter = hub && hubAdapterId !== undefined && hubAdapter === undefined
  return (
    <div className='ahb-runtimeControl'>
      <ComposerSelect
        ariaLabel={t('runtime')}
        title={t('runtimeSelectHint')}
        value={value}
        disabled={busy || data.hub === undefined}
        options={[
          { value: NATIVE_RUNTIME, label: t('runtimeNative') },
          ...available.map(adapter => ({ value: adapter.id, label: adapterLabel(adapter) })),
          ...missingHubAdapter && hubAdapterId !== undefined
            ? [{ value: hubAdapterId, label: hubLabel, disabled: true }]
            : [],
        ]}
        onChange={(next) => { void change(next) }}
      />
      {error === undefined ? null : <span className='ahb-composerError' role='alert' title={error}>{error}</span>}
    </div>
  )
}
