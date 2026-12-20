/** 底部运行时控件：草稿会话可选择运行时，正式会话只展示固定运行时。 */

import { useState, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { HubAdapterView } from './api.ts'
import { checkoutOfSession, draftOfSession, hubSessionAdapter, useHubData } from './hub-data.ts'
import { changeDraftRuntime } from './draft-session.ts'
import { ComposerSelect, type ComposerSelectOption } from './ComposerSelect.tsx'
import { COMPOSER_STYLES } from './styles.ts'
import { errorText } from '../shared/error-text.ts'
import type { SessionRuntimeTarget } from '../shared/schema/session-runtime.ts'

export type RuntimeSelectProps = PropsRuntime<'conversation.input.right'> & PropsLocale<'agentHub'>

function adapterLabel(adapter: HubAdapterView): string {
  return adapter.displayName === undefined ? adapter.id : adapter.displayName
}

export function RuntimeSelect(props: RuntimeSelectProps): ReactNode {
  const { sessionId, t, useSessions, useSessionStatus, useWorkspaces } = props
  const sessions = useSessions((state) => state)
  const workspaces = useWorkspaces((state) => state)
  const sessionStatuses = useSessionStatus((state) => state)
  const data = useHubData(sessions, workspaces, sessionStatuses)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const summary = data.sessions.byId[sessionId]
  if (summary === undefined || summary.origin === 'subagent' || summary.origin === 'side')
    return null
  const adapter = hubSessionAdapter(data.hub, sessionId)
  const draft = draftOfSession(data.hub, sessionId)
  const checkout = checkoutOfSession(data.hub, sessionId)
  // 只对 Hub adapter 会话、草稿会话或 Checkout 成员显示运行时标识。
  if (adapter === undefined && draft === undefined && checkout === undefined) return null
  if (draft !== undefined) {
    const adapters = data.hub?.adapters ?? []
    const options: readonly ComposerSelectOption[] = [
      { value: 'dsh', label: t('runtimeNative') },
      ...adapters.map((candidate) => ({
        value: 'adapter:' + candidate.id,
        label: adapterLabel(candidate),
        ...(candidate.status.available
          ? {}
          : {
              disabled: true,
              title: candidate.status.available ? undefined : candidate.status.diagnostic,
            }),
      })),
    ]
    const value = draft.runtime.kind === 'adapter' ? 'adapter:' + draft.runtime.adapterId : 'dsh'
    const optionsWithCurrent = options.some((option) => option.value === value)
      ? options
      : [
          ...options,
          {
            value,
            label: draft.runtime.kind === 'adapter' ? draft.runtime.adapterId : t('runtimeNative'),
            disabled: true,
          },
        ]
    const choose = async (next: string): Promise<void> => {
      const runtime: SessionRuntimeTarget =
        next === 'dsh'
          ? { kind: 'dsh' }
          : { kind: 'adapter', adapterId: next.slice('adapter:'.length) }
      setBusy(true)
      setError(undefined)
      try {
        await changeDraftRuntime(sessionId, runtime)
        data.refresh()
      } catch (caught: unknown) {
        setError(errorText(caught))
      } finally {
        setBusy(false)
      }
    }
    return (
      <div className="ahb-runtimeControl">
        <ComposerSelect
          ariaLabel={t('runtime')}
          title={error === undefined ? t('runtime') : error}
          value={value}
          disabled={busy}
          fallbackLabel={t('runtimeNative')}
          options={optionsWithCurrent}
          onChange={(next) => {
            void choose(next)
          }}
        />
        {error === undefined ? null : (
          <span className="ahb-composerError" role="alert" title={error}>
            {error}
          </span>
        )}
      </div>
    )
  }
  const adapterView =
    adapter === undefined
      ? undefined
      : data.hub?.adapters.find((candidate) => candidate.id === adapter.adapterId)
  const label =
    adapter === undefined
      ? t('runtimeNative')
      : adapterView === undefined
        ? adapter.adapterLabel
        : adapterLabel(adapterView)
  const available =
    data.hub?.adapters.some(
      (candidate) => candidate.id === adapter?.adapterId && candidate.status.available,
    ) ?? false
  const title =
    adapter === undefined
      ? t('runtime')
      : available
        ? t('runtimeLockedHint', { name: label })
        : t('runtime') + ': ' + label
  return (
    <div className="ahb-runtimeControl">
      <style>{COMPOSER_STYLES}</style>
      <span
        className="ahb-runtimeBadge"
        data-runtime={adapter === undefined ? 'dsh' : 'adapter'}
        aria-label={t('runtime')}
        title={title}
      >
        <span className="ahb-composerSelectLabel">{label}</span>
      </span>
    </div>
  )
}
