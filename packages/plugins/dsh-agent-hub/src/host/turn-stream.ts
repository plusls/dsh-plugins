/** 单个 turn 内 assistant 流式尝试、提交与结算。 */

import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  AssistantStreamAccumulator,
  createAssistantMessage,
  type AssistantStreamRecord,
  type ContentBlock,
  type LlmAttemptId,
} from '@deepseek-ai/dsh-llm'
import type { AgentEventDispatch, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, TurnEndReason } from '@deepseek-ai/dsh-session'
import type { HarnessEvent } from '../shared/contract.ts'

interface StreamingAttempt {
  readonly attemptId: LlmAttemptId
  readonly revision: number
  readonly accumulator: AssistantStreamAccumulator
  frameIndex: number
  readonly blocks: Map<number, { readonly kind: 'text' | 'reasoning'; text: string }>
}

export interface TurnStreamHost {
  readonly session: Session
  readonly dispatch: AgentEventDispatch
  readonly providerId: string
  readonly streaming: boolean
}

export class HubTurnStream {
  private stream: StreamingAttempt | undefined
  private streamRevision = 0

  constructor(private readonly host: TurnStreamHost) {}

  pushDelta(
    turn: number,
    step: number,
    stepOpen: boolean,
    event: Extract<HarnessEvent, { type: 'assistant-delta' }>,
  ): void {
    if (!this.host.streaming) throw new Error('adapter did not declare streaming support')
    if (!stepOpen) throw new Error('assistant delta arrived outside an open step')
    if (!Number.isSafeInteger(event.index) || event.index < 0)
      throw new Error('assistant delta index must be a non-negative safe integer')
    if (typeof event.text !== 'string') throw new TypeError('assistant delta text must be a string')
    let stream = this.stream
    if (stream === undefined) {
      const attemptId = brandString<LlmAttemptId>(randomUUID())
      const revision = ++this.streamRevision
      stream = {
        attemptId,
        revision,
        accumulator: new AssistantStreamAccumulator(),
        frameIndex: 0,
        blocks: new Map(),
      }
      this.stream = stream
      this.host.dispatch.emit('agent/assistant-stream', {
        frame: { type: 'start', attemptId, revision, turn, step },
      })
    }
    const previous = stream.blocks.get(event.index)
    if (previous !== undefined && previous.kind !== event.block) {
      throw new Error(
        `assistant delta block ${event.index} changed from ${previous.kind} to ${event.block}`,
      )
    }
    stream.blocks.set(event.index, { kind: event.block, text: (previous?.text ?? '') + event.text })
    const chunk =
      event.block === 'text'
        ? { type: 'text-delta' as const, index: event.index, text: event.text }
        : { type: 'reasoning-delta' as const, index: event.index, text: event.text }
    const timed = stream.accumulator.push({ time: Date.now(), chunk })
    this.host.dispatch.emit('agent/assistant-stream', {
      frame: {
        type: 'chunk',
        attemptId: stream.attemptId,
        revision: stream.revision,
        index: stream.frameIndex++,
        time: timed.time,
        chunk: timed.chunk,
      },
    })
  }

  /** 提交 assistant 消息并返回新消息 id。 */
  commitAssistant(
    turn: number,
    step: number,
    selection: ModelSelection,
    event: Extract<HarnessEvent, { type: 'assistant' }>,
  ): string {
    const stream = this.stream
    this.stream = undefined
    const message = createAssistantMessage({
      content: [...event.content],
      source: { provider: this.host.providerId, model: event.model ?? selection.model },
    })
    const streamRecords = stream === undefined ? [] : [...stream.accumulator.snapshot()]
    const committed = this.host.session.append(
      'assistant/message',
      {
        turn,
        step,
        message,
        stream: streamRecords,
        ...(event.usage === undefined ? {} : { usage: event.usage }),
        ...(event.interrupted === true ? { interrupted: true } : {}),
      },
      { surfaceOp: 'append' },
    )
    this.endStream(stream, {
      kind: 'committed',
      eventType: 'assistant/message',
      seq: committed.seq,
    })
    return String(message.id)
  }

  settleStream(turn: number, step: number, selection: ModelSelection, reason: TurnEndReason): void {
    const stream = this.stream
    if (stream === undefined) return
    this.stream = undefined
    const streamRecords: AssistantStreamRecord[] = [...stream.accumulator.snapshot()]
    const content = [...stream.blocks.entries()]
      .toSorted(([left], [right]) => left - right)
      .flatMap(([, block]): ContentBlock[] =>
        block.text.length === 0
          ? []
          : [
              block.kind === 'reasoning'
                ? { type: 'reasoning', text: block.text }
                : { type: 'text', text: block.text },
            ],
      )
    if (content.length > 0 && reason.kind === 'aborted') {
      const message = createAssistantMessage({
        content,
        source: { provider: this.host.providerId, model: selection.model },
      })
      const committed = this.host.session.append(
        'assistant/message',
        {
          turn,
          step,
          message,
          stream: streamRecords,
          interrupted: true,
        },
        { surfaceOp: 'append' },
      )
      this.endStream(stream, {
        kind: 'committed',
        eventType: 'assistant/message',
        seq: committed.seq,
      })
      return
    }
    if (streamRecords.length > 0) {
      const attempt = this.host.session.append('assistant/attempt', {
        turn,
        step,
        stream: streamRecords,
      })
      this.endStream(stream, {
        kind: 'committed',
        eventType: 'assistant/attempt',
        seq: attempt.seq,
      })
      return
    }
    this.endStream(stream, { kind: 'abandoned' })
  }

  private endStream(
    stream: StreamingAttempt | undefined,
    outcome:
      | {
          kind: 'committed'
          eventType: 'assistant/message' | 'assistant/attempt'
          seq: SessionEvent['seq']
        }
      | { kind: 'abandoned' },
  ): void {
    if (stream === undefined) return
    this.host.dispatch.emit('agent/assistant-stream', {
      frame: {
        type: 'end',
        attemptId: stream.attemptId,
        revision: stream.revision,
        index: stream.frameIndex,
        outcome:
          outcome.kind === 'committed'
            ? { kind: 'committed', eventType: outcome.eventType, seq: outcome.seq }
            : outcome,
      },
    })
  }
}
