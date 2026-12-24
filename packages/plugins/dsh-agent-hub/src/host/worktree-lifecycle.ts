/** Hub 创建 Agent 时的工作树请求与等待：复用 DSH WorktreeService 和原生首条消息创建路径。 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { HubWorktreeRequest } from '../shared/schema/hub.ts'
import type { WorktreeCreationLike, WorktreeServiceLike } from './ambient.ts'

interface WorktreeRuntime {
  readonly sessionState: NonNullable<WorktreeServiceLike['sessionState']>
  readonly request: NonNullable<WorktreeServiceLike['request']>
}

function worktreeRuntime(ctx: Context): WorktreeRuntime {
  const service = ctx.get('worktrees')
  if (
    service === undefined ||
    service.sessionState === undefined ||
    service.request === undefined
  ) {
    throw new Error('worktree service is unavailable')
  }
  // 方法必须保留宿主服务作为 receiver，不能直接拆成独立函数调用。
  return {
    sessionState: service.sessionState.bind(service),
    request: service.request.bind(service),
  }
}

function effectiveSignal(signal: AbortSignal | undefined): AbortSignal {
  return signal ?? new AbortController().signal
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new Error('worktree creation aborted')
}

function worktreeFailure(message: string): Error {
  return new Error('worktree creation failed: ' + message)
}

/** 在创建会话前确认宿主提供 worktree 服务。 */
export function assertWorktreeAvailable(ctx: Context): void {
  worktreeRuntime(ctx)
}

/** 在首条消息前按原生 worktree 请求格式登记新分支和基点。 */
export async function requestWorktree(
  ctx: Context,
  session: Session,
  request: HubWorktreeRequest,
  signal: AbortSignal | undefined,
): Promise<void> {
  await worktreeRuntime(ctx).request(
    session,
    request.from ?? null,
    request.name ?? null,
    effectiveSignal(signal),
  )
}

export interface WorktreeWait {
  readonly promise: Promise<WorktreeCreationLike>
  /** 不再等待时解绑监听器；不会改变 promise 的结果。 */
  readonly dispose: () => void
}

/**
 * 在发送首条消息前开始监听 worktree 创建结果；失败、请求撤回、消息被丢弃、
 * 轮次提前结束或 Agent 被释放时拒绝。
 */
export function watchWorktreeCreation(
  ctx: Context,
  session: Session,
  agent: Agent,
  messageId: string,
  signal: AbortSignal | undefined,
): WorktreeWait {
  const service = worktreeRuntime(ctx)
  const waitSignal = effectiveSignal(signal)
  const deferred = Promise.withResolvers<WorktreeCreationLike>()
  let settled = false
  const cleanups: (() => void)[] = []
  const cleanup = (): void => {
    for (const release of cleanups.splice(0)) release()
  }
  const succeed = (created: WorktreeCreationLike): void => {
    if (settled) return
    settled = true
    cleanup()
    deferred.resolve(created)
  }
  const fail = (error: Error): void => {
    if (settled) return
    settled = true
    cleanup()
    deferred.reject(error)
  }
  const inspect = (): boolean => {
    const state = service.sessionState(session)
    if (state.created != null) {
      succeed(state.created)
      return true
    }
    if (state.failure != null) {
      fail(worktreeFailure(state.failure.message))
      return true
    }
    if (state.request === null) {
      fail(worktreeFailure('worktree request was withdrawn before creation'))
      return true
    }
    return false
  }
  const onWorktreeChanged = (changed: Session): void => {
    if (changed === session) inspect()
  }
  const onSessionEvent = (changed: Session, event: SessionEvent): void => {
    if (changed !== session) return
    if (inspect()) return
    if (event.type !== 'turn/end') return
    const reason = event.data.reason
    if (reason.kind === 'error') fail(worktreeFailure(reason.error.message))
    else if (reason.kind === 'aborted')
      fail(worktreeFailure('turn ended before worktree creation finished'))
    else fail(worktreeFailure('turn ended before the worktree was created'))
  }
  const onAbort = (): void => {
    fail(abortError(waitSignal))
  }
  cleanups.push(ctx.on('worktree/session-changed', onWorktreeChanged))
  cleanups.push(ctx.on('session/event', onSessionEvent))
  cleanups.push(
    ctx.on('agent/inbox/discarded', ({ agent: changed, message }) => {
      if (changed === agent && String(message.id) === messageId) {
        fail(worktreeFailure('first message was discarded before worktree creation'))
      }
    }),
  )
  cleanups.push(
    ctx.on('agent/disposed', ({ agent: changed }) => {
      if (changed === agent) fail(worktreeFailure('agent was disposed before worktree creation'))
    }),
  )
  waitSignal.addEventListener('abort', onAbort, { once: true })
  cleanups.push(() => waitSignal.removeEventListener('abort', onAbort))
  if (inspect()) return { promise: deferred.promise, dispose: cleanup }
  if (waitSignal.aborted) onAbort()
  return {
    promise: deferred.promise,
    dispose: () => {
      if (settled) return
      settled = true
      cleanup()
    },
  }
}
