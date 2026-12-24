import { describe, expect, it } from 'vitest'
import type { HarnessAdapter } from '@plusls/dsh-agent-hub'
import { CodexAdapter } from '../src/adapter.ts'
import type { CodexInstance, InstanceOptions } from '../src/instances.ts'
import { installInstances, type InstanceHost } from '../src/registrar.ts'

class TestHost implements InstanceHost {
  readonly adapters = new Map<string, HarnessAdapter>()
  readonly registered: string[] = []
  readonly unregistered: string[] = []
  readonly refreshed: string[] = []
  readonly warnings: string[] = []
  readonly errors: string[] = []
  private updateListener: (() => void | Promise<void>) | undefined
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

  onVolatileUpdate(listener: () => void | Promise<void>): () => void {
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

  async volatileUpdate(): Promise<void> {
    await this.updateListener?.()
  }

  async dispose(): Promise<void> {
    const dispose = this.disposeCallback
    this.disposeCallback = undefined
    if (dispose !== undefined) await dispose()
  }
}

const AMBIENT = {
  now: () => 0,
  cwd: () => '/tmp',
  baseEnv: process.env,
  home: '/home/test',
  newId: () => 'id',
}

function options(overrides: Partial<InstanceOptions> = {}): InstanceOptions {
  return {
    displayName: 'Codex',
    executable: null,
    configDir: null,
    env: {},
    defaultModel: 'gpt-6.2-sol',
    defaultMode: 'default',
    defaultReasoningEfforts: { 'gpt-6.2-sol': 'low' },
    disableNativeSubagents: true,
    ...overrides,
  }
}

function fakeAdapter(instance: CodexInstance, warn: (message: string) => void): CodexAdapter {
  return new CodexAdapter({
    instance,
    warn,
    ambient: AMBIENT,
    discover: async () => ({ executable: '/fake/codex', version: '0.170.0' }),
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

describe('Codex plugin instance registration', () => {
  it('registers no adapter until an instance is configured', async () => {
    const host = new TestHost()
    const source = mutableSource({})
    await installInstances(host, source.read, fakeAdapter, '/home/test')
    expect(host.adapters.size).toBe(0)

    source.set({
      'codex-ds': options({ displayName: 'Codex (DS)' }),
      'codex-main': options(),
    })
    await host.volatileUpdate()
    expect(host.adapters.size).toBe(2)
    expect([...host.adapters.keys()]).toEqual(['codex-ds', 'codex-main'])
    expect(host.adapters.get('codex-ds')?.type).toBe('codex')
    expect((await host.adapters.get('codex-ds')!.describe()).displayName).toBe('Codex (DS)')
    const capabilities = (await host.adapters.get('codex-main')!.describe()).capabilities
    expect(capabilities).toMatchObject({
      steer: true,
      modelSwitch: true,
      modes: true,
      resume: true,
      fork: true,
      revertConversation: true,
      externalTools: true,
      timeline: false,
      commands: false,
      skills: false,
      listSessions: true,
      history: true,
      archive: true,
      describeCatalog: true,
      inputs: ['text', 'image'],
    })

    await host.dispose()
    expect(host.adapters.size).toBe(0)
    expect(host.unregistered).toEqual(['codex-ds', 'codex-main'])
    await host.volatileUpdate()
    expect(host.adapters.size).toBe(0)
  })

  it('updates an existing instance in place, refreshes status, and re-registers on metadata changes', async () => {
    const host = new TestHost()
    const source = mutableSource({ 'codex-main': options() })
    await installInstances(host, source.read, fakeAdapter, '/home/test')
    const first = host.adapters.get('codex-main')!
    expect(await first.status()).toMatchObject({
      available: true,
      warnings: ['会话 fork 与对话回退目前为实验性能力，语义尚未最终确定，后续可能调整。'],
      info: [
        { label: '可执行文件', value: '/fake/codex', description: null },
        { label: '版本', value: '0.170.0', description: null },
        { label: '配置目录', value: 'Codex 默认', description: null },
        { label: '默认模型', value: 'gpt-6.2-sol', description: null },
        { label: '默认权限模式', value: 'default', description: null },
      ],
    })

    source.set({ 'codex-main': options({ defaultMode: 'plan', defaultModel: 'gpt-6.2-luna' }) })
    await host.volatileUpdate()
    expect(host.refreshed).toEqual(['codex-main'])
    expect(host.adapters.get('codex-main')).toBe(first)
    expect(host.unregistered).toEqual([])
    const status = await first.status()
    expect(status.info).toContainEqual({
      label: '默认模型',
      value: 'gpt-6.2-luna',
      description: null,
    })
    expect(status.info).toContainEqual({ label: '默认权限模式', value: 'plan', description: null })

    source.set({
      'codex-main': options({
        defaultMode: 'plan',
        defaultModel: 'gpt-6.2-luna',
        configDir: '/tmp/codex-ds',
      }),
    })
    await host.volatileUpdate()
    expect(host.refreshed).toEqual(['codex-main', 'codex-main'])
    expect(host.adapters.get('codex-main')).toBe(first)
    expect(host.unregistered).toEqual([])
    expect((await first.status()).info).toContainEqual({
      label: '配置目录',
      value: '/tmp/codex-ds',
      description: null,
    })

    source.set({ 'codex-main': options({ displayName: 'Renamed' }) })
    await host.volatileUpdate()
    expect((await host.adapters.get('codex-main')!.describe()).displayName).toBe('Renamed')
    expect(host.unregistered).toEqual(['codex-main'])
    expect(host.registered).toEqual(['codex-main', 'codex-main'])

    source.set({})
    await host.volatileUpdate()
    expect(host.adapters.size).toBe(0)
    expect(host.unregistered).toEqual(['codex-main', 'codex-main'])
    await host.dispose()
  })
})
