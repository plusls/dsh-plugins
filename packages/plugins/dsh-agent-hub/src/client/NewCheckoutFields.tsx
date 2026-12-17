/** 待创建 Checkout 的 Hero 额外字段：标题与跟随会话标题，首条消息发送时一并提交给 Host。 */

import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { InputZone } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { Checkbox, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { syncPendingCheckoutTitle } from './api.ts'
import { pendingCheckoutOfSession, useHubData } from './hub-data.ts'
import { NEW_CHECKOUT_STYLES } from './styles.ts'
import { errorText } from '../shared/error-text.ts'

export type NewCheckoutFieldsProps =
  & PropsRuntime<'conversation.input.dock'>
  & PropsLocale<'agentHub'>

export function NewCheckoutFields(props: NewCheckoutFieldsProps): ReactNode {
  const {
    sessionId, t, useInput, useSessions, useWorkspaces, useSessionStatus,
  } = props
  const input: InputZone['input'] = props.input ?? useInput(state => state)
  const sessions = useSessions(state => state)
  const workspaces = useWorkspaces(state => state)
  const sessionStatuses = useSessionStatus(state => state)
  const data = useHubData(sessions, workspaces, sessionStatuses)
  const pending = pendingCheckoutOfSession(data.hub, sessionId)
  const [followTitle, setFollowTitle] = useState(true)
  const [title, setTitle] = useState('')
  const [error, setError] = useState<string | undefined>(undefined)
  const initialized = useRef<string | undefined>(undefined)

  useEffect(() => {
    if (pending === undefined) {
      initialized.current = undefined
      return
    }
    if (initialized.current === sessionId) return
    initialized.current = sessionId
    if (pending.title !== null) {
      setFollowTitle(false)
      setTitle(pending.title)
    } else {
      setFollowTitle(true)
      setTitle('')
    }
  }, [pending, sessionId])

  const previousPhase = useRef(input.phase)
  useEffect(() => {
    const previous = previousPhase.current
    previousPhase.current = input.phase
    if (pending === undefined) return
    if (previous !== 'plain' || input.phase === 'plain') return
    setError(undefined)
    void syncPendingCheckoutTitle(sessionId, followTitle ? null : title).catch((caught: unknown) => {
      setError(t('actionFailed') + ': ' + errorText(caught))
    })
  }, [input.phase, pending, sessionId, followTitle, title, t])

  const syncTitle = (nextFollow: boolean, nextTitle: string): void => {
    if (pending === undefined) return
    setError(undefined)
    void syncPendingCheckoutTitle(sessionId, nextFollow ? null : nextTitle).catch((caught: unknown) => {
      setError(t('actionFailed') + ': ' + errorText(caught))
    })
  }

  if (pending === undefined || data.sessions.byId[sessionId]?.blank !== true) return null
  return (
    <>
      <style>{NEW_CHECKOUT_STYLES}</style>
      <div className='ahb-newCheckoutCard' data-agent-hub-new-checkout=''>
        <div className='ahb-newCheckoutHead'>
          <span className='ahb-newCheckoutTitle'>{t('newCheckoutTitle')}</span>
          <span className='ahb-newCheckoutHint'>{t('newCheckoutHint')}</span>
        </div>
        <div className='ahb-newCheckoutRow'>
          <Checkbox checked={followTitle}
            onChange={(next) => {
              setFollowTitle(next)
              syncTitle(next, title)
            }} label={t('followSessionTitle')}
            className='ahb-newCheckoutCheck' />
          {followTitle
            ? null
            : (
              <Input className='ahb-newCheckoutInput' type='text' value={title}
                placeholder={t('checkoutTitle')} aria-label={t('checkoutTitle')}
                onChange={(event) => {
                  const next = event.currentTarget.value
                  setTitle(next)
                  syncTitle(followTitle, next)
                }} />
            )}
        </div>
        {error === undefined ? null : <div className='ahb-error' role='alert'>{error}</div>}
      </div>
    </>
  )
}
