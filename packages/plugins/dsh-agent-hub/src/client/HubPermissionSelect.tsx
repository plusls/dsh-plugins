/** Composer 权限模式控件：用原生权限 chip 的外观展示 Hub adapter 自己的 mode 目录。 */

import { useState, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { IconShieldOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { configureHubSession } from './api.ts'
import { ComposerSelect } from './ComposerSelect.tsx'
import { useHubSessionState } from './useHubSession.ts'

export type HubPermissionSelectProps =
  & PropsRuntime<'conversation.input.permission'>
  & PropsLocale<'agentHub'>

export function HubPermissionSelect(props: HubPermissionSelectProps): ReactNode {
  const { sessionId, t, locked } = props
  const { session, setSession, error, setError } = useHubSessionState(sessionId)
  const [busy, setBusy] = useState(false)
  const catalog = session?.catalog
  const modes = catalog?.modes ?? []
  if (session === undefined || catalog === undefined || modes.length === 0) return null

  const hasDefaultMode = modes.some(mode => mode.id === 'default')
  const currentId = session.config.mode ?? (hasDefaultMode ? 'default' : '')
  const choices = [
    ...(hasDefaultMode ? [] : [{ id: '', name: t('modeDefault'), description: undefined }]),
    ...modes.map(mode => ({ id: mode.id, name: mode.name, description: mode.description })),
  ]
  const current = choices.find(choice => choice.id === currentId)
  const disabled = locked || busy || !session.capabilities.configure || session.status === 'cold'
  const choose = async (nextId: string): Promise<void> => {
    if (nextId === currentId) return
    setBusy(true)
    try {
      setSession(await configureHubSession(sessionId, { mode: nextId === '' ? null : nextId }))
    } catch (caught: unknown) {
      setError(t('configureFailed') + ': ' + (caught instanceof Error ? caught.message : String(caught)))
    } finally {
      setBusy(false)
    }
  }
  return (
    <span className='ahb-permissionControl'>
      <ComposerSelect
        ariaLabel={t('mode')}
        title={error === undefined ? current?.description : error}
        value={currentId}
        disabled={disabled}
        leading={<IconShieldOutlineRegular size={16} />}
        options={choices.map(choice => ({
          value: choice.id,
          label: choice.id === '' ? t('modeDefault') : choice.name,
          ...(choice.id === '' ? {} : { title: choice.description }),
        }))}
        onChange={(next) => { void choose(next) }}
      />
      {error === undefined ? null : <span className='ahb-composerError' role='alert' title={error}>{error}</span>}
    </span>
  )
}
