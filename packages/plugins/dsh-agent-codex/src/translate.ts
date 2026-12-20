/** Codex app-server 事件与 DSH Hub 协议之间的纯转换。 */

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

export type TranslatedTurnEnd =
  | { readonly reason: 'completed' | 'aborted' | 'max-tokens' | 'refusal' }
  | { readonly reason: 'error'; readonly error: { readonly message: string; readonly code: string | null } }

export type ExternalJsonValue = null | boolean | number | string | ExternalJsonValue[] | { [key: string]: ExternalJsonValue }

export function messageOfError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function containsToolCall(blocks: readonly ContentBlock[]): boolean {
  return blocks.some(block => block.type === 'tool-call')
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function nullableNonEmptyString(value: unknown): string | null {
  return nonEmptyString(value) ?? null
}

function sanitizeJson(value: unknown): ExternalJsonValue | undefined {
  if (value === null) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (Array.isArray(value)) return value.map(item => sanitizeJson(item) ?? null)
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
  return value === undefined ? null : sanitizeJson(value) ?? null
}

function fileChangePatch(changes: unknown): { readonly patch: string; readonly paths: string[] } {
  if (!Array.isArray(changes)) return { patch: '', paths: [] }
  const diffs: string[] = []
  const paths: string[] = []
  for (const raw of changes) {
    const record = asRecord(raw)
    if (record === undefined) continue
    const path = nonEmptyString(record['path'])
    if (path !== undefined) paths.push(path)
    const diff = typeof record['diff'] === 'string' ? record['diff'] : undefined
    if (diff !== undefined && diff.trim().length > 0) diffs.push(diff)
  }
  return { patch: diffs.join('\n'), paths }
}

/** 把 Codex 原生工具 item 映射为 Hub externalTools 调用；dsh MCP 工具由独立桥接处理。 */
export function toolCallFromItem(rawItem: unknown): ExternalToolCall | undefined {
  const item = asRecord(rawItem)
  if (item === undefined) return undefined
  const id = nonEmptyString(item['id'])
  if (id === undefined) return undefined
  const type = item['type']
  switch (type) {
    case 'commandExecution': {
      const command = nonEmptyString(item['command'])
      if (command === undefined) return undefined
      return {
        id,
        kind: 'shell',
        kindVersion: 1,
        name: 'shell',
        data: {
          command,
          cwd: nullableNonEmptyString(item['cwd']),
          description: null,
        },
      }
    }
    case 'fileChange': {
      const changes = item['changes']
      const { patch, paths } = fileChangePatch(changes)
      if (patch.length === 0) {
        return {
          id,
          kind: 'adapter_custom',
          adapterCustomKindVersion: 1,
          name: 'fileChange',
          data: jsonValueOf(changes),
        }
      }
      return {
        id,
        kind: 'edit_patch',
        kindVersion: 1,
        name: 'fileChange',
        data: { patch, paths: paths.length === 0 ? null : paths },
      }
    }
    case 'mcpToolCall': {
      const server = nonEmptyString(item['server']) ?? 'mcp'
      if (server === 'dsh') return undefined
      const tool = nonEmptyString(item['tool']) ?? 'tool'
      return {
        id,
        kind: 'adapter_custom',
        adapterCustomKindVersion: 1,
        name: 'mcp__' + server + '__' + tool,
        data: jsonValueOf({ server, tool, arguments: item['arguments'] }),
      }
    }
    case 'webSearch': {
      const query = nonEmptyString(item['query'])
      if (query === undefined) return undefined
      return { id, kind: 'web_search', kindVersion: 1, name: 'webSearch', data: { query } }
    }
    case 'dynamicToolCall': {
      const tool = nonEmptyString(item['tool']) ?? 'tool'
      const namespace = nonEmptyString(item['namespace'])
      return {
        id,
        kind: 'adapter_custom',
        adapterCustomKindVersion: 1,
        name: namespace === undefined ? tool : namespace + '__' + tool,
        data: jsonValueOf({ namespace: namespace ?? null, tool, arguments: item['arguments'] }),
      }
    }
    default:
      return undefined
  }
}

function shellExitCode(outcome: ExternalToolOutcome): number | null {
  if (outcome.status === 'completed') return 0
  if (outcome.status !== 'failed') return null
  const match = /(?:^|\n)(?:Error: )?Exit code (\d+)(?:\r?\n|$)/.exec(outcome.error)
  return match === null ? null : Number(match[1])
}

/** 把结果侧字段补全为与调用同 kind、同版本的 Hub 外部工具结果。 */
export function externalToolResultFor(
  call: ExternalToolCall,
  outcome: ExternalToolOutcome,
  shellExitCodeOverride?: number | null,
): ExternalToolResult {
  switch (call.kind) {
    case 'shell':
      return {
        id: call.id,
        kind: 'shell',
        kindVersion: 1,
        outcome,
        data: { exitCode: shellExitCodeOverride === undefined ? shellExitCode(outcome) : shellExitCodeOverride },
      }
    case 'read':
    case 'write':
    case 'edit_replace':
    case 'edit_patch':
    case 'fetch':
    case 'file_search':
    case 'content_search':
    case 'web_search':
      return { id: call.id, kind: call.kind, kindVersion: 1, outcome, data: null }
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

function mcpResultText(raw: unknown): string {
  const result = asRecord(raw)
  if (result === undefined) return ''
  const content = result['content']
  if (!Array.isArray(content)) return ''
  const texts: string[] = []
  for (const entry of content) {
    const block = asRecord(entry)
    if (block === undefined) continue
    const text = block['text']
    if (typeof text === 'string' && text.length > 0) texts.push(text)
    else {
      const kind = nonEmptyString(block['type'])
      if (kind !== undefined && kind !== 'text') texts.push('[' + kind + ']')
    }
  }
  return texts.join('\n')
}

function dynamicContentText(raw: unknown): string {
  if (!Array.isArray(raw)) return ''
  const texts: string[] = []
  for (const entry of raw) {
    const block = asRecord(entry)
    if (block === undefined) continue
    if (typeof block['text'] === 'string') texts.push(block['text'])
    else if (typeof block['imageUrl'] === 'string') texts.push('[image]')
    else if (typeof block['audioUrl'] === 'string') texts.push('[audio]')
  }
  return texts.join('\n')
}

function changesSummary(changes: unknown): string {
  if (!Array.isArray(changes)) return ''
  const lines: string[] = []
  for (const raw of changes) {
    const record = asRecord(raw)
    if (record === undefined) continue
    const path = nonEmptyString(record['path'])
    const kind = asRecord(record['kind'])
    const kindType = kind !== undefined && typeof kind['type'] === 'string' ? kind['type'] : undefined
    if (path !== undefined) lines.push((kindType === undefined ? '' : kindType + ' ') + path)
  }
  return lines.join('\n')
}

function commandOutcome(item: Readonly<Record<string, unknown>>): ExternalToolOutcome | undefined {
  const status = item['status']
  if (status === 'inProgress') return undefined
  const output = typeof item['aggregatedOutput'] === 'string' ? item['aggregatedOutput'] : null
  const exitCode = typeof item['exitCode'] === 'number' && Number.isFinite(item['exitCode']) ? item['exitCode'] : null
  if (status === 'completed') {
    return { status: 'completed', output: output ?? '', error: null, truncated: false }
  }
  const failedOutput = output === null || output.length === 0 ? null : output
  if (status === 'declined') {
    return { status: 'failed', output: failedOutput, error: 'Command was declined', truncated: false }
  }
  const detail = failedOutput !== null && failedOutput.trim().length > 0
    ? failedOutput
    : (exitCode === null ? 'Command execution failed' : 'Command exited with code ' + String(exitCode))
  return { status: 'failed', output: failedOutput, error: detail, truncated: false }
}

function fileChangeOutcome(item: Readonly<Record<string, unknown>>): ExternalToolOutcome | undefined {
  const status = item['status']
  if (status === 'inProgress') return undefined
  if (status === 'completed') {
    return { status: 'completed', output: changesSummary(item['changes']), error: null, truncated: false }
  }
  if (status === 'declined') {
    return { status: 'failed', output: null, error: 'File changes were declined', truncated: false }
  }
  return { status: 'failed', output: null, error: 'File changes failed to apply', truncated: false }
}

function mcpToolOutcome(item: Readonly<Record<string, unknown>>): ExternalToolOutcome | undefined {
  const status = item['status']
  if (status === 'inProgress') return undefined
  const output = mcpResultText(item['result'])
  if (status === 'completed') {
    return { status: 'completed', output, error: null, truncated: false }
  }
  const error = asRecord(item['error'])
  const message = error === undefined ? undefined : nonEmptyString(error['message'])
  return {
    status: 'failed',
    output: output.length === 0 ? null : output,
    error: message ?? 'MCP tool call failed',
    truncated: false,
  }
}

function dynamicToolOutcome(item: Readonly<Record<string, unknown>>): ExternalToolOutcome | undefined {
  const status = item['status']
  if (status === 'inProgress') return undefined
  const output = dynamicContentText(item['contentItems'])
  if (status === 'completed' && item['success'] !== false) {
    return { status: 'completed', output, error: null, truncated: false }
  }
  return {
    status: 'failed',
    output: output.length === 0 ? null : output,
    error: output.length === 0 ? 'Dynamic tool call failed' : output,
    truncated: false,
  }
}

/** 在 item/completed 时生成外部工具结果；未完成或未知 item 返回 undefined。 */
export function toolResultFromItem(call: ExternalToolCall, rawItem: unknown): ExternalToolResult | undefined {
  const item = asRecord(rawItem)
  if (item === undefined) return undefined
  const type = item['type']
  switch (type) {
    case 'commandExecution': {
      const outcome = commandOutcome(item)
      if (outcome === undefined) return undefined
      const exitCode = typeof item['exitCode'] === 'number' && Number.isFinite(item['exitCode']) ? item['exitCode'] : null
      return externalToolResultFor(call, outcome, outcome.status === 'failed' && item['status'] === 'declined' ? null : exitCode)
    }
    case 'fileChange': {
      const outcome = fileChangeOutcome(item)
      return outcome === undefined ? undefined : externalToolResultFor(call, outcome)
    }
    case 'mcpToolCall': {
      const outcome = mcpToolOutcome(item)
      return outcome === undefined ? undefined : externalToolResultFor(call, outcome)
    }
    case 'webSearch': {
      const results = item['results']
      const output = results === undefined || results === null ? '' : JSON.stringify(results)
      return externalToolResultFor(call, { status: 'completed', output, error: null, truncated: false })
    }
    case 'dynamicToolCall': {
      const outcome = dynamicToolOutcome(item)
      return outcome === undefined ? undefined : externalToolResultFor(call, outcome)
    }
    default:
      return undefined
  }
}

function errorCodeOf(codexErrorInfo: unknown): string | null {
  if (typeof codexErrorInfo === 'string' && codexErrorInfo.length > 0) return codexErrorInfo
  const record = asRecord(codexErrorInfo)
  if (record === undefined) return null
  const keys = Object.keys(record)
  return keys.length > 0 && keys[0] !== undefined ? keys[0] : null
}

/** 翻译 turn/completed 的 turn 状态；inProgress 或未知状态返回 undefined。 */
export function translateTurnEnd(rawTurn: unknown): TranslatedTurnEnd | undefined {
  const turn = asRecord(rawTurn)
  if (turn === undefined) return undefined
  const status = turn['status']
  if (status === 'inProgress' || status === undefined) return undefined
  if (status === 'completed') return { reason: 'completed' }
  if (status === 'interrupted') return { reason: 'aborted' }
  const error = asRecord(turn['error'])
  const message = error === undefined ? undefined : nonEmptyTrimmed(error['message'])
  const code = error === undefined ? undefined : errorCodeOf(error['codexErrorInfo'])
  return {
    reason: 'error',
    error: {
      message: message ?? 'Codex turn failed',
      code: code ?? null,
    },
  }
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** 把 thread/tokenUsage/updated 的 last 用量归一成 DSH usage。 */
export function parseTokenUsage(raw: unknown): AssistantUsage | undefined {
  const usage = asRecord(raw)
  if (usage === undefined) return undefined
  const inputTokens = count(usage['inputTokens'])
  const outputTokens = count(usage['outputTokens'])
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  const totalTokens = count(usage['totalTokens'])
  const cacheReadTokens = count(usage['cachedInputTokens'])
  const cacheWriteTokens = count(usage['cacheWriteInputTokens'])
  const reasoningTokens = count(usage['reasoningOutputTokens'])
  return {
    inputTokens,
    outputTokens,
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  }
}

/** 累加多次模型调用的 usage；只在两侧都提供可选字段时相加。 */
export function addUsage(left: AssistantUsage | undefined, right: AssistantUsage): AssistantUsage {
  if (left === undefined) return { ...right }
  const total = left.totalTokens === undefined && right.totalTokens === undefined
    ? undefined
    : (left.totalTokens ?? 0) + (right.totalTokens ?? 0)
  const cacheRead = left.cacheReadTokens === undefined && right.cacheReadTokens === undefined
    ? undefined
    : (left.cacheReadTokens ?? 0) + (right.cacheReadTokens ?? 0)
  const cacheWrite = left.cacheWriteTokens === undefined && right.cacheWriteTokens === undefined
    ? undefined
    : (left.cacheWriteTokens ?? 0) + (right.cacheWriteTokens ?? 0)
  const reasoning = left.reasoningTokens === undefined && right.reasoningTokens === undefined
    ? undefined
    : (left.reasoningTokens ?? 0) + (right.reasoningTokens ?? 0)
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    ...(total === undefined ? {} : { totalTokens: total }),
    ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
    ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
  }
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const result: string[] = []
  for (const entry of value) {
    if (typeof entry === 'string' && entry.length > 0) result.push(entry)
  }
  return result
}

export function agentMessageText(rawItem: unknown): string | undefined {
  const item = asRecord(rawItem)
  if (item === undefined || item['type'] !== 'agentMessage') return undefined
  return typeof item['text'] === 'string' ? item['text'] : undefined
}

export function agentMessagePhase(rawItem: unknown): string | null {
  const item = asRecord(rawItem)
  if (item === undefined) return null
  return typeof item['phase'] === 'string' ? item['phase'] : null
}

export function reasoningText(rawItem: unknown): string | undefined {
  const item = asRecord(rawItem)
  if (item === undefined || item['type'] !== 'reasoning') return undefined
  const summary = stringArray(item['summary']).join('\n')
  if (summary.length > 0) return summary
  const content = stringArray(item['content']).join('\n')
  return content.length > 0 ? content : undefined
}

export function userMessageText(rawItem: unknown): string | undefined {
  const item = asRecord(rawItem)
  if (item === undefined || item['type'] !== 'userMessage') return undefined
  const content = item['content']
  if (!Array.isArray(content)) return undefined
  const texts: string[] = []
  for (const raw of content) {
    const block = asRecord(raw)
    if (block === undefined) continue
    if (block['type'] === 'text' && typeof block['text'] === 'string') texts.push(block['text'])
  }
  const text = texts.join('\n')
  return text.trim().length === 0 ? undefined : text
}

export function toolCallBlockOf(callId: string, name: string, args: string): ContentBlock {
  return {
    type: 'tool-call',
    id: brandString<DshToolCallId>(callId),
    name,
    arguments: args,
  }
}