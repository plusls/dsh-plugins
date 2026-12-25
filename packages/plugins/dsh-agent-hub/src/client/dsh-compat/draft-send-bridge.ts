/** 浏览器侧草稿发送桥：adapter 草稿经 Hub 创建正式会话，壳会话不接收首条消息。 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  DraftAttachmentId,
  SubmitOutcome,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { methodOf, replaceInstanceMethod } from '../../shared/prototype-method.ts'
import { errorText } from '../../shared/error-text.ts'
import { submitHubDraftPrompt } from '../api.ts'
import { currentHubState, draftOfSession } from '../hub-data.ts'
import { runDraftTask } from '../draft-session.ts'

type DraftRequestId = ReturnType<SessionFace['beginSubmission']>['requestId']
type SendSessionMethod = (
  session: SessionFace,
  text: string,
  attachmentIds: readonly DraftAttachmentId[],
  mode: 'queue' | 'steer',
  signal?: AbortSignal,
  accept?: () => void,
) => Promise<SubmitOutcome>

interface ConversationDraftSendFace {
  readonly sendSession: SendSessionMethod
  readonly releaseDraftAttachment: (id: DraftAttachmentId) => void
}

function isConversationDraftSendFace(value: unknown): value is ConversationDraftSendFace {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'sendSession') === 'function' &&
    typeof Reflect.get(value, 'releaseDraftAttachment') === 'function'
  )
}

function isSendSessionMethod(value: unknown): value is SendSessionMethod {
  return typeof value === 'function'
}

function browserTimeZone(): string | undefined {
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone
  return typeof timeZone === 'string' && timeZone.length > 0 ? timeZone : undefined
}

/** 浏览器在非安全上下文没有 crypto.randomUUID，但始终提供 crypto.getRandomValues。 */
function randomUuid(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
  const hex = Array.from(bytes, (byte, index) => {
    const pinned = index === 6 ? (byte & 0x0f) | 0x40 : index === 8 ? (byte & 0x3f) | 0x80 : byte
    return pinned.toString(16).padStart(2, '0')
  }).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export interface DraftSendBridgeHooks {
  readonly isAdapterDraft: (sessionId: string) => boolean
  readonly submitDraftPrompt: typeof submitHubDraftPrompt
  readonly onCommitted: (draftSessionId: string, sessionId: string) => void | Promise<void>
  /** 打开提交后的正式会话失败时通知界面；省略时静默忽略。 */
  readonly onError?: (error: unknown) => void
}

/** 复用 DSH 的附件序列化与草稿清理，只把占位会话的 prompt 换成 Hub 提交并保持其空白状态。 */
function draftSessionFacade(
  session: SessionFace,
  sessionId: string,
  requestId: DraftRequestId,
  submitDraftPrompt: DraftSendBridgeHooks['submitDraftPrompt'],
  onCommittedSession: (sessionId: string) => void,
): SessionFace {
  return new Proxy(session, {
    get(target, property, receiver): unknown {
      if (property === 'beginSubmission') {
        return () => ({ requestId, abandon: () => undefined })
      }
      if (property === 'prompt') {
        return async (
          content: Parameters<SessionFace['prompt']>[0],
          mode: Parameters<SessionFace['prompt']>[1],
          signal?: AbortSignal,
        ): Promise<Awaited<ReturnType<SessionFace['prompt']>>> => {
          signal?.throwIfAborted()
          const clientTimeZone = browserTimeZone()
          try {
            const result = await submitDraftPrompt(sessionId, {
              requestId,
              mode,
              content,
              ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
            })
            onCommittedSession(result.sessionId)
            return { ok: true, value: { accepted: true } }
          } catch (caught: unknown) {
            throw new Error(errorText(caught), { cause: caught })
          }
        }
      }
      return Reflect.get(target, property, receiver)
    },
  })
}

export function installConversationDraftSendBridge(
  conversation: unknown,
  hooks: DraftSendBridgeHooks,
): () => void {
  if (!isConversationDraftSendFace(conversation)) return () => {}
  const original = methodOf(conversation, 'sendSession')
  if (!isSendSessionMethod(original)) return () => {}
  const sendSession: SendSessionMethod = async function (
    this: unknown,
    session,
    text,
    attachmentIds,
    mode,
    signal,
    accept,
  ) {
    const draftSessionId = String(session.sessionId)
    return await runDraftTask(draftSessionId, async () => {
      if (!hooks.isAdapterDraft(draftSessionId)) {
        return await original.call(this, session, text, attachmentIds, mode, signal, accept)
      }
      const requestId = brandString<DraftRequestId>(randomUuid())
      let committedSessionId: string | undefined
      const reportError = (error: unknown): void => {
        hooks.onError?.(error)
      }
      const facade = draftSessionFacade(
        session,
        draftSessionId,
        requestId,
        hooks.submitDraftPrompt,
        (sessionId) => {
          committedSessionId = sessionId
        },
      )
      const outcome = await original.call(this, facade, text, attachmentIds, mode, signal, accept)
      if (outcome.kind === 'success') {
        for (const id of attachmentIds) conversation.releaseDraftAttachment(id)
        if (committedSessionId !== undefined) {
          const targetSessionId = committedSessionId
          // 等 Composer 收到 success 并提交清空草稿持久化后再切换页面，避免旧占位残留草稿文本。
          setTimeout(() => {
            try {
              const result = hooks.onCommitted(draftSessionId, targetSessionId)
              if (result !== undefined) void Promise.resolve(result).catch(reportError)
            } catch (error: unknown) {
              reportError(error)
            }
          }, 0)
        }
      }
      return outcome
    })
  }
  return replaceInstanceMethod(conversation, 'sendSession', sendSession)
}

export function installDraftSendBridge(
  ctx: Context,
  onCommitted: (draftSessionId: string, sessionId: string) => void | Promise<void>,
): () => void {
  return installConversationDraftSendBridge(ctx.get('conversation'), {
    isAdapterDraft: (sessionId) =>
      draftOfSession(currentHubState(), sessionId)?.runtime.kind === 'adapter',
    submitDraftPrompt: submitHubDraftPrompt,
    onCommitted,
  })
}
