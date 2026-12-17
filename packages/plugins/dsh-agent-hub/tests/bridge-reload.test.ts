/** 桥接测试：插件重载时恢复被包装的 Cordis 服务方法，避免旧实例闭包残留。 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceRegistryLike } from '../src/host/ambient.ts'
import { installRegistryBridge } from '../src/host/registry-bridge.ts'
import { installSessionForkBridge } from '../src/host/session-fork-bridge.ts'
import { installWorkspaceArchiveBridge } from '../src/host/workspace-archive-bridge.ts'

interface CreateOptions {
  readonly sessionId: string
}

interface ResumeOptions {
  readonly resumeSessionId: string
}

interface SessionDataLike {
  readonly header: { readonly id: string }
}

class FakeWorkspaceRegistry implements WorkspaceRegistryLike {
  archivedSessionIds: SessionId[] = []
  calls: string[] = []

  async archiveSession(sessionId: SessionId, options?: { readonly stopActivity?: boolean }): Promise<void> {
    this.calls.push('archive:' + String(sessionId) + ':' + String(options?.stopActivity === true))
  }

  async unarchiveSession(): Promise<void> {}

  list(): readonly [] {
    return []
  }

  async resolveByPath(): Promise<undefined> {
    return undefined
  }

  async create(): Promise<never> {
    throw new Error('unused')
  }
}

class FakeAgentRegistry {
  calls: string[] = []

  async create(options: CreateOptions): Promise<string> {
    this.calls.push('create:' + options.sessionId)
    return options.sessionId
  }

  async resume(options: ResumeOptions): Promise<string> {
    this.calls.push('resume:' + options.resumeSessionId)
    return options.resumeSessionId
  }

  async createFromData(data: SessionDataLike, _options?: unknown): Promise<string> {
    this.calls.push('createFromData:' + data.header.id)
    return data.header.id
  }
}

class FakeSessionController {
  calls: string[] = []

  async fork(request: { readonly sessionId: SessionId }): Promise<{ readonly sessionId: SessionId }> {
    this.calls.push('fork:' + String(request.sessionId))
    return { sessionId: brandString<SessionId>('forked-' + String(request.sessionId)) }
  }
}

function workspaceRegistryOf(ctx: Context): FakeWorkspaceRegistry {
  const value: unknown = ctx.get('workspaceRegistry')
  if (!(value instanceof FakeWorkspaceRegistry)) throw new Error('missing workspaceRegistry service')
  return value
}

function agentRegistryOf(ctx: Context): FakeAgentRegistry {
  const value: unknown = ctx.get('agents')
  if (!(value instanceof FakeAgentRegistry)) throw new Error('missing agents service')
  return value
}

function sessionControllerOf(ctx: Context): FakeSessionController {
  const value: unknown = ctx.get('sessionController')
  if (!(value instanceof FakeSessionController)) throw new Error('missing sessionController service')
  return value
}

describe('agent hub: 插件重载后的方法桥接', () => {
  it('workspace archive bridge removes its wrapper on dispose before the next instance installs', async () => {
    const service = new FakeWorkspaceRegistry()
    const ctx = new Context()
    ctx.provide('workspaceRegistry', service)
    const registry = workspaceRegistryOf(ctx)
    const stale = installWorkspaceArchiveBridge(registry, {
      firstSessionCheckout: () => { throw new Error("domain 'agent_hub' is closed") },
      archiveFirstSession: async () => { throw new Error('stale archive first session') },
    })
    expect(Object.hasOwn(service, 'archiveSession')).toBe(true)
    stale.restore()
    expect(Object.hasOwn(service, 'archiveSession')).toBe(false)

    const firstSessions = new Set<string>()
    const archivedFirst: string[] = []
    const fresh = installWorkspaceArchiveBridge(registry, {
      firstSessionCheckout: sessionId => firstSessions.has(sessionId) ? 'checkout-fresh' : undefined,
      archiveFirstSession: async sessionId => { archivedFirst.push(String(sessionId)) },
    })
    const normal = brandString<SessionId>('session-normal')
    await registry.archiveSession(normal)
    expect(service.calls).toEqual(['archive:' + String(normal) + ':false'])

    const first = brandString<SessionId>('session-first')
    firstSessions.add(String(first))
    await registry.archiveSession(first)
    expect(archivedFirst).toEqual([String(first)])
    expect(service.calls).toHaveLength(1)

    fresh.restore()
    expect(Object.hasOwn(service, 'archiveSession')).toBe(false)
    const after = brandString<SessionId>('session-after')
    await registry.archiveSession(after)
    expect(service.calls).toEqual([
      'archive:' + String(normal) + ':false',
      'archive:' + String(after) + ':false',
    ])
  })

  it('registry bridge restores its three methods and delegates native createFromData cleanly', async () => {
    const service = new FakeAgentRegistry()
    const ctx = new Context()
    ctx.provide('agents', service)
    const registry = agentRegistryOf(ctx)
    const stale = installRegistryBridge(ctx, {
      resume: async () => { throw new Error('stale resume') },
      createFromData: async () => { throw new Error('stale createFromData') },
      isHubSession: () => { throw new Error("domain 'agent_hub' is closed") },
    })
    expect(Object.hasOwn(service, 'create')).toBe(true)
    expect(Object.hasOwn(service, 'resume')).toBe(true)
    expect(Object.hasOwn(service, 'createFromData')).toBe(true)
    stale()
    expect(Object.hasOwn(service, 'create')).toBe(false)
    expect(Object.hasOwn(service, 'resume')).toBe(false)
    expect(Object.hasOwn(service, 'createFromData')).toBe(false)

    const fresh = installRegistryBridge(ctx, {
      resume: async () => { throw new Error('fresh resume') },
      createFromData: async () => { throw new Error('fresh createFromData') },
      isHubSession: sessionId => sessionId.startsWith('hub-'),
    })
    const data: SessionDataLike = { header: { id: 'session-native' } }
    await expect(registry.createFromData(data)).resolves.toBe('session-native')
    await expect(registry.create({ sessionId: 'session-created' })).resolves.toBe('session-created')

    fresh()
    stale()
    expect(Object.hasOwn(service, 'createFromData')).toBe(false)
    await expect(registry.createFromData({ header: { id: 'session-after' } })).resolves.toBe('session-after')
    expect(service.calls).toEqual([
      'createFromData:session-native',
      'create:session-created',
      'createFromData:session-after',
    ])
  })

  it('session fork bridge restores fork and binds through the latest router after a reload', async () => {
    const service = new FakeSessionController()
    const ctx = new Context()
    ctx.provide('sessionController', service)
    const controller = sessionControllerOf(ctx)
    const bindings: string[] = []
    const stale = installSessionForkBridge(ctx, {
      forkHubSession: async () => { throw new Error('stale hub fork') },
      bindForkedSession: async () => { throw new Error("domain 'agent_hub' is closed") },
    })
    expect(Object.hasOwn(service, 'fork')).toBe(true)
    stale()
    expect(Object.hasOwn(service, 'fork')).toBe(false)

    const fresh = installSessionForkBridge(ctx, {
      forkHubSession: async () => { throw new Error('fresh hub fork') },
      bindForkedSession: async (source, child) => { bindings.push(source + '->' + child) },
    })
    const request = { sessionId: brandString<SessionId>('session-native') }
    await expect(controller.fork(request)).resolves.toEqual({
      sessionId: brandString<SessionId>('forked-session-native'),
    })
    expect(bindings).toEqual(['session-native->forked-session-native'])

    fresh()
    stale()
    expect(Object.hasOwn(service, 'fork')).toBe(false)
    await expect(controller.fork({ sessionId: brandString<SessionId>('session-after') })).resolves.toEqual({
      sessionId: brandString<SessionId>('forked-session-after'),
    })
    expect(bindings).toEqual(['session-native->forked-session-native'])
  })
})
