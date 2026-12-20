/** 消息回退的可用性判定与单飞控制器：等待子会话进入列表后按主视图状态打开。 */

import type { ISessions, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { errorText } from '../shared/error-text.ts'
import { revertHubSession, type HubSessionState } from './api.ts'

const CHILD_LIST_TIMEOUT_MS = 10_000

export interface RevertAvailabilityInput {
  readonly origin: SessionSummary['origin'] | undefined
  readonly session: HubSessionState | undefined
  readonly messageId: string
}

/** 仅主会话、会话状态表明 adapter 支持 revertConversation 且消息已有恢复点时显示回退按钮。 */
export function isRevertableMessage(input: RevertAvailabilityInput): boolean {
  if (input.origin === 'subagent' || input.origin === 'side') return false
  if (input.session?.capabilities.revertConversation !== true) return false
  return input.session.revertableMessageIds.includes(input.messageId)
}

export interface MessageRevertControllerDeps {
  readonly sessions: Pick<ISessions, 'list'>
  readonly openSession: (sessionId: string) => void
  readonly failureLabel: () => string
  readonly notifyFailure: (text: string) => void
}

export interface MessageRevertController {
  readonly reverting: HostObservable<ReadonlyMap<string, string>>
  revert: (sessionId: string, messageId: string) => Promise<void>
  dispose: () => void
}

export function createMessageRevertController(
  deps: MessageRevertControllerDeps,
): MessageRevertController {
  const lifetime = new AbortController()
  const inFlight = new Map<string, Promise<void>>()
  const ongoing = new Map<string, string>()
  const listeners = new Set<() => void>()
  let snapshot: ReadonlyMap<string, string> = new Map()
  let disposed = false
  const publish = (): void => {
    snapshot = new Map(ongoing)
    for (const listener of listeners) listener()
  }
  const reverting: HostObservable<ReadonlyMap<string, string>> = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  const waitForListed = (
    childId: SessionId,
    signal: AbortSignal,
  ): Promise<'listed' | 'timeout' | 'aborted'> => {
    const list = deps.sessions.list
    const listed = (): boolean => list.getSnapshot().byId[childId] !== undefined
    if (listed()) return Promise.resolve('listed')
    if (signal.aborted) return Promise.resolve('aborted')
    return new Promise((resolve) => {
      let settled = false
      const finish = (result: 'listed' | 'timeout' | 'aborted'): void => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        unsubscribe()
        signal.removeEventListener('abort', onAbort)
        resolve(result)
      }
      const onAbort = (): void => {
        finish('aborted')
      }
      const unsubscribe = list.subscribe(() => {
        if (listed()) finish('listed')
      })
      const timeout = setTimeout(() => {
        finish('timeout')
      }, CHILD_LIST_TIMEOUT_MS)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
  const run = async (sessionId: string, messageId: string, signal: AbortSignal): Promise<void> => {
    try {
      const child = await revertHubSession(sessionId, messageId)
      if (signal.aborted) return
      const childId = brandString<SessionId>(child.sessionId)
      const listed = await waitForListed(childId, signal)
      if (listed === 'aborted' || signal.aborted) return
      if (listed === 'timeout') throw new Error('created revert session was not listed in time')
      const viewed = Object.values(deps.sessions.list.getSnapshot().byId).find(
        (row) => (row.retainedBy.mainView ?? 0) > 0,
      )
      if (viewed !== undefined && String(viewed.id) === sessionId) deps.openSession(child.sessionId)
    } catch (caught: unknown) {
      if (!signal.aborted) deps.notifyFailure(deps.failureLabel() + ': ' + errorText(caught))
    }
  }
  return {
    reverting,
    revert(sessionId, messageId) {
      if (disposed) return Promise.resolve()
      const existing = inFlight.get(sessionId)
      if (existing !== undefined) return existing
      ongoing.set(sessionId, messageId)
      publish()
      const task = run(sessionId, messageId, lifetime.signal).finally(() => {
        if (inFlight.get(sessionId) === task) inFlight.delete(sessionId)
        if (ongoing.get(sessionId) === messageId) ongoing.delete(sessionId)
        publish()
      })
      inFlight.set(sessionId, task)
      return task
    },
    dispose() {
      if (disposed) return
      disposed = true
      lifetime.abort()
      ongoing.clear()
      publish()
    },
  }
}
