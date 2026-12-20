/** Composer 权限模式控件：用原生权限 chip 的外观展示 Hub adapter 自己的 mode 目录。 */

import { useState, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { IconShieldOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { configureHubSession } from './api.ts'
import { ComposerSelect, type ComposerSelectOption } from './ComposerSelect.tsx'
import { draftOfSession, useHubStateSnapshot } from './hub-data.ts'
import { configureDraftSession } from './draft-session.ts'
import { useDraftCatalog } from './useDraftCatalog.ts'
import { useHubSessionState } from './useHubSession.ts'

export type HubPermissionSelectProps =
  & PropsRuntime<'conversation.input.permission'>
  & PropsLocale<'agentHub'>

export function HubPermissionSelect(props: HubPermissionSelectProps): ReactNode {
  const { sessionId, t, locked } = props
  const hubState = useHubStateSnapshot()
  const draft = draftOfSession(hubState, sessionId)
  const draftAdapter = draft?.runtime.kind === 'adapter' ? draft : undefined
  const { session, error, setError } = useHubSessionState(sessionId, draftAdapter === undefined)
  const draftCatalog = useDraftCatalog(sessionId, draftAdapter)
  const [busy, setBusy] = useState(false)
  const [draftErrorState, setDraftErrorState] = useState<string | undefined>(undefined)
  if (draftAdapter === undefined && (session === undefined || session.status === 'cold')) return null
  const catalog = draftAdapter !== undefined ? draftCatalog.info?.catalog : session?.catalog
  if (catalog === undefined || catalog === null) return null
  const modes = catalog.modes
  if (modes.length === 0) return null

  const hasDefaultMode = modes.some(mode => mode.id === 'default')
  /** null 表示使用 adapter 默认模式。 */
  const currentMode: string | null = draftAdapter !== undefined
    ? draftAdapter.config?.mode ?? null
    : session?.config.mode ?? (hasDefaultMode ? 'default' : null)
  const options: readonly ComposerSelectOption<string | null>[] = [
    // value 为 null 表示使用 adapter 默认模式。
    ...hasDefaultMode ? [] : [{ value: null, label: t('modeDefault') }],
    ...modes.map(mode => ({
      value: mode.id,
      label: mode.name,
      ...mode.description === undefined ? {} : { title: mode.description },
    })),
  ]
  const current = options.find(option => option.value === currentMode)
  const disabled = locked || busy || (draftAdapter === undefined && session?.capabilities.configure !== true)
  const choose = async (next: string | null): Promise<void> => {
    if (next === currentMode) return
    setBusy(true)
    if (draftAdapter !== undefined) setDraftErrorState(undefined)
    try {
      if (draftAdapter !== undefined) await configureDraftSession(sessionId, { mode: next })
      else await configureHubSession(sessionId, { mode: next })
    } catch (caught: unknown) {
      const message = t('configureFailed') + ': ' + (caught instanceof Error ? caught.message : String(caught))
      if (draftAdapter !== undefined) setDraftErrorState(message)
      else setError(message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <span className='ahb-permissionControl'>
      <ComposerSelect<string | null>
        ariaLabel={t('mode')}
        title={draftAdapter !== undefined ? draftErrorState ?? current?.title : error === undefined ? current?.title : error}
        value={currentMode}
        disabled={disabled}
        leading={<IconShieldOutlineRegular size={16} />}
        fallbackLabel={currentMode ?? t('modeDefault')}
        options={options}
        onChange={(next) => { void choose(next) }}
      />
      {draftAdapter !== undefined
        ? draftErrorState === undefined ? null : <span className='ahb-composerError' role='alert' title={draftErrorState}>{draftErrorState}</span>
        : error === undefined ? null : <span className='ahb-composerError' role='alert' title={error}>{error}</span>}
    </span>
  )
}
