/** 外部 Agent 的可持久化 Inbox：事件折叠与 Inbox 契约实现。 */

import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { AgentEventDispatch, Inbox, InboxTarget } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'

type InboxSplice = {
  readonly target: InboxTarget
  readonly start: number
  readonly removedCount?: number
  readonly inserted: UserMessage[]
  readonly outcome?: 'canceled'
}

interface ClaimState {
  pending: UserMessage[]
  interrupted: UserMessage[]
}

interface InboxStateFull {
  queues: { 'next-turn': UserMessage[]; 'next-step': UserMessage[] }
  claim: ClaimState
}

function emptyState(): InboxStateFull {
  return { queues: { 'next-turn': [], 'next-step': [] }, claim: { pending: [], interrupted: [] } }
}

function applySplice(state: InboxStateFull, splice: InboxSplice) {
  const queue = state.queues[splice.target].slice()
  const removed = queue.splice(splice.start, splice.removedCount ?? 0, ...splice.inserted)
  const queues = { ...state.queues, [splice.target]: queue }
  const ids = new Set<MessageId>()
  for (const queued of [...queues['next-turn'], ...queues['next-step']]) {
    if (ids.has(queued.id)) throw new Error(`message "${queued.id}" is already pending`)
    ids.add(queued.id)
  }
  if (removed.length === 0) return { state: { ...state, queues }, removed }
  if (splice.outcome === 'canceled') {
    const discarded = new Set(removed.map((message) => message.id))
    for (const { id } of splice.inserted) discarded.delete(id)
    const keep = (message: UserMessage): boolean => !discarded.has(message.id)
    return {
      state: {
        queues,
        claim: {
          pending: state.claim.pending.filter(keep),
          interrupted: state.claim.interrupted.filter(keep),
        },
      },
      removed,
    }
  }
  return {
    state: { queues, claim: { ...state.claim, pending: [...state.claim.pending, ...removed] } },
    removed,
  }
}

function applyEvent(state: InboxStateFull, event: SessionEvent): InboxStateFull {
  switch (event.type) {
    case 'agent/inbox/spliced': {
      const data = event.data
      const removedCount = data.removedCount ?? 0
      const length = state.queues[data.target].length
      if (
        !Number.isSafeInteger(data.start) ||
        data.start < 0 ||
        data.start > length ||
        !Number.isSafeInteger(removedCount) ||
        removedCount < 0 ||
        data.start + removedCount > length
      ) {
        throw new Error(`invalid inbox splice at seq ${event.seq}`)
      }
      return applySplice(state, { ...data, removedCount }).state
    }
    case 'step/start':
      if (state.claim.pending.length === 0) return state
      return { ...state, claim: { ...state.claim, pending: [] } }
    case 'turn/end': {
      const { pending, interrupted } = state.claim
      if (pending.length === 0 && interrupted.length === 0) return state
      return {
        ...state,
        claim: {
          pending: [],
          interrupted: event.data.reason.kind === 'interrupted' ? pending : [],
        },
      }
    }
    case 'session/end-seed': {
      if (event.data.inherited !== true) return state
      const { pending, interrupted } = state.claim
      if (pending.length === 0 && interrupted.length === 0) return state
      return { ...state, claim: { pending: [], interrupted: [] } }
    }
    default:
      return state
  }
}

export interface PendingInputOptions {
  /** 忽略 DSH 因目录切换注入的 working-directory 通知，仅保留真实用户或外部输入。 */
  readonly ignoreWorkingDirectoryNotices?: boolean
  /** 忽略所有系统通知（目录、权限、plan 等），只把用户或 Agent 消息视为待处理输入。 */
  readonly ignoreSystemNotices?: boolean
}

function hasPendingMessages(
  messages: readonly UserMessage[],
  options: PendingInputOptions,
): boolean {
  return messages.some((message) => {
    if (options.ignoreSystemNotices === true) {
      return message.source.kind === 'user' || message.source.kind === 'agent-message'
    }
    return (
      options.ignoreWorkingDirectoryNotices !== true || message.source.kind !== 'working-directory'
    )
  })
}

export function inboxMessagesHavePendingInput(
  messages: readonly UserMessage[],
  options: PendingInputOptions = {},
): boolean {
  return hasPendingMessages(messages, options)
}

/** 从事件日志折叠会话当前是否还有排队、已认领或中断保留的输入；读取异常由调用方处理。 */
export function inboxHasPendingInput(
  events: readonly SessionEvent[],
  options: PendingInputOptions = {},
): boolean {
  const state = events.reduce(applyEvent, emptyState())
  return (
    hasPendingMessages(state.queues['next-turn'], options) ||
    hasPendingMessages(state.queues['next-step'], options) ||
    hasPendingMessages(state.claim.pending, options) ||
    hasPendingMessages(state.claim.interrupted, options)
  )
}

/** 外部 Agent 的 Inbox 实现；所有变更都通过 durable splice 事件记录。 */
export class HubInbox implements Inbox {
  private state: InboxStateFull
  private claimDiscarded = false

  constructor(
    private readonly session: Session,
    events: readonly SessionEvent[],
    private readonly dispatch: AgentEventDispatch,
  ) {
    this.state = events.reduce(applyEvent, emptyState())
  }

  get nextTurn(): readonly UserMessage[] {
    return this.state.queues['next-turn']
  }
  get nextStep(): readonly UserMessage[] {
    return this.state.queues['next-step']
  }
  get hasPending(): boolean {
    return this.nextTurn.length > 0 || this.nextStep.length > 0
  }

  /** 恢复崩溃中断 turn 留下的未进入 step 的输入。 */
  restoreInterrupted(): void {
    this.returnClaim('interrupted')
  }

  /** pre-step 被拒绝或 turn 未真正开始时归还 claim。 */
  returnClaims(): void {
    if (!this.claimDiscarded) this.returnClaim('pending')
  }

  /** 清除 claim.pending 记录（step/start 已记录）。 */
  noteStepStarted(): void {
    if (this.state.claim.pending.length === 0) return
    this.state = { ...this.state, claim: { ...this.state.claim, pending: [] } }
  }

  /** turn/end 提交后同步 claim 状态。 */
  noteTurnEnd(kind: string): void {
    this.clearClaimFor(kind)
  }

  claimForTurn(turn: number): UserMessage[] {
    this.claimDiscarded = false
    const claimed = this.mutate('next-step', 0, this.nextStep.length, [], false)
    claimed.push(...this.mutate('next-turn', 0, 1, [], false))
    for (const message of claimed) this.dispatch.emit('agent/inbox/claimed', { message, turn })
    return claimed
  }

  /** 运行中立即取出一批 next-step 输入。 */
  claimNextStepBatch(turn: number): UserMessage[] {
    const claimed = this.mutate('next-step', 0, this.nextStep.length, [], false)
    for (const message of claimed) this.dispatch.emit('agent/inbox/claimed', { message, turn })
    return claimed
  }

  clear(): void {
    this.claimDiscarded = true
    this.mutate('next-step', 0, this.nextStep.length, [], true)
    this.mutate('next-turn', 0, this.nextTurn.length, [], true)
  }

  append(target: InboxTarget, message: UserMessage): void {
    this.mutate(target, this.state.queues[target].length, 0, [message], false)
  }

  prepend(target: InboxTarget, message: UserMessage): void {
    this.mutate(target, 0, 0, [message], false)
  }

  replace(messageId: MessageId, newMessage: UserMessage): boolean {
    const location = this.locate(messageId)
    if (location === undefined) return false
    this.mutate(location.target, location.index, 1, [newMessage], true)
    return true
  }

  remove(messageId: MessageId): boolean {
    const location = this.locate(messageId)
    if (location === undefined) return false
    this.mutate(location.target, location.index, 1, [], true)
    return true
  }

  splice(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
  ): UserMessage[] {
    return this.mutate(target, start, deleteCount, inserted, true)
  }

  private returnClaim(source: keyof ClaimState): void {
    const claims = this.state.claim[source]
    if (claims.length === 0) return
    const queued = new Set([...this.nextTurn, ...this.nextStep].map((message) => message.id))
    this.mutate(
      'next-turn',
      0,
      0,
      claims.filter((message) => !queued.has(message.id)),
      false,
    )
  }

  private clearClaimFor(kind: string): void {
    const { pending, interrupted } = this.state.claim
    if (pending.length === 0 && interrupted.length === 0) return
    this.state = {
      ...this.state,
      claim: { pending: [], interrupted: kind === 'interrupted' ? pending : [] },
    }
  }

  private locate(messageId: MessageId): { target: InboxTarget; index: number } | undefined {
    for (const target of ['next-turn', 'next-step'] as const) {
      const index = this.state.queues[target].findIndex((message) => message.id === messageId)
      if (index >= 0) return { target, index }
    }
    return undefined
  }

  private mutate(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
    discardRemoved: boolean,
  ): UserMessage[] {
    const inbox = this.state.queues[target]
    const truncatedStart = Math.trunc(start)
    const offset = Number.isNaN(truncatedStart) ? 0 : truncatedStart
    const actualStart =
      offset < 0 ? Math.max(inbox.length + offset, 0) : Math.min(offset, inbox.length)
    const truncatedDelete = Math.trunc(deleteCount)
    const actualDelete = Math.min(
      Math.max(Number.isNaN(truncatedDelete) ? 0 : truncatedDelete, 0),
      inbox.length - actualStart,
    )
    if (actualDelete === 0 && inserted.length === 0) return []
    const splice: InboxSplice = {
      target,
      start: actualStart,
      ...(actualDelete === 0 ? {} : { removedCount: actualDelete }),
      inserted,
      ...(discardRemoved && actualDelete > 0 ? { outcome: 'canceled' as const } : {}),
    }
    const event = this.session.append('agent/inbox/spliced', splice)
    const result = applySplice(this.state, splice)
    this.state = result.state
    if (discardRemoved) {
      for (const message of result.removed) this.dispatch.emit('agent/inbox/discarded', { message })
    }
    for (const message of event.data.inserted)
      this.dispatch.emit('agent/inbox/inserted', { message })
    return result.removed
  }
}
