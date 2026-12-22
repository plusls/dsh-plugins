import { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'

/**
 * 构造一条最小但类型完整的 assistant/message 事件，供产出口径测试使用。
 * @param seq - 事件序号。
 * @param time - 事件时间，Unix 毫秒。
 * @param content - 消息内容块。
 * @returns session 事件。
 */
export function assistantEvent(
  seq: number,
  time: number,
  content: readonly ({ type: 'text'; text: string } | { type: 'reasoning'; text: string })[] = [
    { type: 'text', text: '你好 world' },
  ],
): SessionEvent {
  return {
    type: 'assistant/message',
    surfaceOp: 'append',
    seq: SessionSeq(seq),
    time,
    data: {
      turn: 1,
      step: 1,
      message: {
        id: MessageId(`m${seq}`),
        role: 'assistant',
        content,
        source: { kind: 'model', provider: 'test', model: 'test' },
      },
      stream: [],
    },
  }
}

/**
 * 构造一条最小的非 assistant 事件，用来验证过滤。
 * @param seq - 事件序号。
 * @param time - 事件时间，Unix 毫秒。
 * @returns session 事件。
 */
export function nonAssistantEvent(seq: number, time: number): SessionEvent {
  return {
    type: 'step/end',
    seq: SessionSeq(seq),
    time,
    data: { turn: 1, step: 1 },
  }
}

/**
 * 构造一条会话标题事件。
 * @param seq - 事件序号。
 * @param time - 事件时间，Unix 毫秒。
 * @param title - 会话标题。
 * @returns session 事件。
 */
export function titleEvent(seq: number, time: number, title: string): SessionEvent {
  return {
    type: 'session/title',
    seq: SessionSeq(seq),
    time,
    data: { title, messageSeqs: [], source: { kind: 'user' } },
  }
}

/**
 * 构造一条 subagent 描述事件，用来验证没有会话标题时的名称回退。
 * @param seq - 事件序号。
 * @param time - 事件时间，Unix 毫秒。
 * @param label - 子会话标签。
 * @returns session 事件。
 */
export function subagentDescriptorEvent(seq: number, time: number, label: string): SessionEvent {
  return {
    type: 'subagent/descriptor',
    seq: SessionSeq(seq),
    time,
    data: { version: 3, mode: 'continuable', provider: 'spawn', label },
  }
}
