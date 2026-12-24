/** Hub 子 Agent 状态视图：下级运行中时，沿 Hub 归属链把上级视为运行中。 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  SessionStatus,
  SessionStatusSnapshot,
} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { buildOwnershipProjection } from '../ownership.ts'
import { methodOf, replaceInstanceMethod } from '../../shared/prototype-method.ts'
import { defaultHubStateSource, type HubViewStateSource } from './hub-view-bridge.ts'

export interface SessionStatusSource {
  readonly getSnapshot: () => SessionStatusSnapshot
  readonly subscribe: (listener: () => void) => () => void
}

const STATUS_LISTENERS_KEY = Symbol.for('plusls.dsh-agent-hub.statusListeners')

function isListenerSet(value: unknown): value is Set<() => void> {
  return value instanceof Set
}

function statusListenersOf(status: SessionStatusSource): Set<() => void> {
  const existing: unknown = Reflect.get(status, STATUS_LISTENERS_KEY)
  if (isListenerSet(existing)) return existing
  const listeners = new Set<() => void>()
  Reflect.set(status, STATUS_LISTENERS_KEY, listeners)
  return listeners
}

/** 把运行中会话的祖先会话状态标为运行中；其他字段保持原值。 */
export function deriveDescendantRunning(
  base: SessionStatusSnapshot,
  parentBySession: ReadonlyMap<string, string>,
): SessionStatusSnapshot {
  const inherited = new Set<string>()
  for (const [id, status] of base) {
    if (status.running !== true) continue
    const seen = new Set<string>([String(id)])
    let cursor = parentBySession.get(String(id))
    while (cursor !== undefined && !seen.has(cursor)) {
      seen.add(cursor)
      inherited.add(cursor)
      cursor = parentBySession.get(cursor)
    }
  }
  let changed = false
  for (const id of inherited) {
    if (base.get(brandString<SessionId>(id))?.running !== true) {
      changed = true
      break
    }
  }
  if (!changed) return base
  const next = new Map(base)
  for (const id of inherited) {
    const sessionId = brandString<SessionId>(id)
    const existing = next.get(sessionId)
    if (existing?.running === true) continue
    const status: SessionStatus =
      existing === undefined
        ? {
            running: true,
            pendingInteraction: undefined,
            completionUnread: false,
            completionFailed: false,
          }
        : { ...existing, running: true }
    next.set(sessionId, status)
  }
  return next
}

function isStatusGetter(value: unknown): value is () => SessionStatusSnapshot {
  return typeof value === 'function'
}

function isSubscribeMethod(value: unknown): value is (listener: () => void) => () => void {
  return typeof value === 'function'
}

export function installHubStatusBridge(
  status: SessionStatusSource,
  hubState: HubViewStateSource = defaultHubStateSource,
): () => void {
  let hub = hubState.current()
  let projection = buildOwnershipProjection(hub)
  const syncHub = (): void => {
    const next = hubState.current()
    if (next === hub) return
    hub = next
    projection = buildOwnershipProjection(next)
  }
  const originalGet = methodOf(status, 'getSnapshot')
  const originalSub = methodOf(status, 'subscribe')
  if (!isStatusGetter(originalGet)) {
    throw new TypeError('Agent Hub requires sessionStatus.getSnapshot()')
  }
  if (!isSubscribeMethod(originalSub)) {
    throw new TypeError('Agent Hub requires sessionStatus.subscribe()')
  }
  let cache:
    | { base: SessionStatusSnapshot; projection: typeof projection; view: SessionStatusSnapshot }
    | undefined
  const getSnapshot = (): SessionStatusSnapshot => {
    syncHub()
    const base = originalGet.call(status)
    if (cache?.base === base && cache.projection === projection) return cache.view
    const view = deriveDescendantRunning(base, projection.hubParentBySession)
    cache = { base, projection, view }
    return view
  }
  const listeners = statusListenersOf(status)
  const offHub = hubState.subscribe(() => {
    syncHub()
    for (const listener of Array.from(listeners)) listener()
  })
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener)
    const offBase = originalSub.call(status, listener)
    return () => {
      listeners.delete(listener)
      offBase()
    }
  }
  const restoreGet = replaceInstanceMethod(status, 'getSnapshot', getSnapshot)
  const restoreSub = replaceInstanceMethod(status, 'subscribe', subscribe)
  return () => {
    offHub()
    restoreGet()
    restoreSub()
    for (const listener of Array.from(listeners)) listener()
  }
}
