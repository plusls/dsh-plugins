/** 消息级 revert 的日志定位：按 messageId 判断角色并计算可 fork 的前缀边界。 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'

function assistantRevertBoundary(events: readonly SessionEvent[], assistantIndex: number): number {
  const assistant = events[assistantIndex]!
  if (assistant.type !== 'assistant/message') throw new Error('assistant message index changed')
  const turn = assistant.data.turn
  for (let index = assistantIndex + 1; index < events.length; index++) {
    const event = events[index]!
    if (event.type === 'turn/end') {
      return event.data.turn === turn ? event.seq : assistant.seq
    }
    if (
      event.type === 'turn/start' ||
      event.type === 'assistant/message' ||
      event.type === 'user/message' ||
      event.type === 'tool/call' ||
      event.type === 'tool/result'
    ) {
      return assistant.seq
    }
  }
  return assistant.seq
}

/**
 * assistant 消息若是已完成 turn 的正常收尾则保留到 turn/end；中间步骤停在消息本身。
 * 用户消息回退到承载它的 turn 之前。用户消息对应的是上一条 assistant 恢复点，因此不能保留该用户消息本身。
 */
export function resolveRevertBoundary(events: readonly SessionEvent[], messageId: string): number {
  const assistantIndex = events.findIndex(
    (event) => event.type === 'assistant/message' && String(event.data.message.id) === messageId,
  )
  if (assistantIndex >= 0) return assistantRevertBoundary(events, assistantIndex)

  const messageIndex = events.findIndex(
    (event) => event.type === 'user/message' && String(event.data.id) === messageId,
  )
  if (messageIndex < 0) throw new Error('session message not found: ' + messageId)
  const message = events[messageIndex]!
  if (message.type !== 'user/message' || message.data.source.kind !== 'user') {
    throw new Error('message is not a revertable user message: ' + messageId)
  }
  const turnStart = events.findLastIndex(
    (event, index) => index < messageIndex && event.type === 'turn/start',
  )
  if (turnStart < 0) throw new Error('user message has no turn to revert: ' + messageId)
  if (
    events.some(
      (event, index) => index > turnStart && index < messageIndex && event.type === 'turn/end',
    )
  ) {
    throw new Error('user message is outside an open turn: ' + messageId)
  }
  if (
    events.some(
      (event, index) =>
        index > turnStart &&
        index < messageIndex &&
        (event.type === 'step/end' || event.type === 'assistant/message'),
    )
  ) {
    throw new Error('user message is not in the first step of its turn: ' + messageId)
  }
  let boundary = events.findLastIndex(
    (event, index) => index < turnStart && event.type === 'turn/end',
  )
  if (boundary < 0) throw new Error('user message has no completed turn before it: ' + messageId)
  // 保留上一轮结束后的独立事件，但不继承携带这次输入的 inbox 队列记录。
  for (let index = boundary + 1; index < turnStart; index++) {
    const next = events[index]!
    if (
      (next.type === 'user/message' && next.surfaceOp === 'append') ||
      next.type === 'agent/inbox/spliced'
    )
      break
    boundary = index
  }
  return events[boundary]!.seq
}

/** 收集前缀中可作为恢复点的消息 id，供子会话继承父会话的 SQLite 恢复点记录。 */
export function revertableMessageIdsThrough(
  events: readonly SessionEvent[],
  boundary: number,
): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const event of events) {
    if (event.seq > boundary) break
    if (event.type === 'assistant/message') ids.add(String(event.data.message.id))
    else if (event.type === 'user/message' && event.data.source.kind === 'user')
      ids.add(String(event.data.id))
  }
  return ids
}
