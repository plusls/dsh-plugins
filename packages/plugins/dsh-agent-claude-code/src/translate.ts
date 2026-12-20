/** Claude Agent SDK 事件与 DSH Hub 协议之间的纯转换。 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  ContentBlock,
  ExternalToolCall,
  ExternalToolOutcome,
  ExternalToolResult,
  HarnessEvent,
} from '@plusls/dsh-agent-hub'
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
  /** 不属于 DSH MCP 桥、由 Claude Code 自己执行的原生工具调用。 */
  readonly externalToolCalls: readonly ExternalToolCall[]
}

export type TranslatedTurnEnd =
  | { readonly reason: 'completed' | 'aborted' | 'max-tokens' | 'refusal' }
  | {
      readonly reason: 'error'
      readonly error: { readonly message: string; readonly code: string | null }
    }

export type ToolNameResolver = (emittedName: string) => string | undefined

export function messageOfError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function stringOf(record: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

export function containsToolCall(blocks: readonly ContentBlock[]): boolean {
  return blocks.some((block) => block.type === 'tool-call')
}

function toolInputArguments(input: unknown): string {
  const serialized = JSON.stringify(input ?? {})
  return serialized === undefined ? '{}' : serialized
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function nullableNonEmptyString(value: unknown): string | null {
  return nonEmptyString(value) ?? null
}

type ExternalJsonValue =
  null | boolean | number | string | ExternalJsonValue[] | { [key: string]: ExternalJsonValue }

function sanitizeJson(value: unknown): ExternalJsonValue | undefined {
  if (value === null) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (Array.isArray(value)) return value.map((item) => sanitizeJson(item) ?? null)
  if (typeof value === 'object') {
    const result: Record<string, ExternalJsonValue> = {}
    for (const [key, item] of Object.entries(value)) {
      const sanitized = sanitizeJson(item)
      if (sanitized !== undefined) result[key] = sanitized
    }
    return result
  }
  return undefined
}

function jsonValueOf(value: unknown): ExternalJsonValue {
  return value === undefined ? null : (sanitizeJson(value) ?? null)
}

function standardToolCallOf(
  id: string,
  name: string,
  record: Readonly<Record<string, unknown>>,
): ExternalToolCall | undefined {
  switch (name) {
    case 'Bash': {
      const command = nonEmptyString(record['command'])
      if (command === undefined) return undefined
      return {
        id,
        kind: 'shell',
        kindVersion: 1,
        name,
        data: {
          command,
          cwd: nullableNonEmptyString(record['cwd']),
          description: nullableString(record['description']),
        },
      }
    }
    case 'Read': {
      const path = nonEmptyString(record['file_path'])
      if (path === undefined) return undefined
      const offset = record['offset']
      const limit = record['limit']
      return {
        id,
        kind: 'read',
        kindVersion: 1,
        name,
        data: {
          path,
          offset:
            typeof offset === 'number' && Number.isInteger(offset) && offset >= 0 ? offset : null,
          limit: typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? limit : null,
        },
      }
    }
    case 'Write': {
      const path = nonEmptyString(record['file_path'])
      if (path === undefined) return undefined
      return {
        id,
        kind: 'write',
        kindVersion: 1,
        name,
        data: { path, content: nullableString(record['content']) },
      }
    }
    case 'Edit': {
      const path = nonEmptyString(record['file_path'])
      const oldText = record['old_string']
      const newText = record['new_string']
      if (path === undefined || typeof oldText !== 'string' || typeof newText !== 'string')
        return undefined
      return {
        id,
        kind: 'edit_replace',
        kindVersion: 1,
        name,
        data: { path, oldText, newText },
      }
    }
    case 'Glob': {
      const pattern = nonEmptyString(record['pattern'])
      if (pattern === undefined) return undefined
      return {
        id,
        kind: 'file_search',
        kindVersion: 1,
        name,
        data: { pattern, path: nullableNonEmptyString(record['path']) },
      }
    }
    case 'Grep': {
      const query = nonEmptyString(record['pattern'])
      if (query === undefined) return undefined
      return {
        id,
        kind: 'content_search',
        kindVersion: 1,
        name,
        data: {
          query,
          path: nullableNonEmptyString(record['path']),
          glob: nullableNonEmptyString(record['glob']),
        },
      }
    }
    case 'WebSearch': {
      const query = nonEmptyString(record['query'])
      if (query === undefined) return undefined
      return { id, kind: 'web_search', kindVersion: 1, name, data: { query } }
    }
    case 'WebFetch': {
      const url = nonEmptyString(record['url'])
      if (url === undefined) return undefined
      return {
        id,
        kind: 'fetch',
        kindVersion: 1,
        name,
        data: { url, prompt: nullableString(record['prompt']) },
      }
    }
    default:
      return undefined
  }
}

function externalToolCallOf(id: string, name: string, input: unknown): ExternalToolCall {
  const record = asRecord(input)
  if (record !== undefined) {
    const standard = standardToolCallOf(id, name, record)
    if (standard !== undefined) return standard
  }
  return {
    id,
    kind: 'adapter_custom',
    adapterCustomKindVersion: 1,
    name,
    data: jsonValueOf(input),
  }
}

function toDshBlock(raw: unknown): ContentBlock | undefined {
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
      return thinking === undefined || thinking.length === 0
        ? undefined
        : { type: 'reasoning', text: thinking }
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
export function translateAssistant(
  message: unknown,
  resolveName: ToolNameResolver,
): TranslatedAssistant {
  const top = asRecord(message)
  const body = asRecord(top?.['message'])
  const rawContent = body?.['content']
  const content: ContentBlock[] = []
  const externalToolCalls: ExternalToolCall[] = []
  if (Array.isArray(rawContent)) {
    for (const raw of rawContent) {
      const block = asRecord(raw)
      if (block !== undefined && stringOf(block, 'type') === 'tool_use') {
        const id = stringOf(block, 'id')
        const name = stringOf(block, 'name')
        if (id === undefined || name === undefined || name.length === 0) continue
        const resolved = resolveName(name)
        if (resolved === undefined) {
          externalToolCalls.push(externalToolCallOf(id, name, block['input']))
          continue
        }
        content.push({
          type: 'tool-call',
          id: brandString<DshToolCallId>(id),
          name: resolved,
          arguments: toolInputArguments(block['input']),
        })
        continue
      }
      const mapped = toDshBlock(raw)
      if (mapped !== undefined) content.push(mapped)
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
    externalToolCalls,
  }
}

export function translateStreamDelta(
  message: unknown,
): { block: 'text' | 'reasoning'; index: number; text: string } | undefined {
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

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const texts: string[] = []
  for (const raw of content) {
    const block = asRecord(raw)
    if (block === undefined || stringOf(block, 'type') !== 'text') continue
    const text = stringOf(block, 'text')
    if (text !== undefined && text.length > 0) texts.push(text)
  }
  return texts.join('\n')
}

function toolResultOutcome(content: unknown, failed: boolean): ExternalToolOutcome {
  const text = toolResultText(content)
  if (failed) {
    return {
      status: 'failed',
      output: null,
      error: text.length === 0 ? 'Tool failed' : text,
      truncated: false,
    }
  }
  return { status: 'completed', output: text, error: null, truncated: false }
}

export interface TranslatedToolResult {
  readonly callId: string
  readonly outcome: ExternalToolOutcome
}

/** 把结果侧字段补全为与调用同 kind、同版本的 Hub 外部工具结果。 */
export function externalToolResultFor(
  call: ExternalToolCall,
  outcome: ExternalToolOutcome,
): ExternalToolResult {
  switch (call.kind) {
    case 'shell':
      return {
        id: call.id,
        kind: 'shell',
        kindVersion: 1,
        outcome,
        data: { exitCode: shellExitCode(outcome) },
      }
    case 'read':
      return { id: call.id, kind: 'read', kindVersion: 1, outcome, data: null }
    case 'write':
      return { id: call.id, kind: 'write', kindVersion: 1, outcome, data: null }
    case 'edit_replace':
      return { id: call.id, kind: 'edit_replace', kindVersion: 1, outcome, data: null }
    case 'edit_patch':
      return { id: call.id, kind: 'edit_patch', kindVersion: 1, outcome, data: null }
    case 'fetch':
      return { id: call.id, kind: 'fetch', kindVersion: 1, outcome, data: null }
    case 'file_search':
      return { id: call.id, kind: 'file_search', kindVersion: 1, outcome, data: null }
    case 'content_search':
      return { id: call.id, kind: 'content_search', kindVersion: 1, outcome, data: null }
    case 'web_search':
      return { id: call.id, kind: 'web_search', kindVersion: 1, outcome, data: null }
    case 'adapter_custom':
      return {
        id: call.id,
        kind: 'adapter_custom',
        adapterCustomKindVersion: call.adapterCustomKindVersion,
        outcome,
        data: null,
      }
    default: {
      const unreachable: never = call
      throw new TypeError('unreachable external tool call: ' + JSON.stringify(unreachable))
    }
  }
}

function shellExitCode(outcome: ExternalToolOutcome): number | null {
  if (outcome.status === 'completed') return 0
  if (outcome.status !== 'failed') return null
  const match = /(?:^|\n)(?:Error: )?Exit code (\d+)(?:\r?\n|$)/.exec(outcome.error)
  return match === null ? null : Number(match[1])
}

/** 从 SDK user 消息读取原生工具结果；历史重放与子代理消息不参与当前 turn 的外部工具记录。 */
export function translateToolResults(message: unknown): TranslatedToolResult[] {
  const top = asRecord(message)
  if (top === undefined || stringOf(top, 'type') !== 'user' || top['isReplay'] === true) return []
  if (top['parent_tool_use_id'] !== undefined && top['parent_tool_use_id'] !== null) return []
  const body = asRecord(top['message'])
  const rawContent = body?.['content']
  if (!Array.isArray(rawContent)) return []
  const results: TranslatedToolResult[] = []
  for (const raw of rawContent) {
    const block = asRecord(raw)
    if (block === undefined || stringOf(block, 'type') !== 'tool_result') continue
    const callId = stringOf(block, 'tool_use_id')
    if (callId === undefined || callId.length === 0) continue
    results.push({
      callId,
      outcome: toolResultOutcome(block['content'], block['is_error'] === true),
    })
  }
  return results
}

export function translateResult(message: unknown): TranslatedTurnEnd {
  const result = asRecord(message)
  if (result === undefined)
    return {
      reason: 'error',
      error: {
        message: 'Claude Code returned an invalid result event',
        code: 'CLAUDE_CODE_INVALID_RESULT',
      },
    }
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
  const text = [resultText, ...errors]
    .filter((entry): entry is string => entry !== undefined && entry.length > 0)
    .join('\n')
  return {
    reason: 'error',
    error: {
      message: text.length > 0 ? text : `Claude Code turn failed (${subtype})`,
      code:
        subtype === 'success' ? 'CLAUDE_CODE_ERROR_RESULT' : `CLAUDE_CODE_${subtype.toUpperCase()}`,
    },
  }
}

export function queuedTurnCount(message: unknown): number {
  const result = asRecord(message)
  const value = result?.['queued_turn_count']
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}
