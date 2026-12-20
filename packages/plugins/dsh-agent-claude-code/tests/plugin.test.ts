import { describe, expect, it } from 'vitest'
import type { HarnessAdapter } from '@plusls/dsh-agent-hub'
import { ClaudeCodeAdapter } from '../src/adapter.ts'
import type { ClaudeInstance, InstanceOptions } from '../src/instances.ts'
import { installInstances, type InstanceHost } from '../src/registrar.ts'

class TestHost implements InstanceHost {
  readonly adapters = new Map<string, HarnessAdapter>()
  readonly registered: string[] = []
  readonly unregistered: string[] = []
  readonly refreshed: string[] = []
  readonly warnings: string[] = []
  readonly errors: string[] = []
  private updateListener: (() => void) | undefined
  private disposeCallback: (() => Promise<void>) | undefined

  async registerAdapter(adapter: HarnessAdapter): Promise<() => Promise<void>> {
    if (this.adapters.has(adapter.id)) throw new Error('adapter already registered: ' + adapter.id)
    this.adapters.set(adapter.id, adapter)
    this.registered.push(adapter.id)
    let released = false
    return async () => {
      if (released) return
      released = true
      this.unregistered.push(adapter.id)
      if (this.adapters.get(adapter.id) === adapter) this.adapters.delete(adapter.id)
    }
  }

  async refreshAdapterStatus(id: string): Promise<void> {
    this.refreshed.push(id)
  }

  onVolatileUpdate(listener: () => void): () => void {
    this.updateListener = listener
    return () => {
      if (this.updateListener === listener) this.updateListener = undefined
    }
  }

  onDispose(dispose: () => Promise<void>, _label: string): void {
    this.disposeCallback = dispose
  }

  warn(message: string): void {
    this.warnings.push(message)
  }
  error(message: string): void {
    this.errors.push(message)
  }

  volatileUpdate(): void {
    this.updateListener?.()
  }

  async dispose(): Promise<void> {
    const dispose = this.disposeCallback
    this.disposeCallback = undefined
    if (dispose !== undefined) await dispose()
  }
}

function options(overrides: Partial<InstanceOptions> = {}): InstanceOptions {
  return {
    displayName: 'Claude Code',
    executable: null,
    configDir: null,
    env: {},
    defaultModel: 'opus',
    defaultMode: 'default',
    defaultReasoningEfforts: {},
    ...overrides,
  }
}

function fakeAdapter(instance: ClaudeInstance, warn: (message: string) => void): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter({
    instance,
    warn,
    discover: async () => ({ executable: '/fake/claude', version: '2.1.336' }),
  })
}

function mutableSource(initial: Record<string, InstanceOptions>): {
  readonly read: () => Readonly<Record<string, InstanceOptions>>
  set: (next: Record<string, InstanceOptions>) => void
} {
  let current = initial
  return {
    read: () => current,
    set: (next) => {
      current = next
    },
  }
}

async function waitFor(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let index = 0; index < 200; index++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  throw new Error('timed out waiting for ' + label)
}

describe('Claude Code plugin instance registration', () => {
  it('registers no adapter until an instance is configured', async () => {
    const host = new TestHost()
    const source = mutableSource({})
    await installInstances(host, source.read, fakeAdapter)
    expect(host.adapters.size).toBe(0)

    source.set({
      'claude-ds': options({ displayName: 'Claude (DS)' }),
      'claude-code': options(),
    })
    host.volatileUpdate()
    await waitFor(() => host.adapters.size === 2, 'two registered adapters')
    expect([...host.adapters.keys()]).toEqual(['claude-ds', 'claude-code'])
    expect(host.adapters.get('claude-ds')?.type).toBe('claude-code')
    expect((await host.adapters.get('claude-ds')!.describe()).displayName).toBe('Claude (DS)')

    await host.dispose()
    expect(host.adapters.size).toBe(0)
    expect(host.unregistered).toEqual(['claude-ds', 'claude-code'])
    host.volatileUpdate()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(host.adapters.size).toBe(0)
  })

  it('updates an existing instance in place, refreshes status, and re-registers on metadata changes', async () => {
    const host = new TestHost()
    const source = mutableSource({ 'claude-code': options() })
    await installInstances(host, source.read, fakeAdapter)
    const first = host.adapters.get('claude-code')!

    source.set({ 'claude-code': options({ defaultMode: 'auto', defaultModel: 'sonnet' }) })
    host.volatileUpdate()
    await waitFor(() => host.refreshed.includes('claude-code'), 'adapter status refresh')
    expect(host.adapters.get('claude-code')).toBe(first)
    expect(host.unregistered).toEqual([])
    const status = await first.status()
    expect(status.available).toBe(true)
    expect(status.info).toContainEqual({ label: '默认模型', value: 'sonnet', description: null })
    expect(status.info).toContainEqual({ label: '默认权限模式', value: 'auto', description: null })

    source.set({ 'claude-code': options({ displayName: 'Renamed' }) })
    host.volatileUpdate()
    await waitFor(
      async () => (await host.adapters.get('claude-code')!.describe()).displayName === 'Renamed',
      'display name change',
    )
    expect(host.unregistered).toEqual(['claude-code'])
    expect(host.registered).toEqual(['claude-code', 'claude-code'])

    source.set({ 'claude-code': options({ displayName: 'Renamed', configDir: '/tmp/claude-ds' }) })
    host.volatileUpdate()
    await waitFor(
      async () =>
        (await host.adapters.get('claude-code')!.describe()).capabilities.listSessions === false,
      'capability re-registration',
    )
    expect(host.unregistered).toEqual(['claude-code', 'claude-code'])
    expect(host.registered).toEqual(['claude-code', 'claude-code', 'claude-code'])

    source.set({})
    host.volatileUpdate()
    await waitFor(() => host.adapters.size === 0, 'instance removal')
    expect(host.unregistered).toEqual(['claude-code', 'claude-code', 'claude-code'])
    await host.dispose()
  })
})
