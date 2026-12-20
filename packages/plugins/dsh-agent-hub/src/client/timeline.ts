/** 统一 timeline 主线节点数据类型与 adapter 渲染器注册表。 */

import { useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import {
  ADAPTER_ID_PATTERN,
  TIMELINE_KIND_PATTERN,
  type ExternalToolView,
} from '../shared/contract.ts'
import type { JsonValue } from '../shared/schema/common.ts'

export const TIMELINE_NODE_KIND = 'agent-hub-timeline'

export interface AdapterCustomNodeEvent {
  readonly type: 'adapter_custom'
  readonly id: string
  readonly kind: string
  readonly kindVersion: number
  readonly data: JsonValue
}

export type TimelineNodeData =
  { readonly type: 'external-tool'; readonly view: ExternalToolView } | AdapterCustomNodeEvent

export interface HarnessExternalToolRenderProps {
  readonly adapterType: string
  readonly sessionId: string
  readonly seq: number
  readonly view: ExternalToolView
}

export type HarnessExternalToolRenderer = (props: HarnessExternalToolRenderProps) => ReactNode

export interface HarnessTimelineRenderProps {
  readonly adapterType: string
  readonly sessionId: string
  readonly seq: number
  readonly id: string
  readonly kind: string
  readonly kindVersion: number
  readonly data: JsonValue
}

export type HarnessTimelineRenderer = (props: HarnessTimelineRenderProps) => ReactNode

const externalToolRenderers = new Map<string, HarnessExternalToolRenderer>()
const timelineRenderers = new Map<string, HarnessTimelineRenderer>()
const listeners = new Set<() => void>()

function rendererKey(adapterType: string, name: string, version: number): string {
  return adapterType + '\u0000' + name + '\u0000' + String(version)
}

function notify(): void {
  for (const listener of listeners) listener()
}

function validateAdapterType(adapterType: string): void {
  if (!ADAPTER_ID_PATTERN.test(adapterType)) {
    throw new TypeError('invalid harness adapter type: ' + JSON.stringify(adapterType))
  }
}

function validateVersion(version: number, label: string): void {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(label + ' must be a positive safe integer')
  }
}

export function subscribeHarnessExternalToolRenderers(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getHarnessExternalToolRenderer(
  adapterType: string,
  toolName: string,
  version: number,
): HarnessExternalToolRenderer | undefined {
  return externalToolRenderers.get(rendererKey(adapterType, toolName, version))
}

export function useHarnessExternalToolRenderer(
  adapterType: string | undefined,
  toolName: string,
  version: number,
): HarnessExternalToolRenderer | undefined {
  return useSyncExternalStore(subscribeHarnessExternalToolRenderers, () =>
    adapterType === undefined
      ? undefined
      : getHarnessExternalToolRenderer(adapterType, toolName, version),
  )
}

/**
 * 注册 adapter 自定义外部工具渲染器；按 adapter 类型、原始工具名和 adapterCustomKindVersion 匹配。
 * @returns 注销函数，可重复调用，只移除本次注册。
 */
export function registerHarnessExternalToolRenderer(
  adapterType: string,
  toolName: string,
  version: number,
  renderer: HarnessExternalToolRenderer,
): () => void {
  validateAdapterType(adapterType)
  if (toolName.length === 0) throw new TypeError('harness external tool name must not be empty')
  validateVersion(version, 'harness external tool version')
  if (typeof renderer !== 'function')
    throw new TypeError('harness external tool renderer must be a function')
  const key = rendererKey(adapterType, toolName, version)
  if (externalToolRenderers.has(key)) {
    throw new Error(
      'harness external tool renderer already registered for ' +
        adapterType +
        '/' +
        toolName +
        '/' +
        String(version),
    )
  }
  externalToolRenderers.set(key, renderer)
  notify()
  let active = true
  return () => {
    if (!active) return
    active = false
    if (externalToolRenderers.get(key) !== renderer) return
    externalToolRenderers.delete(key)
    notify()
  }
}

export function subscribeHarnessTimelineRenderers(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getHarnessTimelineRenderer(
  adapterType: string,
  kind: string,
  version: number,
): HarnessTimelineRenderer | undefined {
  return timelineRenderers.get(rendererKey(adapterType, kind, version))
}

export function useHarnessTimelineRenderer(
  adapterType: string | undefined,
  kind: string,
  version: number,
): HarnessTimelineRenderer | undefined {
  return useSyncExternalStore(subscribeHarnessTimelineRenderers, () =>
    adapterType === undefined ? undefined : getHarnessTimelineRenderer(adapterType, kind, version),
  )
}

/**
 * 注册 adapter_custom 非工具事件的渲染器；按 adapter 类型、kind 和 kindVersion 匹配。
 * @returns 注销函数，可重复调用，只移除本次注册。
 */
export function registerHarnessTimelineRenderer(
  adapterType: string,
  kind: string,
  version: number,
  renderer: HarnessTimelineRenderer,
): () => void {
  validateAdapterType(adapterType)
  if (!TIMELINE_KIND_PATTERN.test(kind)) {
    throw new TypeError('invalid harness timeline kind: ' + JSON.stringify(kind))
  }
  validateVersion(version, 'harness timeline version')
  if (typeof renderer !== 'function')
    throw new TypeError('harness timeline renderer must be a function')
  const key = rendererKey(adapterType, kind, version)
  if (timelineRenderers.has(key)) {
    throw new Error(
      'harness timeline renderer already registered for ' +
        adapterType +
        '/' +
        kind +
        '/' +
        String(version),
    )
  }
  timelineRenderers.set(key, renderer)
  notify()
  let active = true
  return () => {
    if (!active) return
    active = false
    if (timelineRenderers.get(key) !== renderer) return
    timelineRenderers.delete(key)
    notify()
  }
}
