import { brandString } from '@deepseek-ai/dsh-brand'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { validateSessionLog } from '@deepseek-ai/dsh-session-store'
import { describe, expect, it } from 'vitest'
import { buildHistorySeed } from '../src/host/import.ts'
import type { HarnessHistoryMessage } from '../src/shared/contract.ts'

function idSource(): () => string {
  let next = 0
  return () => `message-${++next}`
}

function validate(events: readonly SessionEvent[]): void {
  const header: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id: brandString<SessionId>('history-seed-test'),
    createdAt: events[0]?.time ?? 0,
    isSeeded: false,
  }
  validateSessionLog(header, events)
}

const text = (value: string): ContentBlock => ({ type: 'text', text: value })

describe('buildHistorySeed', () => {
  it('builds multiple turns and a system head only on the first', () => {
    const messages: HarnessHistoryMessage[] = [
      { role: 'user', content: [text('u1')], time: 100 },
      { role: 'assistant', content: [text('a1')], time: 200 },
      { role: 'user', content: [text('u2')], time: 300 },
      { role: 'assistant', content: [text('a2')], time: 400 },
    ]
    const events = buildHistorySeed(messages, { nextId: idSource() })
    expect(events.map((event) => event.type)).toEqual([
      'turn/start',
      'step/start',
      'system/message',
      'user/message',
      'assistant/message',
      'step/end',
      'turn/end',
      'turn/start',
      'step/start',
      'user/message',
      'assistant/message',
      'step/end',
      'turn/end',
    ])
    expect(events.filter((event) => event.type === 'system/message')).toHaveLength(1)
    expect(events[0]).toMatchObject({ data: { turn: 1 } })
    expect(events[7]).toMatchObject({ type: 'turn/start', data: { turn: 2 } })
    expect(events[8]).toMatchObject({ type: 'step/start', data: { turn: 2, step: 1 } })
    expect(events[9]).toMatchObject({
      type: 'user/message',
      surfaceOp: 'append',
      data: { id: 'message-4', content: messages[2]!.content },
    })
    expect(events[10]).toMatchObject({
      type: 'assistant/message',
      surfaceOp: 'append',
      data: { turn: 2, step: 1, message: { id: 'message-5' } },
    })
    expect(events[12]).toMatchObject({
      type: 'turn/end',
      data: { turn: 2, reason: { kind: 'completed' } },
    })
    validate(events)
  })

  it('advances steps for consecutive assistant messages in one turn', () => {
    const messages: HarnessHistoryMessage[] = [
      { role: 'user', content: [text('question')], time: 100 },
      { role: 'assistant', content: [text('first')], time: 200 },
      { role: 'assistant', content: [text('second')], time: 300 },
    ]
    const events = buildHistorySeed(messages, { nextId: idSource() })
    expect(events.map((event) => event.type)).toEqual([
      'turn/start',
      'step/start',
      'system/message',
      'user/message',
      'assistant/message',
      'step/end',
      'step/start',
      'assistant/message',
      'step/end',
      'turn/end',
    ])
    expect(events[4]).toMatchObject({
      data: { turn: 1, step: 1, message: { content: messages[1]!.content } },
    })
    expect(events[5]).toMatchObject({ type: 'step/end', data: { turn: 1, step: 1 } })
    expect(events[6]).toMatchObject({ type: 'step/start', data: { turn: 1, step: 2 } })
    expect(events[7]).toMatchObject({
      data: { turn: 1, step: 2, message: { content: messages[2]!.content } },
    })
    expect(events[9]).toMatchObject({
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'completed' } },
    })
    expect(events.map((event) => event.time)).toEqual([
      100, 100, 100, 100, 200, 200, 300, 300, 300, 300,
    ])
    validate(events)
  })

  it('preserves image and file content blocks', () => {
    const image: ContentBlock = {
      type: 'image',
      attachment: {
        attachmentId: AttachmentId('sha256:image'),
        mediaType: 'image/png',
        bytes: 4,
        width: 1,
        height: 1,
      },
    }
    const file: ContentBlock = {
      type: 'file',
      attachment: { attachmentId: AttachmentId('sha256:file'), name: 'note.txt', bytes: 4 },
    }
    const content = [text('look'), image, file]
    const events = buildHistorySeed(
      [
        { role: 'user', content, time: 1 },
        { role: 'assistant', content: [text('seen')], time: 2 },
      ],
      { nextId: idSource() },
    )
    const event = events[3]
    if (event?.type !== 'user/message') throw new Error('user/message event is missing')
    expect(event.data.content).toEqual(content)
    validate(events)
  })

  it('keeps event times non-decreasing and defaults missing times to now', () => {
    const events = buildHistorySeed(
      [
        { role: 'user', content: [text('answer later')], time: 2_000 },
        { role: 'assistant', content: [text('out of order')], time: 1_000 },
        { role: 'user', content: [text('next')] },
      ],
      { now: 3_000, nextId: idSource() },
    )
    const times = events.map((event) => event.time)
    expect(times).toEqual(times.toSorted((left, right) => left - right))
    expect(times.filter((time) => time === 3_000).length).toBeGreaterThan(0)
    validate(events)
    const defaulted = buildHistorySeed(
      [
        { role: 'user', content: [text('hi')] },
        { role: 'assistant', content: [text('hello')] },
      ],
      { now: 1_234, nextId: idSource() },
    )
    expect(defaulted.every((event) => event.time === 1_234)).toBe(true)
    validate(defaulted)
  })

  const invalidRole: HarnessHistoryMessage = { role: 'user', content: [text('hi')], time: 1 }
  // 绕过类型校验构造运行时非法角色，模拟未通过宿主校验的外部输入。
  Reflect.set(invalidRole, 'role', 'tool')
  it.each<[string, readonly HarnessHistoryMessage[], RegExp]>([
    ['empty history', [], /empty/u],
    [
      'assistant without a preceding user',
      [{ role: 'assistant', content: [text('hi')], time: 1 }],
      /preceding user/u,
    ],
    ['unsupported role', [invalidRole], /role/u],
    ['invalid time', [{ role: 'user', content: [text('hi')], time: 1.5 }], /time/u],
  ])('rejects invalid history: %s', (_label, messages, message) => {
    expect(() => buildHistorySeed(messages, { nextId: idSource() })).toThrow(message)
  })
})
