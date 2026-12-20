/** 客户端草稿变更队列：同一 session 的运行时、配置、标题与提交按顺序执行并共享最新视图。 */

import type { SessionRuntimeTarget } from '../shared/schema/session-runtime.ts'
import {
  configureHubDraft,
  setHubDraftCheckoutTitle,
  setHubDraftRuntime,
  submitHubDraftPrompt,
  type HubDraftSessionView,
} from './api.ts'
import { applyHubDraftView } from './hub-data.ts'

interface QueueState {
  tail: Promise<void>
  pending: number
  failure: unknown
  waiters: { resolve: () => void; reject: (reason: unknown) => void }[]
}

const queues = new Map<string, QueueState>()

function queueOf(sessionId: string): QueueState {
  const existing = queues.get(sessionId)
  if (existing !== undefined) return existing
  const created: QueueState = {
    tail: Promise.resolve(),
    pending: 0,
    failure: undefined,
    waiters: [],
  }
  queues.set(sessionId, created)
  return created
}

/** 同一批并发变更结束后才结算等待者；批内任一操作失败会让等待者失败，下一批可重新尝试。 */
function settle(state: QueueState): void {
  if (state.pending !== 0) return
  const failure = state.failure
  state.failure = undefined
  const waiters = state.waiters.splice(0)
  for (const waiter of waiters) {
    if (failure === undefined) waiter.resolve()
    else waiter.reject(failure)
  }
}

function enqueue<T>(
  sessionId: string,
  task: () => Promise<T>,
  requireCleanBatch = false,
): Promise<T> {
  const state = queueOf(sessionId)
  state.pending += 1
  const previous = state.tail
  const operation = previous.then(async () => {
    if (requireCleanBatch && state.failure !== undefined) throw state.failure
    try {
      return await task()
    } catch (error: unknown) {
      if (state.failure === undefined) state.failure = error
      throw error
    }
  })
  state.tail = operation.then(
    () => undefined,
    () => undefined,
  )
  void state.tail.then(() => {
    state.pending -= 1
    if (state.pending === 0) {
      settle(state)
      if (queues.get(sessionId) === state) queues.delete(sessionId)
    }
  })
  return operation
}

/** 等待当前 session 的草稿变更全部结束；等待期间任一变更失败都会按原样抛出。 */
export function waitForDraftMutations(sessionId: string): Promise<void> {
  const state = queues.get(sessionId)
  if (state === undefined || state.pending === 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    state.waiters.push({ resolve, reject })
  })
}

/** 把整次草稿发送（含运行时判定与提交）作为队列中的一步，后续变更不能插到路由判定之前。 */
export function runDraftTask<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
  return enqueue(sessionId, task, true)
}

export async function changeDraftRuntime(
  sessionId: string,
  runtime: SessionRuntimeTarget,
): Promise<HubDraftSessionView> {
  return await enqueue(sessionId, async () => {
    const view = await setHubDraftRuntime(sessionId, runtime)
    applyHubDraftView(view)
    return view
  })
}

export async function configureDraftSession(
  sessionId: string,
  changes: {
    readonly model?: string
    readonly reasoningEffort?: string
    readonly mode?: string | null
    readonly providerOptions?: Record<string, import('../shared/schema/common.ts').JsonValue>
  },
): Promise<HubDraftSessionView> {
  return await enqueue(sessionId, async () => {
    const view = await configureHubDraft(sessionId, changes)
    applyHubDraftView(view)
    return view
  })
}

export function syncDraftCheckoutTitle(sessionId: string, title: string | null): Promise<void> {
  return enqueue(sessionId, async () => {
    await setHubDraftCheckoutTitle(sessionId, title)
  })
}

export function submitDraftPrompt(
  sessionId: string,
  request: Parameters<typeof submitHubDraftPrompt>[1],
): ReturnType<typeof submitHubDraftPrompt> {
  return runDraftTask(sessionId, () => submitHubDraftPrompt(sessionId, request))
}
