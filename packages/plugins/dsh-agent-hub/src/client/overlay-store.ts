/** 单实例弹窗的订阅存储：避免每个 overlay 重复维护 pending、监听器集合与快照。 */

import { useSyncExternalStore } from 'react'

export interface OverlayStore<T> {
  readonly request: (value: T) => void
  readonly close: () => void
  readonly subscribe: (listener: () => void) => () => void
  readonly getSnapshot: () => T | undefined
}

export function createOverlayStore<T>(): OverlayStore<T> {
  let pending: T | undefined
  const listeners = new Set<() => void>()
  const emit = (): void => {
    for (const listener of listeners) listener()
  }
  return {
    request: (value: T): void => {
      pending = value
      emit()
    },
    close: (): void => {
      pending = undefined
      emit()
    },
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot: () => pending,
  }
}

export function useOverlayRequest<T>(store: OverlayStore<T>): T | undefined {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}
