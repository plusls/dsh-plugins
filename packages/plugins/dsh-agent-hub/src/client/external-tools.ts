/** 外部工具展示模型、自定义渲染器注册表与公共常量。 */

import { useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { ADAPTER_ID_PATTERN, type ExternalToolInput, type ExternalToolView } from '../shared/contract.ts'

export const EXTERNAL_TOOL_NODE_KIND = 'agent-hub-external-tool'

export interface HarnessExternalToolRenderProps {
  readonly sessionId: string
  readonly seq: number
  readonly view: ExternalToolView
}

export type HarnessExternalToolRenderer = (props: HarnessExternalToolRenderProps) => ReactNode

const renderers = new Map<string, HarnessExternalToolRenderer>()
const listeners = new Set<() => void>()

function rendererKey(adapterId: string, toolName: string): string {
  return adapterId + '\u0000' + toolName
}

function notify(): void {
  for (const listener of listeners) listener()
}

export function subscribeHarnessExternalToolRenderers(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function getHarnessExternalToolRenderer(
  adapterId: string,
  toolName: string,
): HarnessExternalToolRenderer | undefined {
  return renderers.get(rendererKey(adapterId, toolName))
}

export function useHarnessExternalToolRenderer(
  adapterId: string,
  toolName: string,
): HarnessExternalToolRenderer | undefined {
  return useSyncExternalStore(
    subscribeHarnessExternalToolRenderers,
    () => getHarnessExternalToolRenderer(adapterId, toolName),
  )
}

/**
 * 注册 adapter 自定义外部工具渲染器；同一 adapterId 和原始工具名只能注册一次。
 * 渲染器优先于 Hub 标准卡片，未注册时回退到按 kind 的标准渲染器。
 * @param adapterId - adapter 实例 id。
 * @param toolName - harness 原始工具名。
 * @param renderer - 接收合并后调用与结果的渲染函数。
 * @returns 注销函数，可重复调用，只移除本次注册。
 */
export function registerHarnessExternalToolRenderer(
  adapterId: string,
  toolName: string,
  renderer: HarnessExternalToolRenderer,
): () => void {
  if (!ADAPTER_ID_PATTERN.test(adapterId)) {
    throw new TypeError('invalid harness adapter id: ' + JSON.stringify(adapterId))
  }
  if (toolName.length === 0) throw new TypeError('harness external tool name must not be empty')
  if (typeof renderer !== 'function') throw new TypeError('harness external tool renderer must be a function')
  const key = rendererKey(adapterId, toolName)
  if (renderers.has(key)) {
    throw new Error('harness external tool renderer already registered for ' + adapterId + '/' + toolName)
  }
  renderers.set(key, renderer)
  notify()
  let active = true
  return () => {
    if (!active) return
    active = false
    if (renderers.get(key) !== renderer) return
    renderers.delete(key)
    notify()
  }
}

export type ExternalToolStatus = 'running' | 'completed' | 'failed' | 'cancelled'

export interface ExternalToolDisplayModel {
  readonly status: ExternalToolStatus
  readonly running: boolean
  readonly summary: string
  readonly inputText: string
  readonly outputText: string | null
  readonly errorText: string | null
  readonly truncated: boolean
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/, 1)[0] ?? ''
  return line.trim()
}

function compactJson(value: unknown): string {
  const serialized = JSON.stringify(value) ?? 'null'
  return serialized.length <= 160 ? serialized : serialized.slice(0, 157) + '...'
}

function unreachable(value: never): never {
  throw new Error('unreachable external tool value: ' + JSON.stringify(value))
}

function summaryOf(input: ExternalToolInput): string {
  switch (input.kind) {
    case 'shell':
      return input.command
    case 'read':
    case 'write':
      return input.path
    case 'edit':
      return input.form === 'replace' ? input.path : input.paths.length > 0 ? input.paths.join(', ') : firstLine(input.patch)
    case 'search': {
      const scope = input.scope === 'content' ? 'content' : input.scope === 'files' ? 'files' : 'web'
      const location = input.path ?? input.glob
      return scope + ': ' + input.query + (location === null ? '' : ' · ' + location)
    }
    case 'fetch':
      return input.url + (input.method === null ? '' : ' · ' + input.method)
    case 'code': {
      const source = firstLine(input.source)
      return input.language === null ? source : input.language + ': ' + source
    }
    case 'subagent':
      return input.description ?? input.prompt ?? ''
    case 'plan':
      return firstLine(input.text)
    case 'todo':
      return input.items.map(item => item.text).join(' · ')
    case 'other':
      return compactJson(input.input)
    default:
      return unreachable(input)
  }
}

export function externalToolDisplayModel(view: ExternalToolView): ExternalToolDisplayModel {
  const outcome = view.outcome
  const status: ExternalToolStatus = outcome === null ? 'running' : outcome.status
  const inputText = JSON.stringify(view.call.input, null, 2)
  const outputText = outcome === null || outcome.status === 'cancelled' ? null : outcome.output
  const errorText = outcome?.status === 'failed' ? outcome.error : null
  return {
    status,
    running: outcome === null,
    summary: summaryOf(view.call.input),
    inputText,
    outputText,
    errorText,
    truncated: outcome?.truncated ?? false,
  }
}
