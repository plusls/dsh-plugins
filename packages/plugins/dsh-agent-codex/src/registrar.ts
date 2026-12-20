/** Codex 实例与 Hub 注册的同步层；与 Cordis 上下文解耦以便测试。 */

import type { HarnessAdapter } from '@plusls/dsh-agent-hub'
import { CodexAdapter } from './adapter.ts'
import { resolveInstances, type CodexInstance, type InstanceConfig } from './instances.ts'
import { supportsNativeSessionDiscovery } from './instance-id.ts'
import { messageOfError } from './translate.ts'

export interface InstanceHost {
  registerAdapter: (adapter: HarnessAdapter) => Promise<() => Promise<void>>
  refreshAdapterStatus: (id: string) => Promise<void>
  onVolatileUpdate: (listener: () => void) => () => void
  onDispose: (dispose: () => Promise<void>, label: string) => void
  warn: (message: string) => void
  error: (message: string) => void
}

interface RegisteredInstance {
  readonly adapter: CodexAdapter
  instance: CodexInstance
  readonly nativeSessionDiscovery: boolean
  readonly unregister: () => Promise<void>
}

export type CodexAdapterFactory = (instance: CodexInstance, warn: (message: string) => void) => CodexAdapter

function sameEnv(left: Readonly<Record<string, string>>, right: Readonly<Record<string, string>>): boolean {
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length
    && keys.every(key => Object.hasOwn(right, key) && left[key] === right[key])
}

function sameInstance(left: CodexInstance, right: CodexInstance): boolean {
  return left.displayName === right.displayName
    && left.executable === right.executable
    && left.configDir === right.configDir
    && left.defaultModel === right.defaultModel
    && left.defaultMode === right.defaultMode
    && sameEnv(left.defaultReasoningEfforts, right.defaultReasoningEfforts)
    && sameEnv(left.env, right.env)
}

/** 按实例表注册 adapter，并在 volatile 配置变化时按实例 id 增量协调。 */
export async function installInstances(
  host: InstanceHost,
  readInstances: () => Readonly<Record<string, InstanceConfig>>,
  createAdapter: CodexAdapterFactory = (instance, warn) => new CodexAdapter({ instance, warn }),
): Promise<void> {
  const registered = new Map<string, RegisteredInstance>()
  let disposed = false
  let tail: Promise<void> = Promise.resolve()
  let off: (() => void) | undefined

  const register = async (instance: CodexInstance): Promise<void> => {
    const adapter = createAdapter(instance, message => { host.warn(message) })
    const unregister = await host.registerAdapter(adapter)
    if (disposed) {
      await unregister()
      return
    }
    registered.set(instance.id, {
      adapter,
      instance,
      nativeSessionDiscovery: supportsNativeSessionDiscovery(instance),
      unregister,
    })
  }

  const reconcile = async (): Promise<void> => {
    if (disposed) return
    const desired = resolveInstances(readInstances())
    const desiredIds = new Set(desired.map(instance => instance.id))
    for (const [id, current] of registered) {
      if (desiredIds.has(id)) continue
      registered.delete(id)
      await current.unregister()
    }
    for (const instance of desired) {
      if (disposed) return
      const current = registered.get(instance.id)
      if (current === undefined) {
        await register(instance)
        continue
      }
      if (current.instance.displayName !== instance.displayName
        || current.nativeSessionDiscovery !== supportsNativeSessionDiscovery(instance)) {
        // Hub 在注册时缓存 adapter 描述；改名或能力变化需要重新注册该实例。
        registered.delete(instance.id)
        await current.unregister()
        if (disposed) return
        await register(instance)
        continue
      }
      if (sameInstance(current.instance, instance)) continue
      current.adapter.updateInstance(instance)
      current.instance = instance
      try {
        await host.refreshAdapterStatus(instance.id)
      } catch (error: unknown) {
        host.warn('codex: adapter status refresh failed: ' + messageOfError(error))
      }
    }
  }

  const schedule = (): Promise<void> => {
    const run = tail.then(reconcile, reconcile)
    tail = run.then(() => undefined, () => undefined)
    return run
  }

  const unregisterAll = async (): Promise<void> => {
    const entries = [...registered.values()]
    registered.clear()
    await Promise.all(entries.map(async entry => {
      try {
        await entry.unregister()
      } catch (error: unknown) {
        host.warn('codex: adapter unregister failed: ' + messageOfError(error))
      }
    }))
  }

  host.onDispose(async () => {
    disposed = true
    off?.()
    await tail
    await unregisterAll()
  }, 'agentCodex.adapters')

  off = host.onVolatileUpdate(() => {
    void schedule().catch((error: unknown) => {
      host.error('codex: configuration reconcile failed: ' + messageOfError(error))
    })
  })

  try {
    await schedule()
  } catch (error: unknown) {
    await unregisterAll()
    throw error
  }
}
