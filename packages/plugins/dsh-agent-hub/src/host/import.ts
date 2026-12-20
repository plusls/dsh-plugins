/** 把 adapter 提供的历史消息转换成能通过 DSH Session seed 校验的事件日志。 */

import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createAssistantMessage,
  createSystemMessage,
  createUserMessage,
  freezeMessage,
} from '@deepseek-ai/dsh-llm'
import type { Message, MessageId } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { HarnessHistoryMessage } from '../shared/contract.ts'
import { parseSchema } from '../shared/schema/common.ts'
import { historyMessagesSchema } from '../shared/schema/adapter.ts'

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
type EventInput = DistributiveOmit<SessionEvent, 'seq' | 'time'>

/** 历史消息不携带模型身份，DSH 只要求 assistant 消息带非空 provider/model；真实模型选择记录由宿主负责。 */
const HISTORY_MODEL_SOURCE = { provider: 'agent-hub', model: 'history' } as const

/** DSH 消息构造函数自己生成随机 id，这里用冻结拷贝换成本次构建注入的 id。 */
function withId<T extends Message>(message: T, id: string): T {
  return freezeMessage({ ...message, id: brandString<MessageId>(id) })
}

/** 按 DSH 日志顺序累积事件，保证 seq 连续且 time 单调不减。 */
class SeedLog {
  readonly events: SessionEvent[] = []
  private time = 0
  private turn = 0
  private step = 0
  private stepHasAssistant = false

  constructor(
    private readonly now: number,
    private readonly nextId: () => string,
  ) {}

  private add(event: EventInput): void {
    this.events.push({ ...event, seq: SessionSeq(this.events.length), time: this.time })
  }

  private at(message: HarnessHistoryMessage): void {
    this.time = Math.max(this.time, message.time ?? this.now)
  }

  beginTurn(user: HarnessHistoryMessage): void {
    if (this.turn > 0) this.endTurn()
    this.turn += 1
    this.step = 1
    this.stepHasAssistant = false
    this.at(user)
    this.add({ type: 'turn/start', data: { turn: this.turn } })
    this.add({ type: 'step/start', data: { turn: this.turn, step: this.step } })
    if (this.turn === 1) {
      // 空的 system 头占住 surface node 0，恢复时真实 system prompt 会替换它，避免追加到历史之后。
      const message = withId(createSystemMessage(''), this.nextId())
      this.add({
        type: 'system/message',
        data: { turn: this.turn, step: this.step, message },
        surfaceOp: 'append',
      })
    }
    const message = withId(
      createUserMessage({ content: [...user.content], source: { kind: 'user' } }),
      this.nextId(),
    )
    this.add({ type: 'user/message', data: message, surfaceOp: 'append' })
  }

  addAssistant(message: HarnessHistoryMessage, index: number): void {
    if (this.turn === 0) {
      throw new Error(
        `history message at index ${index} is an assistant message without a preceding user message`,
      )
    }
    if (this.stepHasAssistant) {
      this.add({ type: 'step/end', data: { turn: this.turn, step: this.step } })
      this.step += 1
      this.stepHasAssistant = false
      this.at(message)
      this.add({ type: 'step/start', data: { turn: this.turn, step: this.step } })
    } else {
      this.at(message)
    }
    const created = withId(
      createAssistantMessage({ content: [...message.content], source: HISTORY_MODEL_SOURCE }),
      this.nextId(),
    )
    this.add({
      type: 'assistant/message',
      data: { turn: this.turn, step: this.step, message: created, stream: [] },
      surfaceOp: 'append',
    })
    this.stepHasAssistant = true
  }

  endTurn(): void {
    this.add({ type: 'step/end', data: { turn: this.turn, step: this.step } })
    this.add({ type: 'turn/end', data: { turn: this.turn, reason: { kind: 'completed' } } })
  }
}

/**
 * 把 adapter 的历史消息构造成 Session seed 日志。
 * @param messages - adapter 提供的历史；结构在这里按共享 schema 校验。
 * @param options - now 是缺少 time 的消息使用的默认时间，nextId 生成消息 id。
 * @returns 从 seq 0 开始且时间单调不减的事件日志。
 * @throws 当历史为空、角色非法或 assistant 缺少前面的 user 时抛出错误。
 */
export function buildHistorySeed(
  messages: readonly HarnessHistoryMessage[],
  options: { now?: number; nextId?: () => string },
): SessionEvent[] {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('history message sequence must not be empty')
  }
  const parsed = parseSchema(historyMessagesSchema, messages, 'history')
  const log = new SeedLog(options.now ?? Date.now(), options.nextId ?? randomUUID)
  for (const [index, message] of parsed.entries()) {
    if (message.role === 'user') log.beginTurn(message)
    else log.addAssistant(message, index)
  }
  log.endTurn()
  return log.events
}
