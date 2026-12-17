/** Claude Agent SDK 事件与 DSH Hub 协议之间的纯转换。 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, HarnessEvent } from '@plusls/dsh-agent-hub'
import { asRecord } from './record.ts'

type DshToolCallId = Extract<ContentBlock, { type: 'tool-call' }>['id']
type AssistantUsage = NonNullable<Extract<HarnessEvent, { type: 'assistant' }>['usage']>

export interface TranslatedAssistant {
  readonly content: ContentBlock[]
  readonly usage?: AssistantUsage
  readonly model?: string
  readonly uuid?: string
  readonly messageId?: string
  readonly synthetic: boolean
}

export type TranslatedTurnEnd =
  | { readonly reason: 'completed' | 'aborted' | 'max-tokens' | 'refusal' }
  | { readonly reason: 'error'; readonly error: { readonly message: string; readonly code: string | null } }

export type ToolNameResolver = (emittedName: string) => string | undefined

export function messageOfError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function stringOf(record: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

export function containsToolCall(blocks: readonly ContentBlock[]): boolean {
  return blocks.some(block => block.type === 'tool-call')
}

function toolInputArguments(input: unknown): string {
  const serialized = JSON.stringify(input ?? {})
  return serialized === undefined ? '{}' : serialized
}

function toDshBlock(raw: unknown, resolveName: ToolNameResolver): ContentBlock | undefined {
  const block = asRecord(raw)
  if (block === undefined) return undefined
  const type = stringOf(block, 'type')
  switch (type) {
    case 'text': {
      const text = stringOf(block, 'text')
      return text === undefined || text.length === 0 ? undefined : { type: 'text', text }
    }
    case 'thinking': {
      const thinking = stringOf(block, 'thinking')
      return thinking === undefined || thinking.length === 0 ? undefined : { type: 'reasoning', text: thinking }
    }
    case 'tool_use': {
      const id = stringOf(block, 'id')
      const name = stringOf(block, 'name')
      if (id === undefined || name === undefined) return undefined
      const resolved = resolveName(name)
      if (resolved === undefined) return undefined
      return {
        type: 'tool-call',
        id: brandString<DshToolCallId>(id),
        name: resolved,
        arguments: toolInputArguments(block['input']),
      }
    }
    default:
      return undefined
  }
}

function parseUsage(raw: unknown): AssistantUsage | undefined {
  const usage = asRecord(raw)
  if (usage === undefined) return undefined
  const count = (key: string): number | undefined => {
    const value = usage[key]
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
  }
  const inputTokens = count('input_tokens')
  const outputTokens = count('output_tokens')
  if (inputTokens === undefined && outputTokens === undefined) return undefined
  const cacheReadTokens = count('cache_read_input_tokens')
  const cacheWriteTokens = count('cache_creation_input_tokens')
  const resolvedInput = inputTokens ?? 0
  const resolvedOutput = outputTokens ?? 0
  return {
    inputTokens: resolvedInput,
    outputTokens: resolvedOutput,
    totalTokens: resolvedInput + resolvedOutput + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
  }
}

/** 翻译 SDK assistant 消息；含工具调用时由 Hub 当作标准 assistant/tool-call 内容。 */
export function translateAssistant(message: unknown, resolveName: ToolNameResolver): TranslatedAssistant {
  const top = asRecord(message)
  const body = asRecord(top?.['message'])
  const rawContent = body?.['content']
  const content: ContentBlock[] = []
  if (Array.isArray(rawContent)) {
    for (const raw of rawContent) {
      const block = toDshBlock(raw, resolveName)
      if (block !== undefined) content.push(block)
    }
  }
  const usage = parseUsage(body?.['usage'])
  const model = body === undefined ? undefined : stringOf(body, 'model')
  const uuid = top === undefined ? undefined : stringOf(top, 'uuid')
  const messageId = body === undefined ? undefined : stringOf(body, 'id')
  const synthetic = model === '<synthetic>'
  return {
    content,
    ...(usage === undefined ? {} : { usage }),
    ...(model === undefined || synthetic ? {} : { model }),
    ...(uuid === undefined ? {} : { uuid }),
    ...(messageId === undefined ? {} : { messageId }),
    synthetic,
  }
}

export function translateStreamDelta(message: unknown): { block: 'text' | 'reasoning'; index: number; text: string } | undefined {
  const top = asRecord(message)
  const event = asRecord(top?.['event'])
  if (event === undefined || stringOf(event, 'type') !== 'content_block_delta') return undefined
  const index = event['index']
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) return undefined
  const delta = asRecord(event['delta'])
  if (delta === undefined) return undefined
  const deltaType = stringOf(delta, 'type')
  if (deltaType === 'text_delta') {
    const text = stringOf(delta, 'text')
    return text === undefined || text.length === 0 ? undefined : { block: 'text', index, text }
  }
  if (deltaType === 'thinking_delta') {
    const text = stringOf(delta, 'thinking')
    return text === undefined || text.length === 0 ? undefined : { block: 'reasoning', index, text }
  }
  return undefined
}

/** 读取 stream_event 的 message_start 消息 id，用于识别 Claude API 消息边界。 */
export function translateStreamMessageStart(message: unknown): string | undefined {
  const top = asRecord(message)
  const event = asRecord(top?.['event'])
  if (event === undefined || stringOf(event, 'type') !== 'message_start') return undefined
  const body = asRecord(event['message'])
  return body === undefined ? undefined : stringOf(body, 'id')
}

export function translateResult(message: unknown): TranslatedTurnEnd {
  const result = asRecord(message)
  if (result === undefined) return { reason: 'error', error: { message: 'Claude Code returned an invalid result event', code: 'CLAUDE_CODE_INVALID_RESULT' } }
  const subtype = stringOf(result, 'subtype') ?? 'unknown'
  const stopReason = stringOf(result, 'stop_reason')
  if (subtype === 'success' && result['is_error'] !== true) {
    if (stopReason === 'refusal') return { reason: 'refusal' }
    if (stopReason === 'max_tokens') return { reason: 'max-tokens' }
    return { reason: 'completed' }
  }
  const errors = Array.isArray(result['errors'])
    ? result['errors'].filter((entry): entry is string => typeof entry === 'string')
    : []
  const resultText = typeof result['result'] === 'string' ? result['result'] : undefined
  const text = [resultText, ...errors].filter((entry): entry is string => entry !== undefined && entry.length > 0).join('\n')
  return {
    reason: 'error',
    error: {
      message: text.length > 0 ? text : `Claude Code turn failed (${subtype})`,
      code: subtype === 'success' ? 'CLAUDE_CODE_ERROR_RESULT' : `CLAUDE_CODE_${subtype.toUpperCase()}`,
    },
  }
}

export function queuedTurnCount(message: unknown): number {
  const result = asRecord(message)
  const value = result?.['queued_turn_count']
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}
