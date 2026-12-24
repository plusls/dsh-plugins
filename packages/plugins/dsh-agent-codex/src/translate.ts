/** Codex 协议类型到 DSH Hub 事件的纯转换；输入均已由 protocol.ts 的 zod schema 解析。 */

import { brandString } from '@deepseek-ai/dsh-brand'
import {
  HARNESS_MCP_SERVER_NAME,
  type ContentBlock,
  type ExternalToolCall,
  type ExternalToolOutcome,
  type ExternalToolResult,
  type HarnessEvent,
} from '@plusls/dsh-agent-hub'
import type {
  AgentMessageItem,
  CodexThreadItem,
  CommandExecutionItem,
  DynamicToolCallItem,
  FileChangeItem,
  FileUpdateChange,
  McpToolCallItem,
  McpToolCallResult,
  ReasoningItem,
  TokenUsageBreakdown,
  TurnCompleted,
  UserMessageItem,
} from './protocol.ts'

type DshToolCallId = Extract<ContentBlock, { type: 'tool-call' }>['id']
type HubUsage = NonNullable<Extract<HarnessEvent, { type: 'assistant' }>['usage']>

/** 一轮内累计的完整 token 用量；所有字段均为数值，避免内部再区分缺失与零。 */
export interface TokenUsageTotals {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly reasoningTokens: number
}

export type TranslatedTurnEnd =
  | { readonly reason: 'completed' | 'aborted' | 'max-tokens' | 'refusal' }
  | {
      readonly reason: 'error'
      readonly error: { readonly message: string; readonly code: string | null }
    }

export function messageOfError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 把 Codex 原生工具 item 映射为 Hub externalTools 调用。null 表示该 item 不是需要上报的外部工具。 */
export function toolCallFromItem(item: CodexThreadItem): ExternalToolCall | null {
  switch (item.type) {
    case 'commandExecution':
      return {
        id: item.id,
        kind: 'shell',
        kindVersion: 1,
        name: 'shell',
        data: {
          command: item.command,
          cwd: item.cwd.length === 0 ? null : item.cwd,
          description: null,
        },
      }
    case 'fileChange': {
      const diffs = item.changes
        .map((change) => change.diff)
        .filter((diff) => diff.trim().length > 0)
      const paths = [
        ...new Set(
          item.changes.flatMap((change) =>
            change.kind.type === 'update' && change.kind.move_path !== null
              ? [change.path, change.kind.move_path]
              : [change.path],
          ),
        ),
      ]
      if (diffs.length === 0) {
        return {
          id: item.id,
          kind: 'adapter_custom',
          adapterCustomKindVersion: 1,
          name: 'fileChange',
          data: item.changes.map((change) => ({
            path: change.path,
            kind:
              change.kind.type === 'update'
                ? { type: 'update', move_path: change.kind.move_path }
                : { type: change.kind.type },
            diff: change.diff,
          })),
        }
      }
      return {
        id: item.id,
        kind: 'edit_patch',
        kindVersion: 1,
        name: 'fileChange',
        data: { patch: diffs.join('\n'), paths: paths.length === 0 ? null : paths },
      }
    }
    case 'mcpToolCall': {
      if (item.server === HARNESS_MCP_SERVER_NAME) return null
      return {
        id: item.id,
        kind: 'adapter_custom',
        adapterCustomKindVersion: 1,
        name: 'mcp__' + item.server + '__' + item.tool,
        data: { server: item.server, tool: item.tool, arguments: item.arguments },
      }
    }
    case 'webSearch':
      if (item.query.length === 0) return null
      return {
        id: item.id,
        kind: 'web_search',
        kindVersion: 1,
        name: 'webSearch',
        data: { query: item.query },
      }
    case 'dynamicToolCall': {
      const namespace = item.namespace !== null && item.namespace.length > 0 ? item.namespace : null
      return {
        id: item.id,
        kind: 'adapter_custom',
        adapterCustomKindVersion: 1,
        name: namespace === null ? item.tool : namespace + '__' + item.tool,
        data: { namespace, tool: item.tool, arguments: item.arguments },
      }
    }
    case 'userMessage':
    case 'agentMessage':
    case 'plan':
    case 'reasoning':
      return null
    default: {
      const exhaustive: never = item
      throw new TypeError('unexpected Codex item ' + JSON.stringify(exhaustive))
    }
  }
}

/** 补全为与调用同 kind、同版本的 Hub 外部工具结果；shellExitCode 为 null 表示没有退出码。 */
export function externalToolResultFor(
  call: ExternalToolCall,
  outcome: ExternalToolOutcome,
  shellExitCode: number | null = null,
): ExternalToolResult {
  switch (call.kind) {
    case 'shell':
      return {
        id: call.id,
        kind: 'shell',
        kindVersion: 1,
        outcome,
        data: { exitCode: shellExitCode },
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

function mcpResultText(result: McpToolCallResult | null): string {
  if (result === null) return ''
  return result.content
    .map((block) => (block.kind === 'text' ? block.text : '[' + block.type + ']'))
    .filter((text) => text.length > 0)
    .join('\n')
}

function dynamicToolText(contentItems: readonly string[] | null): string {
  if (contentItems === null) return ''
  return contentItems.filter((text) => text.length > 0).join('\n')
}

function changesSummary(changes: readonly FileUpdateChange[]): string {
  return changes
    .map((change) =>
      change.kind.type === 'update' && change.kind.move_path !== null
        ? change.kind.type + ' ' + change.path + ' -> ' + change.kind.move_path
        : change.kind.type + ' ' + change.path,
    )
    .join('\n')
}

function commandOutcome(item: CommandExecutionItem): ExternalToolOutcome | null {
  switch (item.status) {
    case 'inProgress':
      return null
    case 'completed':
      return {
        status: 'completed',
        output: item.aggregatedOutput ?? '',
        error: null,
        truncated: false,
      }
    case 'declined': {
      const output =
        item.aggregatedOutput === null || item.aggregatedOutput.length === 0
          ? null
          : item.aggregatedOutput
      return { status: 'failed', output, error: 'Command was declined', truncated: false }
    }
    case 'failed': {
      const output =
        item.aggregatedOutput === null || item.aggregatedOutput.length === 0
          ? null
          : item.aggregatedOutput
      const error =
        output !== null && output.trim().length > 0
          ? output
          : item.exitCode === null
            ? 'Command execution failed'
            : 'Command exited with code ' + String(item.exitCode)
      return { status: 'failed', output, error, truncated: false }
    }
    default: {
      const unreachable: never = item.status
      throw new TypeError('unexpected command execution status ' + JSON.stringify(unreachable))
    }
  }
}

function fileChangeOutcome(item: FileChangeItem): ExternalToolOutcome | null {
  switch (item.status) {
    case 'inProgress':
      return null
    case 'completed':
      return {
        status: 'completed',
        output: changesSummary(item.changes),
        error: null,
        truncated: false,
      }
    case 'declined':
      return {
        status: 'failed',
        output: null,
        error: 'File changes were declined',
        truncated: false,
      }
    case 'failed':
      return {
        status: 'failed',
        output: null,
        error: 'File changes failed to apply',
        truncated: false,
      }
    default: {
      const unreachable: never = item.status
      throw new TypeError('unexpected file change status ' + JSON.stringify(unreachable))
    }
  }
}

function mcpToolOutcome(item: McpToolCallItem): ExternalToolOutcome | null {
  switch (item.status) {
    case 'inProgress':
      return null
    case 'completed':
      return {
        status: 'completed',
        output: mcpResultText(item.result),
        error: null,
        truncated: false,
      }
    case 'failed': {
      const output = mcpResultText(item.result)
      return {
        status: 'failed',
        output: output.length === 0 ? null : output,
        error: item.error === null ? 'MCP tool call failed' : item.error.message,
        truncated: false,
      }
    }
    default: {
      const unreachable: never = item.status
      throw new TypeError('unexpected MCP tool status ' + JSON.stringify(unreachable))
    }
  }
}

function dynamicToolOutcome(item: DynamicToolCallItem): ExternalToolOutcome | null {
  if (item.status === 'inProgress') return null
  const output = dynamicToolText(item.contentItems)
  const succeeded = item.status === 'completed' && item.success !== false
  if (succeeded) {
    return { status: 'completed', output, error: null, truncated: false }
  }
  return {
    status: 'failed',
    output: output.length === 0 ? null : output,
    error: output.length === 0 ? 'Dynamic tool call failed' : output,
    truncated: false,
  }
}

/** 在 item/completed 时生成外部工具结果；null 表示该 item 尚未完成或不需要外部工具结果。 */
export function toolResultFromItem(
  call: ExternalToolCall,
  item: CodexThreadItem,
): ExternalToolResult | null {
  switch (item.type) {
    case 'commandExecution': {
      const outcome = commandOutcome(item)
      if (outcome === null) return null
      return externalToolResultFor(call, outcome, item.status === 'declined' ? null : item.exitCode)
    }
    case 'fileChange': {
      const outcome = fileChangeOutcome(item)
      return outcome === null ? null : externalToolResultFor(call, outcome)
    }
    case 'mcpToolCall': {
      const outcome = mcpToolOutcome(item)
      return outcome === null ? null : externalToolResultFor(call, outcome)
    }
    case 'webSearch': {
      const output = item.results === null ? '' : JSON.stringify(item.results)
      return externalToolResultFor(call, {
        status: 'completed',
        output,
        error: null,
        truncated: false,
      })
    }
    case 'dynamicToolCall': {
      const outcome = dynamicToolOutcome(item)
      return outcome === null ? null : externalToolResultFor(call, outcome)
    }
    case 'userMessage':
    case 'agentMessage':
    case 'plan':
    case 'reasoning':
      return null
    default: {
      const unreachable: never = item
      throw new TypeError('unexpected Codex item ' + JSON.stringify(unreachable))
    }
  }
}

/**
 * 翻译 turn/completed 的 turn 状态；null 表示 turn 尚未结束（inProgress）。
 * failed 分支由协议 schema 保证带具体 error。
 */
export function translateTurnEnd(turn: TurnCompleted): TranslatedTurnEnd | null {
  switch (turn.status) {
    case 'inProgress':
      return null
    case 'completed':
      return { reason: 'completed' }
    case 'interrupted':
      return { reason: 'aborted' }
    case 'failed': {
      const error = turn.error
      const message =
        error !== null && error.message.trim().length > 0 ? error.message : 'Codex turn failed'
      return { reason: 'error', error: { message, code: error === null ? null : error.code } }
    }
    default: {
      const unreachable: never = turn
      throw new TypeError('unexpected Codex turn status ' + JSON.stringify(unreachable))
    }
  }
}

/** 把协议 breakdown 转成完整用量；所有字段均为非负整数。 */
export function parseTokenUsage(usage: TokenUsageBreakdown): TokenUsageTotals {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    cacheReadTokens: usage.cachedInputTokens,
    cacheWriteTokens: usage.cacheWriteInputTokens,
    reasoningTokens: usage.reasoningOutputTokens,
  }
}

/** 累加用量；left 为 null 表示本轮尚未收到上一笔用量。 */
export function addUsage(left: TokenUsageTotals | null, right: TokenUsageTotals): TokenUsageTotals {
  if (left === null) return { ...right }
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
    reasoningTokens: left.reasoningTokens + right.reasoningTokens,
  }
}

export function hubUsage(usage: TokenUsageTotals): HubUsage {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    reasoningTokens: usage.reasoningTokens,
  }
}

export function agentMessageText(item: AgentMessageItem): string {
  return item.text
}

/** 返回推理文本；null 表示 summary 与 content 都为空。 */
export function reasoningText(item: ReasoningItem): string | null {
  const summary = item.summary.join('\n')
  if (summary.length > 0) return summary
  const content = item.content.join('\n')
  return content.length > 0 ? content : null
}

/** 返回用户消息文本；null 表示没有可展示的文本内容。 */
export function userMessageText(item: UserMessageItem): string | null {
  const texts: string[] = []
  for (const entry of item.content) {
    if (entry.type === 'text') texts.push(entry.text)
  }
  const text = texts.join('\n')
  return text.trim().length === 0 ? null : text
}

export function toolCallBlockOf(callId: string, name: string, args: string): ContentBlock {
  return {
    type: 'tool-call',
    id: brandString<DshToolCallId>(callId),
    name,
    arguments: args,
  }
}
