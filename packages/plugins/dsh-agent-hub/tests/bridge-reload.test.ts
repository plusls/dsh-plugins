/** 桥接测试：插件重载时恢复被包装的 Cordis 服务方法，避免旧实例闭包残留。 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceRegistryLike } from '../src/host/ambient.ts'
import {
  installRegistryBridge,
  installSessionForkBridge,
  installSessionPromptBridge,
  installWorkspaceArchiveBridge,
} from '../src/host/dsh-compat/index.ts'

interface CreateOptions {
  readonly sessionId: string
}

interface ResumeOptions {
  readonly resumeSessionId: string
}

interface SessionDataLike {
  readonly header: {
    readonly id: string
    readonly origin?: string
    readonly parentSession?: string
  }
}

class FakeWorkspaceRegistry implements WorkspaceRegistryLike {
  archivedSessionIds: SessionId[] = []
  calls: string[] = []
  unarchiveCalls: string[] = []
  readonly environments = {
    mainDirectory: (): string => {
      throw new Error('unused')
    },
  }

  async archiveSession(
    sessionId: SessionId,
    options?: { readonly stopActivity?: boolean },
  ): Promise<void> {
    this.calls.push('archive:' + String(sessionId) + ':' + String(options?.stopActivity === true))
  }

  async unarchiveSession(sessionId: SessionId): Promise<void> {
    this.unarchiveCalls.push(String(sessionId))
  }

  list(): readonly [] {
    return []
  }

  async resolveByPath(): Promise<undefined> {
    return undefined
  }

  resolveBySession(): undefined {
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

  async fork(request: {
    readonly sessionId: SessionId
  }): Promise<{ readonly sessionId: SessionId }> {
    this.calls.push('fork:' + String(request.sessionId))
    return { sessionId: brandString<SessionId>('forked-' + String(request.sessionId)) }
  }

  async forkSession(
    sessionId: SessionId,
    _plan: unknown,
  ): Promise<{ readonly sessionId: SessionId }> {
    this.calls.push('forkSession:' + String(sessionId))
    return { sessionId: brandString<SessionId>('forked-' + String(sessionId)) }
  }
}

class FakePromptSessionController {
  ctx: unknown
  marker: unknown

  constructor(
    readonly calls: { readonly marker: unknown; readonly request: unknown }[] = [],
    ctx?: unknown,
    marker?: unknown,
  ) {
    this.ctx = ctx
    this.marker = marker
  }

  async prompt(
    request: { readonly requestId: string },
    _signal: AbortSignal,
  ): Promise<{ readonly accepted: true }> {
    this.calls.push({ marker: Reflect.get(this, 'marker'), request })
    return { accepted: true as const }
  }
}

function workspaceRegistryOf(ctx: Context): FakeWorkspaceRegistry {
  const value: unknown = ctx.get('workspaceRegistry')
  if (!(value instanceof FakeWorkspaceRegistry))
    throw new Error('missing workspaceRegistry service')
  return value
}

function agentRegistryOf(ctx: Context): FakeAgentRegistry {
  const value: unknown = ctx.get('agents')
  if (!(value instanceof FakeAgentRegistry)) throw new Error('missing agents service')
  return value
}

function sessionControllerOf(ctx: Context): FakeSessionController {
  const value: unknown = ctx.get('sessionController')
  if (!(value instanceof FakeSessionController))
    throw new Error('missing sessionController service')
  return value
}

describe('agent hub: 插件重载后的方法桥接', () => {
  it('workspace archive bridge removes its wrapper on dispose before the next instance installs', async () => {
    const service = new FakeWorkspaceRegistry()
    const ctx = new Context()
    ctx.provide('workspaceRegistry', service)
    const registry = workspaceRegistryOf(ctx)
    const stale = installWorkspaceArchiveBridge(registry, {
      archive: async () => {
        throw new Error("domain 'agent_hub' is closed")
      },
      unarchive: async () => {
        throw new Error("domain 'agent_hub' is closed")
      },
    })
    expect(Object.hasOwn(service, 'archiveSession')).toBe(true)
    expect(Object.hasOwn(service, 'unarchiveSession')).toBe(true)
    stale.restore()
    expect(Object.hasOwn(service, 'archiveSession')).toBe(false)
    expect(Object.hasOwn(service, 'unarchiveSession')).toBe(false)

    const redirected = new Set<string>()
    const archivedFirst: string[] = []
    const unarchived: string[] = []
    const fresh = installWorkspaceArchiveBridge(registry, {
      archive: async (sessionId, _options, direct) => {
        if (redirected.has(String(sessionId))) {
          archivedFirst.push(String(sessionId))
          return
        }
        await direct()
      },
      unarchive: async (sessionId, direct) => {
        unarchived.push(String(sessionId))
        await direct()
      },
    })
    const normal = brandString<SessionId>('session-normal')
    await registry.archiveSession(normal)
    expect(service.calls).toEqual(['archive:' + String(normal) + ':false'])
    expect(archivedFirst).toEqual([])

    const first = brandString<SessionId>('session-first')
    redirected.add(String(first))
    await registry.archiveSession(first)
    expect(archivedFirst).toEqual([String(first)])
    expect(service.calls).toHaveLength(1)
    await registry.unarchiveSession(normal)
    expect(unarchived).toEqual([String(normal)])
    expect(service.unarchiveCalls).toEqual([String(normal)])

    fresh.restore()
    expect(Object.hasOwn(service, 'archiveSession')).toBe(false)
    expect(Object.hasOwn(service, 'unarchiveSession')).toBe(false)
    const after = brandString<SessionId>('session-after')
    await registry.archiveSession(after)
    await registry.unarchiveSession(after)
    expect(service.calls).toEqual([
      'archive:' + String(normal) + ':false',
      'archive:' + String(after) + ':false',
    ])
    expect(service.unarchiveCalls).toEqual([String(normal), String(after)])
  })

  it('direct archive helpers bypass hooks and forward options to native methods', async () => {
    const service = new FakeWorkspaceRegistry()
    const ctx = new Context()
    ctx.provide('workspaceRegistry', service)
    const registry = workspaceRegistryOf(ctx)
    const hookCalls: string[] = []
    const bridge = installWorkspaceArchiveBridge(registry, {
      archive: async (sessionId, options) => {
        hookCalls.push('archive:' + String(sessionId) + ':' + String(options.stopActivity === true))
      },
      unarchive: async (sessionId) => {
        hookCalls.push('unarchive:' + String(sessionId))
      },
    })
    try {
      const direct = brandString<SessionId>('session-direct')
      await bridge.archiveSessionDirect(direct, { stopActivity: true })
      expect(service.calls).toEqual(['archive:session-direct:true'])
      expect(hookCalls).toEqual([])

      const wrapped = brandString<SessionId>('session-wrapped')
      await registry.archiveSession(wrapped)
      expect(service.calls).toEqual(['archive:session-direct:true'])
      expect(hookCalls).toEqual(['archive:session-wrapped:false'])

      await bridge.archiveSessionDirect(wrapped)
      expect(service.calls).toEqual([
        'archive:session-direct:true',
        'archive:session-wrapped:false',
      ])
      expect(hookCalls).toEqual(['archive:session-wrapped:false'])

      await bridge.unarchiveSessionDirect(direct)
      expect(service.unarchiveCalls).toEqual(['session-direct'])
      expect(hookCalls).toEqual(['archive:session-wrapped:false'])

      await registry.unarchiveSession(wrapped)
      expect(service.unarchiveCalls).toEqual(['session-direct'])
      expect(hookCalls).toEqual(['archive:session-wrapped:false', 'unarchive:session-wrapped'])
    } finally {
      bridge.restore()
    }
    expect(Object.hasOwn(service, 'archiveSession')).toBe(false)
    expect(Object.hasOwn(service, 'unarchiveSession')).toBe(false)
  })

  it('registry bridge restores its three methods and delegates native createFromData cleanly', async () => {
    const service = new FakeAgentRegistry()
    const ctx = new Context()
    ctx.provide('agents', service)
    const registry = agentRegistryOf(ctx)
    const stale = installRegistryBridge(ctx, {
      resume: async () => {
        throw new Error('stale resume')
      },
      createFromData: async () => {
        throw new Error('stale createFromData')
      },
      isAdapterSession: () => {
        throw new Error("domain 'agent_hub' is closed")
      },
    })
    expect(Object.hasOwn(service, 'create')).toBe(true)
    expect(Object.hasOwn(service, 'resume')).toBe(true)
    expect(Object.hasOwn(service, 'createFromData')).toBe(true)
    stale()
    expect(Object.hasOwn(service, 'create')).toBe(false)
    expect(Object.hasOwn(service, 'resume')).toBe(false)
    expect(Object.hasOwn(service, 'createFromData')).toBe(false)

    const fresh = installRegistryBridge(ctx, {
      resume: async () => {
        throw new Error('fresh resume')
      },
      createFromData: async () => {
        throw new Error('fresh createFromData')
      },
      isAdapterSession: (sessionId) => sessionId.startsWith('hub-'),
    })
    const data: SessionDataLike = { header: { id: 'session-native' } }
    await expect(registry.createFromData(data)).resolves.toBe('session-native')
    await expect(
      registry.createFromData({
        header: { id: 'session-side', origin: 'side', parentSession: 'hub-source' },
      }),
    ).rejects.toThrow(/fresh createFromData/)
    await expect(
      registry.createFromData({
        header: { id: 'session-rewind', origin: 'rewind', parentSession: 'hub-source' },
      }),
    ).resolves.toBe('session-rewind')
    await expect(registry.create({ sessionId: 'session-created' })).resolves.toBe('session-created')

    fresh()
    stale()
    expect(Object.hasOwn(service, 'createFromData')).toBe(false)
    await expect(registry.createFromData({ header: { id: 'session-after' } })).resolves.toBe(
      'session-after',
    )
    expect(service.calls).toEqual([
      'createFromData:session-native',
      'createFromData:session-rewind',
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
      forkHubSession: async () => {
        throw new Error('stale hub fork')
      },
      bindForkedSession: async () => {
        throw new Error("domain 'agent_hub' is closed")
      },
      isAdapterSession: () => false,
    })
    expect(Object.hasOwn(service, 'fork')).toBe(true)
    stale()
    expect(Object.hasOwn(service, 'fork')).toBe(false)

    const fresh = installSessionForkBridge(ctx, {
      forkHubSession: async () => {
        throw new Error('fresh hub fork')
      },
      bindForkedSession: async (source, child) => {
        bindings.push(source + '->' + child)
      },
      isAdapterSession: () => false,
    })
    const request = { sessionId: brandString<SessionId>('session-native') }
    await expect(controller.fork(request)).resolves.toEqual({
      sessionId: brandString<SessionId>('forked-session-native'),
    })
    expect(bindings).toEqual(['session-native->forked-session-native'])

    fresh()
    stale()
    expect(Object.hasOwn(service, 'fork')).toBe(false)
    expect(Object.hasOwn(service, 'forkSession')).toBe(false)
    await expect(
      controller.fork({ sessionId: brandString<SessionId>('session-after') }),
    ).resolves.toEqual({
      sessionId: brandString<SessionId>('forked-session-after'),
    })
    expect(bindings).toEqual(['session-native->forked-session-native'])
  })

  it('session fork bridge temporarily bans host forkSession for adapter sessions and restores the method', async () => {
    const service = new FakeSessionController()
    const ctx = new Context()
    ctx.provide('sessionController', service)
    const restore = installSessionForkBridge(ctx, {
      forkHubSession: async () => {
        throw new Error('unexpected hub fork')
      },
      bindForkedSession: async () => {},
      isAdapterSession: (sessionId) => sessionId.startsWith('hub-'),
    })
    const controller = sessionControllerOf(ctx)
    try {
      await expect(
        controller.forkSession(brandString<SessionId>('hub-adapter'), () => undefined),
      ).rejects.toThrow(/do not support host side conversations yet/)
      await expect(
        controller.forkSession(brandString<SessionId>('session-native'), () => undefined),
      ).resolves.toEqual({ sessionId: brandString<SessionId>('forked-session-native') })
      expect(service.calls).toEqual(['forkSession:session-native'])
    } finally {
      restore()
    }
    expect(Object.hasOwn(service, 'forkSession')).toBe(false)
  })

  it('prompt bridge forwards the caller invocation this and principal for native prompts', async () => {
    const service = new FakePromptSessionController()
    const ctx = new Context()
    ctx.provide('sessionController', service)
    const seenPrincipals: unknown[] = []
    const restore = installSessionPromptBridge(ctx, {
      intercept: async (_request, _signal, principal) => {
        seenPrincipals.push(principal)
        return undefined
      },
    })
    try {
      const controller: unknown = ctx.get('sessionController')
      if (!(controller instanceof FakePromptSessionController))
        throw new Error('missing sessionController')
      const request = {
        requestId: 'bridge-request',
        sessionId: brandString<SessionId>('session-native'),
        mode: 'queue' as const,
        content: [],
      }
      const ownerInvocation = { peer: { principal: { kind: 'owner' } } }
      const remoteInvocation = { peer: { principal: { kind: 'user', id: 'remote-a' } } }
      const bound = new FakePromptSessionController(
        service.calls,
        { invocation: remoteInvocation },
        'invocation-this',
      )
      await controller.prompt.call(bound, request, new AbortController().signal)
      expect(service.calls).toEqual([{ marker: 'invocation-this', request }])
      expect(seenPrincipals).toEqual([{ kind: 'user', id: 'remote-a' }])

      const ownerBound = new FakePromptSessionController(
        service.calls,
        { invocation: ownerInvocation },
        'owner-this',
      )
      await controller.prompt.call(ownerBound, request, new AbortController().signal)
      expect(service.calls[1]?.marker).toBe('owner-this')
      expect(seenPrincipals[1]).toBeUndefined()
    } finally {
      restore()
    }
    expect(Object.hasOwn(service, 'prompt')).toBe(false)
  })
})
