/** 外部工具合并视图到主线标准卡片展示模型的纯转换。 */

import type { ExternalToolCall, ExternalToolView } from '../shared/contract.ts'

export type ExternalToolStatus = 'running' | 'completed' | 'failed' | 'cancelled'
export type ExternalToolRowState = 'running' | 'ok' | 'error' | 'stopped'

/** 与公共 DiffBlock 的输入结构一致；来自 write 内容和 edit_replace 前后文本。 */
export interface ExternalToolDiffHunk {
  readonly path: string
  readonly oldText: string | null
  readonly newText: string
}

export interface ExternalToolDisplayModel {
  readonly status: ExternalToolStatus
  readonly state: ExternalToolRowState
  readonly running: boolean
  readonly summary: string
  readonly inputText: string | null
  readonly outputText: string | null
  readonly errorText: string | null
  readonly errorSummary: string | null
  readonly truncated: boolean
  readonly terminal: {
    readonly command: string
    readonly cwd: string | null
    /** 未报告退出码时为 undefined，不把协议里的 null 传成 TerminalBlock 的错误态。 */
    readonly exitCode: number | undefined
  } | null
  readonly diff: readonly ExternalToolDiffHunk[] | null
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/, 1)[0] ?? ''
  return line.trim()
}

function compactJson(value: unknown): string {
  const serialized = JSON.stringify(value) ?? 'null'
  return serialized.length <= 160 ? serialized : serialized.slice(0, 157) + '...'
}

export function unreachable(value: never): never {
  throw new Error('unreachable external tool value: ' + JSON.stringify(value))
}

function summaryOf(call: ExternalToolCall): string {
  switch (call.kind) {
    case 'shell':
      return call.data.command
    case 'read':
    case 'write':
    case 'edit_replace':
      return call.data.path
    case 'edit_patch':
      return call.data.paths === null || call.data.paths.length === 0
        ? firstLine(call.data.patch)
        : call.data.paths.join(', ')
    case 'file_search':
      return call.data.pattern + (call.data.path === null ? '' : ' · ' + call.data.path)
    case 'content_search': {
      const location = [call.data.path, call.data.glob].filter(
        (value): value is string => value !== null,
      )
      return call.data.query + (location.length === 0 ? '' : ' · ' + location.join(' · '))
    }
    case 'web_search':
      return call.data.query
    case 'fetch':
      return call.data.url
    case 'adapter_custom':
      return call.data === null ? '' : compactJson(call.data)
    default:
      return unreachable(call)
  }
}

function inputTextOf(call: ExternalToolCall): string | null {
  switch (call.kind) {
    case 'shell':
    case 'read':
    case 'write':
    case 'edit_replace':
    case 'web_search':
      return null
    case 'edit_patch':
      return call.data.patch
    case 'file_search':
      return call.data.path === null ? null : JSON.stringify({ path: call.data.path }, null, 2)
    case 'content_search': {
      const extra = {
        ...(call.data.path === null ? {} : { path: call.data.path }),
        ...(call.data.glob === null ? {} : { glob: call.data.glob }),
      }
      return Object.keys(extra).length === 0 ? null : JSON.stringify(extra, null, 2)
    }
    case 'fetch':
      return call.data.prompt === null
        ? null
        : JSON.stringify({ prompt: call.data.prompt }, null, 2)
    case 'adapter_custom':
      return call.data === null ? null : JSON.stringify(call.data, null, 2)
    default:
      return unreachable(call)
  }
}

function diffOf(call: ExternalToolCall): readonly ExternalToolDiffHunk[] | null {
  if (call.kind === 'write') {
    return call.data.content === null
      ? null
      : [{ path: call.data.path, oldText: null, newText: call.data.content }]
  }
  if (call.kind === 'edit_replace') {
    return [{ path: call.data.path, oldText: call.data.oldText, newText: call.data.newText }]
  }
  return null
}

function terminalOf(view: ExternalToolView): ExternalToolDisplayModel['terminal'] {
  const call = view.call
  if (call.kind !== 'shell') return null
  return {
    command: call.data.command,
    cwd: call.data.cwd,
    exitCode: view.result?.kind === 'shell' ? (view.result.data.exitCode ?? undefined) : undefined,
  }
}

export function externalToolDisplayModel(view: ExternalToolView): ExternalToolDisplayModel {
  const call = view.call
  const outcome = view.result?.outcome ?? null
  const status: ExternalToolStatus = outcome === null ? 'running' : outcome.status
  const state: ExternalToolRowState =
    status === 'running'
      ? 'running'
      : status === 'completed'
        ? 'ok'
        : status === 'failed'
          ? 'error'
          : 'stopped'
  const errorText = outcome?.status === 'failed' ? outcome.error : null
  const errorSummary = errorText === null ? null : firstLine(errorText) || errorText
  return {
    status,
    state,
    running: outcome === null,
    summary: summaryOf(call),
    inputText: inputTextOf(call),
    outputText: outcome === null ? null : outcome.output,
    errorText,
    errorSummary,
    truncated: outcome?.truncated ?? false,
    terminal: terminalOf(view),
    diff: diffOf(call),
  }
}
