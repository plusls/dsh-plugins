/** Hub 时间线条目的浏览器渲染注册表；只处理 plugin 提供条目，Hub 标准条目由内置组件渲染。 */

import { useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { PluginTimelineEntry } from '../shared/contract.ts'
import { ADAPTER_ID_PATTERN, TIMELINE_KIND_PATTERN } from '../shared/contract.ts'

export interface HarnessTimelineRenderProps {
  readonly adapterId: string
  readonly sessionId: string
  readonly seq: number
  readonly entry: PluginTimelineEntry
}

export type HarnessTimelineRenderer = (props: HarnessTimelineRenderProps) => ReactNode

const renderers = new Map<string, HarnessTimelineRenderer>()
const listeners = new Set<() => void>()

function rendererKey(adapterId: string, kind: string, version: number): string {
  return adapterId + '/' + kind + '/' + String(version)
}

function notify(): void {
  for (const listener of listeners) listener()
}

export function subscribeHarnessTimelineRenderers(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function getHarnessTimelineRenderer(
  adapterId: string,
  kind: string,
  version: number,
): HarnessTimelineRenderer | undefined {
  return renderers.get(rendererKey(adapterId, kind, version))
}

export function useHarnessTimelineRenderer(
  adapterId: string,
  kind: string,
  version: number,
): HarnessTimelineRenderer | undefined {
  return useSyncExternalStore(
    subscribeHarnessTimelineRenderers,
    () => getHarnessTimelineRenderer(adapterId, kind, version),
  )
}

/**
 * 注册 adapter 私有时间线条目的渲染器；同一 adapterId、kind、version 只能注册一次。
 * @param adapterId - adapter 实例 id，必须满足 ADAPTER_ID_PATTERN。
 * @param kind - 时间线条目 kind，必须满足 TIMELINE_KIND_PATTERN。
 * @param version - adapter 自定义条目版本，正整数。
 * @param renderer - 渲染函数，可以作为 React 组件使用。
 * @returns 注销函数，可重复调用，只移除本次注册。
 */
export function registerHarnessTimelineRenderer(
  adapterId: string,
  kind: string,
  version: number,
  renderer: HarnessTimelineRenderer,
): () => void {
  if (!ADAPTER_ID_PATTERN.test(adapterId)) {
    throw new TypeError('invalid harness adapter id: ' + JSON.stringify(adapterId))
  }
  if (!TIMELINE_KIND_PATTERN.test(kind)) {
    throw new TypeError('invalid harness timeline kind: ' + JSON.stringify(kind))
  }
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError('harness timeline version must be a positive safe integer')
  }
  if (typeof renderer !== 'function') throw new TypeError('harness timeline renderer must be a function')
  const key = rendererKey(adapterId, kind, version)
  if (renderers.has(key)) {
    throw new Error('harness timeline renderer already registered for ' + adapterId + '/' + kind + '/' + String(version))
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
