/** 消息底部操作栏的回退按钮：只对可恢复的 Hub 消息渲染。 */

import { useCallback, type ReactNode } from 'react'
import {
  IconLoadingOutlineRegular,
  IconRefreshOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  HostObservable,
  InjectFace,
  PropsLocale,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  AssistantActionOwnerProps,
  UserActionOwnerProps,
} from '@deepseek-ai/dsh-client-ui-chat/client'
import { isHubAdapterSession, useHubStateSnapshot } from './hub-data.ts'
import { isRevertableMessage } from './message-revert.ts'
import { MESSAGE_REVERT_STYLES } from './styles.ts'
import { useHubSessionState } from './useHubSession.ts'

export interface MessageRevertActionInjected {
  hooks: {
    /** 每个会话当前正在回退的消息 id。 */
    reverting: HostObservable<ReadonlyMap<string, string>>
  }
  revert: (sessionId: string, messageId: string) => Promise<void>
}

export type MessageRevertActionProps = PropsRuntime<
  'conversation.chat.user-actions' | 'conversation.chat.assistant-actions'
> &
  InjectFace<MessageRevertActionInjected> &
  PropsLocale<'agentHub'>

export function MessageRevertAction(props: MessageRevertActionProps): ReactNode {
  const { sessionId, messageId, revert, useReverting, useSessions, t } = props
  const origin = useSessions((state) => state.byId[sessionId]?.origin)
  const hubState = useHubStateSnapshot()
  const hubSession = isHubAdapterSession(hubState, sessionId)
  const hiddenOrigin = origin === 'subagent' || origin === 'side'
  const { session } = useHubSessionState(sessionId, hubSession && !hiddenOrigin)
  const owner: AssistantActionOwnerProps | UserActionOwnerProps = { messageId }
  const id = String(owner.messageId)
  const ongoingMessageId = useReverting((map) => map.get(sessionId))
  const canRevert = isRevertableMessage({ origin, session, messageId: id })
  const ongoing = ongoingMessageId !== undefined
  const triggered = ongoingMessageId === id
  const onClick = useCallback((): void => {
    if (!canRevert || ongoing) return
    void revert(sessionId, id)
  }, [canRevert, id, ongoing, revert, sessionId])
  if (!canRevert) return null
  const label = t('revertMessage')
  return (
    <>
      <style>{MESSAGE_REVERT_STYLES}</style>
      <Tooltip label={label} side="bottom">
        <button
          type="button"
          className="ahb-messageRevert"
          aria-label={label}
          disabled={ongoing}
          data-action-ongoing={triggered ? '' : undefined}
          onClick={onClick}
        >
          {triggered ? <IconLoadingOutlineRegular /> : <IconRefreshOutlineRegular />}
        </button>
      </Tooltip>
    </>
  )
}
