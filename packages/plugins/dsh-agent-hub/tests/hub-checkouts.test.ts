/** Hub 测试：agent hub Checkout 与工作区。 */

import { afterEach, describe, expect, it } from 'vitest'
import { withCtx, DatabaseSync, FakeAdapter, FakeConnection, HUB_ACTION_PATH, HUB_EVENTS_PATH, HUB_STATE_PATH, access, allowedNext, brandString, checkoutRecordSchema, cleanupRoots, completeTurn, createStoredSession, createUserMessage, hubCheckoutSessionCreatedSchema, hubStateSchema, hubTableRecords, join, liveAgent, mkdir, mount, nextTick, pluginRecords, rm, storedEvents, userMessage, waitFor, workspaceDir, type SessionId, type WorkspaceRegistryLike } from './support/hub-harness.ts'

afterEach(cleanupRoots)

describe('agent hub: agent hub Checkout 与工作区', () => {
  it('keeps Session checkout ownership in Hub SQLite across restarts', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const first = await mount(root, adapter)
    let sessionId = ''
    let checkoutId = ''
    try {
      const summary = await first.ctx.agentHub.startAgent({ message: 'start', adapterId: 'fake', cwd })
      sessionId = summary.sessionId
      checkoutId = summary.checkoutId
      await liveAgent(first.ctx, sessionId).whenIdle()
      expect(hubTableRecords(root, 'sessions').get(sessionId)).toMatchObject({
        adapter_type: 'fake',
        adapter_id: 'fake',
        origin: { kind: 'new' },
        checkout_id: checkoutId,
      })
      const state = await first.ctx.agentHub.describe()
      const view = state.checkouts.find(checkout => checkout.id === checkoutId)
      expect(view).toMatchObject({ id: checkoutId, path: cwd, sessionIds: [sessionId] })
    } finally {
      await first.ctx.fiber.dispose()
    }
    const secondAdapter = new FakeAdapter()
    secondAdapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const second = await mount(root, secondAdapter)
    try {
      expect(second.ctx.agentHub.listCheckouts()).toHaveLength(1)
      const cold = await second.ctx.agentHub.getSessionState(sessionId)
      expect(cold.status).toBe('cold')
      expect(cold.checkoutId).toBe(checkoutId)
      const restarted = await second.ctx.agentHub.describe()
      expect(restarted.checkouts).toHaveLength(1)
      expect(restarted.checkouts[0]).toMatchObject({ id: checkoutId, sessionIds: [sessionId] })
      await second.ctx.agents.resume({ resumeSessionId: brandString<SessionId>(sessionId) })
      expect(second.ctx.agentHub.listAgents()).toEqual([
        expect.objectContaining({ sessionId, checkoutId }),
      ])
      expect(second.ctx.agentHub.listCheckouts()).toHaveLength(1)
      expect((await second.ctx.agentHub.getSessionState(sessionId)).checkoutId).toBe(checkoutId)
      expect(hubTableRecords(root, 'sessions').get(sessionId)).toMatchObject({
        adapter_type: 'fake',
        adapter_id: 'fake',
        origin: { kind: 'new' },
        checkout_id: checkoutId,
      })
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('bootstraps stored session state only when the plugin loads', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const moved = await workspaceDir()
    const sessionId = brandString<SessionId>('native-moving-main')
    const second = await mount(root, undefined, {
      prepare: async (prepareCtx) => {
        const handle = await prepareCtx.agents.create({ sessionId, meta: { cwd } })
        handle.agent.session.append('workspace-root/change', { cwd: moved })
        handle.agent.session.append('turn/start', { turn: 1 })
        handle.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        await handle.dispose()
      },
    })
    try {
      const state = await second.ctx.agentHub.describe()
      expect(state.checkouts).toHaveLength(1)
      expect(state.checkouts[0]).toMatchObject({ path: moved, sessionIds: [String(sessionId)] })
      expect(hubTableRecords(root, 'sessions').get(String(sessionId))).toMatchObject({
        checkout_id: state.checkouts[0]?.id,
        adapter_type: null,
        adapter_id: null,
        origin: null,
        created_at: expect.any(Number),
      })
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('requires workspace ownership and does not create missing cwd directories', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const outside = await workspaceDir()
    const nested = join(project, 'nested')
    await mkdir(nested)
    const workspaces: {
      id: string
      path: string
      title: string
      sessionIds: SessionId[]
      attachSession: (sessionId: SessionId) => Promise<void>
    }[] = [{
      id: 'workspace-project',
      path: project,
      title: 'Project',
      sessionIds: [],
      attachSession: async () => {},
    }]
    const createdWorkspaces: string[] = []
    const workspaceRegistry: WorkspaceRegistryLike = {
      archivedSessionIds: [],
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      list: () => workspaces,
      resolveByPath: async path => workspaces.find(workspace => workspace.path === path),
      create: async path => {
        createdWorkspaces.push(path)
        const workspace = {
          id: 'workspace-created-' + String(createdWorkspaces.length),
          path,
          title: path,
          sessionIds: [],
          attachSession: async () => {},
        }
        workspaces.push(workspace)
        return workspace
      },
    }
    const adapter = new FakeAdapter()
    await withCtx(await mount(root, adapter, { workspaceRegistry }), async (ctx) => {
      const ancestor = await ctx.agentHub.registerCheckout({ path: nested })
      expect(ancestor.workspaceId).toBe('workspace-project')
      expect(createdWorkspaces).toEqual([])
      await expect(ctx.agentHub.registerCheckout({ path: nested, workspaceId: 'missing' }))
        .rejects.toThrow(/unknown workspace/)
      await expect(ctx.agentHub.registerCheckout({ path: outside, workspaceId: 'workspace-project' }))
        .rejects.toThrow(/outside workspace/)
      const auto = await ctx.agentHub.registerCheckout({ path: outside })
      expect(auto.workspaceId).toBe('workspace-created-1')
      expect(createdWorkspaces).toEqual([outside])
      const missing = join(outside, 'missing')
      await expect(ctx.agentHub.startAgent({ adapterId: 'fake', message: 'x', cwd: missing }))
        .rejects.toThrow()
      await expect(access(missing)).rejects.toThrow()
    })
  })

  it('skips already bound sessions during bootstrap without changing path or workspaceId', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const moved = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => { completeTurn(session, context, 'ok') }
    const first = await mount(root, adapter)
    let sessionId = ''
    let checkoutId = ''
    let workspaceId = ''
    try {
      const checkout = await first.ctx.agentHub.registerCheckout({ path: cwd })
      checkoutId = checkout.id
      workspaceId = checkout.workspaceId
      const summary = await first.ctx.agentHub.startAgent({ adapterId: 'fake', message: 'bound', checkoutId })
      sessionId = summary.sessionId
      await liveAgent(first.ctx, sessionId).whenIdle()
      liveAgent(first.ctx, sessionId).session.append('workspace-root/change', { cwd: moved })
    } finally {
      await first.ctx.fiber.dispose()
    }
    const workspaceRegistry: WorkspaceRegistryLike = {
      archivedSessionIds: [],
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      list: () => [{
        id: 'workspace-moved',
        path: moved,
        title: 'Moved',
        sessionIds: [brandString<SessionId>(sessionId)],
        attachSession: async () => {},
      }],
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'workspace-' + path, path, title: path, sessionIds: [], attachSession: async () => {} }),
    }
    const second = await mount(root, undefined, { workspaceRegistry })
    try {
      const state = await second.ctx.agentHub.describe()
      expect(state.checkouts).toHaveLength(1)
      expect(state.checkouts[0]).toMatchObject({ id: checkoutId, path: cwd, workspaceId, sessionIds: [sessionId] })
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('creates a checkout for an unbound main session at its first turn start', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const nested = join(project, 'worktree')
    await mkdir(nested, { recursive: true })
    const workspaceRegistry: WorkspaceRegistryLike = {
      archivedSessionIds: [],
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      list: () => [{
        id: 'workspace-project',
        path: project,
        title: 'Project',
        sessionIds: [],
        attachSession: async () => {},
      }],
      resolveByPath: async path => path === project
        ? { id: 'workspace-project', path: project, title: 'Project', sessionIds: [], attachSession: async () => {} }
        : undefined,
      create: async path => ({ id: 'workspace-' + path, path, title: path, sessionIds: [], attachSession: async () => {} }),
    }
    const sessionId = brandString<SessionId>('native-first-turn')
    await withCtx(await mount(root, undefined, { workspaceRegistry }), async (ctx) => {
      const handle = await ctx.agents.create({ sessionId, meta: { cwd: project } })
      try {
        expect(ctx.agentHub.listCheckouts()).toHaveLength(0)
        handle.agent.session.append('workspace-root/change', { cwd: nested })
        handle.agent.session.append('turn/start', { turn: 1 })
        await waitFor(() => ctx.agentHub.listCheckouts().length === 1, 'first turn checkout creation')
      } finally {
        await handle.dispose()
      }
      const view = await ctx.agentHub.describe()
      expect(view.checkouts).toHaveLength(1)
      expect(view.checkouts[0]).toMatchObject({
        path: nested,
        workspaceId: 'workspace-project',
        kind: 'worktree',
        title: null,
        sessionIds: [String(sessionId)],
      })
    })
  })

  it.each([
    ['unstarted', false],
    ['archived unstarted', true],
  ] as const)('skips %s blank sessions during bootstrap', async (_label, archivedBlank) => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const sessionId = brandString<SessionId>(archivedBlank ? 'native-archived-blank' : 'native-blank-main')
    const archived = new Set<SessionId>()
    const workspaceRegistry: WorkspaceRegistryLike = {
      get archivedSessionIds() { return [...archived] },
      archiveSession: async (id) => { archived.add(id) },
      unarchiveSession: async (id) => { archived.delete(id) },
      list: () => [],
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'workspace-' + path, path, title: path, sessionIds: [], attachSession: async () => {} }),
    }
    const first = await mount(root, undefined, { workspaceRegistry })
    try {
      const handle = await first.ctx.agents.create({ sessionId, meta: { cwd } })
      await handle.dispose()
      if (archivedBlank) archived.add(sessionId)
    } finally {
      await first.ctx.fiber.dispose()
    }
    const second = await mount(root, undefined, { workspaceRegistry })
    try {
      expect(await second.ctx.agentHub.describe()).toMatchObject({ checkouts: [] })
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('allows native session directory changes without changing checkout path or membership', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const moved = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => { completeTurn(session, context, 'ok') }
    const { ctx } = await mount(root, adapter, {
      prepare: async prepareCtx => {
        prepareCtx.provide('sessionController', {
          create: async (request: { sessionId: SessionId; cwd: string }) => {
            const handle = await prepareCtx.agents.create({ sessionId: request.sessionId, meta: { cwd: request.cwd } })
            return { sessionId: handle.agent.session.header.id }
          },
        })
      },
    })
    try {
      const checkout = await ctx.agentHub.registerCheckout({ path: cwd, title: 'shared' })
      const { sessionId } = await ctx.agentHub.createCheckoutSession(checkout.id)
      const native = ctx.agents.get(brandString<SessionId>(sessionId))
      if (native === undefined) throw new Error('missing native session')
      expect(await ctx.waterfall('working-directory/access', {
        agent: native, path: moved, signal: new AbortController().signal,
      }, allowedNext)).toBe('allowed')
      native.session.append('workspace-root/change', { cwd: moved })
      await nextTick()
      const summary = await ctx.agentHub.startAgent({
        adapterId: 'fake', message: 'shared checkout', checkoutId: checkout.id,
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      expect(await ctx.waterfall('working-directory/access', {
        agent: native, path: cwd, signal: new AbortController().signal,
      }, allowedNext)).toBe('allowed')
      native.session.append('workspace-root/change', { cwd })
      await nextTick()
      const after = await ctx.agentHub.describe()
      expect(after.checkouts).toHaveLength(1)
      expect(after.checkouts[0]).toMatchObject({ id: checkout.id, path: cwd })
      expect(after.checkouts[0]?.sessionIds.toSorted()).toEqual([sessionId, summary.sessionId].toSorted())
      expect(await ctx.waterfall('working-directory/access', {
        agent: liveAgent(ctx, summary.sessionId), path: moved, signal: new AbortController().signal,
      }, allowedNext)).toBe('allowed')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('updates DSH working directory when a harness reports a cwd change', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const moved = await workspaceDir()
    const setCalls: string[] = []
    const adapter = new FakeAdapter()
    const { ctx } = await mount(root, adapter, {
      prepare: async (prepareCtx) => {
        prepareCtx.provide('workingDirectory', {
          get: (session: import('@deepseek-ai/dsh-session').Session) => session.header.cwd ?? cwd,
          set: async (agent: import('@deepseek-ai/dsh-agent').Agent, path: string) => {
            setCalls.push(path)
            agent.session.append('workspace-root/change', { cwd: path })
            agent.inject(createUserMessage({
              content: [{ type: 'text', text: 'The working directory changed to ' + path }],
              source: { kind: 'working-directory' },
            }))
            return path
          },
        })
      },
    })
    try {
      const summary = await ctx.agentHub.startAgent({ adapterId: 'fake', message: 'hello', cwd })
      const session = adapter.sessions[0]
      if (session === undefined) throw new Error('missing fake session')
      session.push({ type: 'cwd', cwd: moved })
      await waitFor(() => setCalls.length === 1, 'reported cwd update')
      expect(setCalls).toEqual([moved])
      const events = await storedEvents(ctx, summary.sessionId)
      expect(events.some(event => event.type === 'workspace-root/change' && event.data.cwd === moved)).toBe(true)
      expect(events.some(event => event.type === 'user/message' && event.data.source.kind === 'working-directory')).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('archives a persisted Session when Agent creation fails', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const archived: SessionId[] = []
    const workspaceRegistry: WorkspaceRegistryLike = {
      archivedSessionIds: [],
      archiveSession: async (sessionId) => { archived.push(sessionId) },
      unarchiveSession: async () => {},
      list: () => [],
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'workspace-created', path, title: path, sessionIds: [], attachSession: async () => {} }),
    }
    const adapter = new FakeAdapter()
    adapter.openSession = async () => { throw new Error('native open failed') }
    await withCtx(await mount(root, adapter, { workspaceRegistry }), async (ctx) => {
      await expect(ctx.agentHub.startAgent({ adapterId: 'fake', message: 'hello', cwd }))
        .rejects.toThrow(/native open failed/)
      expect(archived).toHaveLength(1)
      expect(String(archived[0])).toMatch(/^hub-fake-/)
      expect(await ctx.sessionPersistence.stat(archived[0]!)).toBeDefined()
      expect(ctx.agentHub.listCheckouts()).toEqual([])
      expect((await ctx.agentHub.describe()).checkouts).toEqual([])
    })
  })

  it('creates a native DSH session in a checkout through the host action', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const connection = new FakeConnection()
    const requests: { sessionId: string; cwd: string }[] = []
    const attached: string[] = []
    let fail = false
    const handles: import('@deepseek-ai/dsh-agent').AgentHandle[] = []
    const workspaceRegistry: WorkspaceRegistryLike = {
      archivedSessionIds: [],
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      list: () => [],
      create: async path => ({ id: 'workspace-created', path, title: path, sessionIds: [], attachSession: async () => {} }),
      resolveByPath: async path => path === cwd ? {
        id: 'workspace-cwd',
        path: cwd,
        title: 'Workspace cwd',
        sessionIds: [],
        attachSession: async (sessionId) => { attached.push(String(sessionId)) },
      } : undefined,
    }
    const { ctx } = await mount(root, undefined, {
      connection,
      workspaceRegistry,
      prepare: async (prepareCtx) => {
        prepareCtx.provide('sessionController', {
          create: async (request: { sessionId?: SessionId; cwd?: string }) => {
            if (request.sessionId === undefined || request.cwd === undefined) {
              throw new Error('expected explicit id and cwd')
            }
            requests.push({ sessionId: String(request.sessionId), cwd: request.cwd })
            if (fail) throw new Error('native session create failed')
            const existing = prepareCtx.agents.get(request.sessionId)
            if (existing !== undefined) return { sessionId: existing.session.header.id }
            const handle = await prepareCtx.agents.create({
              sessionId: request.sessionId,
              meta: { cwd: request.cwd },
            })
            handles.push(handle)
            return { sessionId: handle.agent.session.header.id }
          },
        })
      },
    })
    try {
      const checkout = await ctx.agentHub.registerCheckout({ path: cwd, title: 'work' })
      const route = connection.routes.get(HUB_ACTION_PATH)
      if (route === undefined) throw new Error('missing Agent Hub action route')
      const action = () => route.fetch(new Request('http://localhost' + HUB_ACTION_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'createCheckoutSession', checkoutId: checkout.id }),
      }))
      const response = await action()
      expect(response.status).toBe(200)
      const created = hubCheckoutSessionCreatedSchema.parse(await response.json())
      expect(created.sessionId).toMatch(/^session-/)
      expect(requests).toEqual([{ sessionId: created.sessionId, cwd }])
      expect(attached).toEqual([created.sessionId])
      expect(ctx.agents.get(brandString<SessionId>(created.sessionId))?.session.header.cwd).toBe(cwd)
      const state = await ctx.agentHub.describe()
      expect(state.checkouts).toHaveLength(1)
      expect(state.checkouts[0]?.sessionIds).toEqual([created.sessionId])

      const reused = await action()
      expect(reused.status).toBe(200)
      expect(hubCheckoutSessionCreatedSchema.parse(await reused.json()).sessionId).toBe(created.sessionId)
      expect(requests.at(-1)).toEqual({ sessionId: created.sessionId, cwd })
      expect(handles).toHaveLength(1)

      const freshCwd = await workspaceDir()
      const freshFailure = await ctx.agentHub.registerCheckout({ path: freshCwd, title: 'fresh' })
      fail = true
      const failed = await route.fetch(new Request('http://localhost' + HUB_ACTION_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'createCheckoutSession', checkoutId: freshFailure.id }),
      }))
      expect(failed.status).toBe(500)
      expect(await failed.json()).toMatchObject({ error: expect.stringMatching(/native session create failed/) })
      const after = await ctx.agentHub.describe()
      expect(after.checkouts).toHaveLength(2)
      expect(after.checkouts.find(item => item.id === freshFailure.id)?.sessionIds).toEqual([])
      expect(after.checkouts.find(item => item.id === checkout.id)?.sessionIds).toEqual([created.sessionId])
    } finally {
      for (const handle of handles) await handle.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('binds nested checkout sessions to the project workspace and moves them into the checkout', async () => {
    const root = await workspaceDir()
    const workspacePath = join(root, 'project')
    const nested = join(workspacePath, 'nested')
    await mkdir(nested, { recursive: true })
    const rootAttached: string[] = []
    const nestedAttached: string[] = []
    const createdPaths: string[] = []
    const created: { id: string; path: string; title: string; sessionIds: string[]; attachSession: (id: SessionId) => Promise<void> }[] = []
    const workspace = {
      id: 'workspace-project',
      path: workspacePath,
      title: 'Project',
      sessionIds: [] as string[],
      attachSession: async (sessionId: SessionId) => { rootAttached.push(String(sessionId)) },
    }
    const workspaceRegistry: WorkspaceRegistryLike = {
      archivedSessionIds: [],
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      list: () => [workspace, ...created],
      resolveByPath: async path => path === workspacePath ? workspace : created.find(item => item.path === path),
      create: async path => {
        createdPaths.push(path)
        const entity = {
          id: 'workspace-nested',
          path,
          title: path,
          sessionIds: [] as string[],
          attachSession: async (sessionId: SessionId) => { nestedAttached.push(String(sessionId)) },
        }
        created.push(entity)
        return entity
      },
    }
    const handles: import('@deepseek-ai/dsh-agent').AgentHandle[] = []
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => { completeTurn(session, context, 'ok') }
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry,
      prepare: async (prepareCtx) => {
        prepareCtx.provide('sessionController', {
          create: async (request: { sessionId?: SessionId; cwd?: string; workspaceId?: string }) => {
            if (request.sessionId === undefined) {
              throw new Error('expected explicit id')
            }
            const cwd = request.workspaceId === 'workspace-project' ? workspacePath : request.cwd
            if (cwd === undefined) throw new Error('expected cwd or workspaceId')
            const handle = await prepareCtx.agents.create({
              sessionId: request.sessionId,
              meta: { cwd },
            })
            if (request.workspaceId !== undefined) await workspace.attachSession(handle.agent.session.header.id)
            handles.push(handle)
            return { sessionId: handle.agent.session.header.id }
          },
        })
      },
    })
    try {
      const checkout = await ctx.agentHub.registerCheckout({ path: nested, title: 'Nested' })
      expect(checkout.workspaceId).toBe('workspace-project')
      const hubSummary = await ctx.agentHub.startAgent({
        adapterId: 'fake', checkoutId: checkout.id, message: 'hello',
      })
      await liveAgent(ctx, hubSummary.sessionId).whenIdle()
      expect(createdPaths).toEqual([])
      expect(nestedAttached).toEqual([])
      expect(rootAttached).toEqual([hubSummary.sessionId])
      const hubSession = liveAgent(ctx, hubSummary.sessionId).session
      expect(hubSession.header.cwd).toBe(workspacePath)
      expect(hubSession.snapshotEvents().some(event =>
        event.type === 'workspace-root/change' && event.data.cwd === nested)).toBe(true)
      expect(adapter.launches[0]?.cwd).toBe(nested)
      expect(hubSummary.cwd).toBe(nested)

      const native = await ctx.agentHub.createCheckoutSession(checkout.id)
      expect(createdPaths).toEqual([])
      expect(nestedAttached).toEqual([])
      expect(rootAttached).toEqual([hubSummary.sessionId, native.sessionId])
      const nativeSession = ctx.agents.get(brandString<SessionId>(native.sessionId))?.session
      expect(nativeSession?.header.cwd).toBe(workspacePath)
      expect(nativeSession?.snapshotEvents().some(event =>
        event.type === 'workspace-root/change' && event.data.cwd === nested)).toBe(true)
    } finally {
      for (const handle of handles) await handle.dispose()
      await ctx.fiber.dispose()
    }
  })
  it('bootstraps checkouts with null titles that follow their sessions', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const titled = 'native-titled'
    const archived = 'native-archived'
    const workspaceRegistry: WorkspaceRegistryLike = {
      archivedSessionIds: [brandString<SessionId>(archived)],
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      list: () => [],
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'workspace-created', path, title: path, sessionIds: [], attachSession: async () => {} }),
    }
    const { ctx } = await mount(root, undefined, {
      workspaceRegistry,
      prepare: async (prepareCtx) => {
        await createStoredSession(prepareCtx, titled, { cwd }, 'Stored Session title')
        await createStoredSession(prepareCtx, archived, { cwd }, 'Archived Session title')
      },
    })
    try {
      const state = await ctx.agentHub.describe()
      expect(state.checkouts).toHaveLength(2)
      expect(state.checkouts.find(checkout => checkout.sessionIds.includes(titled))).toMatchObject({
        title: null,
        path: cwd,
        archived: false,
        sessionIds: [titled],
      })
      expect(state.checkouts.find(checkout => checkout.sessionIds.includes(archived))).toMatchObject({
        title: null,
        path: cwd,
        archived: true,
        sessionIds: [archived],
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reads the current archived sessions when bootstrapping archived sessions', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const sessionId = 'native-archived-late'
    let reads = 0
    const workspaceRegistry: WorkspaceRegistryLike = {
      // 模拟启动早期首次读取时归档名单尚未就绪，随后才可用。
      get archivedSessionIds() {
        reads += 1
        return reads === 1 ? [] : [brandString<SessionId>(sessionId)]
      },
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      list: () => [],
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'workspace-' + path, path, title: path, sessionIds: [], attachSession: async () => {} }),
    }
    const { ctx } = await mount(root, undefined, {
      workspaceRegistry,
      prepare: async (prepareCtx) => {
        await createStoredSession(prepareCtx, sessionId, { cwd }, 'Archived late')
      },
    })
    try {
      const state = await ctx.agentHub.describe()
      expect(state.checkouts).toHaveLength(1)
      expect(state.checkouts[0]).toMatchObject({
        archived: true,
        sessionIds: [sessionId],
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('creates archived worktree checkouts when archived sessions lost their worktree directory', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const movedGone = join(project, '.agents', 'worktrees', 'moved-gone')
    const directGone = join(project, '.agents', 'worktrees', 'direct-gone')
    await mkdir(join(project, '.agents', 'worktrees'), { recursive: true })
    await mkdir(directGone, { recursive: true })
    const movedId = brandString<SessionId>('native-archived-moved')
    const directId = brandString<SessionId>('native-archived-direct')
    const workspaceRegistry: WorkspaceRegistryLike = {
      archivedSessionIds: [movedId, directId],
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      list: () => [{
        id: 'workspace-project',
        path: project,
        title: 'Project',
        sessionIds: [movedId],
        attachSession: async () => {},
      }],
      resolveByPath: async path => path === project
        ? { id: 'workspace-project', path: project, title: 'Project', sessionIds: [], attachSession: async () => {} }
        : undefined,
      create: async path => { throw new Error('should not create workspace for ' + path) },
    }
    const { ctx } = await mount(root, undefined, {
      workspaceRegistry,
      prepare: async (prepareCtx) => {
        const moved = await prepareCtx.agents.create({ sessionId: movedId, meta: { cwd: project } })
        moved.agent.session.append('workspace-root/change', { cwd: movedGone })
        moved.agent.session.append('turn/start', { turn: 1 })
        moved.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        await moved.dispose()
        const direct = await prepareCtx.agents.create({ sessionId: directId, meta: { cwd: directGone } })
        direct.agent.session.append('turn/start', { turn: 1 })
        direct.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        await direct.dispose()
        await rm(join(project, '.agents'), { recursive: true, force: true })
      },
    })
    try {
      const state = await ctx.agentHub.describe()
      expect(state.checkouts).toHaveLength(2)
      expect(state.checkouts.find(checkout => checkout.sessionIds.includes(movedId))).toMatchObject({
        path: movedGone,
        workspaceId: 'workspace-project',
        kind: 'worktree',
        archived: true,
        title: null,
        sessionIds: [String(movedId)],
      })
      expect(state.checkouts.find(checkout => checkout.sessionIds.includes(directId))).toMatchObject({
        path: directGone,
        workspaceId: 'workspace-project',
        kind: 'worktree',
        archived: true,
        title: null,
        sessionIds: [String(directId)],
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('migrates v4 checkout branch fields out of storage and records the migration', async () => {
    const root = await workspaceDir()
    const dbPath = join(root, 'agent-hub.sqlite')
    const seed = new DatabaseSync(dbPath)
    try {
      seed.exec(`
        PRAGMA user_version = 1;
        CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT;
        CREATE TABLE unit_globals (unit TEXT PRIMARY KEY REFERENCES units(name), value TEXT NOT NULL) STRICT;
        CREATE TABLE u_agent_hub_checkouts (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      `)
      seed.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run('agent_hub', 4)
      const insert = seed.prepare('INSERT INTO u_agent_hub_checkouts (key, value) VALUES (?, ?)')
      insert.run('worktree-checkout', JSON.stringify({
        id: 'worktree-checkout',
        workspaceId: 'workspace-project',
        path: '/legacy/worktree',
        kind: 'worktree',
        branch: 'feat/demo',
        baseBranch: 'main',
        archived: false,
        createdAt: 1,
        title: 'Manual title',
      }))
      insert.run('local-checkout', JSON.stringify({
        id: 'local-checkout',
        workspaceId: 'workspace-project',
        path: '/legacy/project',
        kind: 'local',
        archived: true,
        createdAt: 2,
        title: null,
      }))
    } finally {
      seed.close()
    }

    const first = await mount(root)
    try {
      const checkouts = first.ctx.agentHub.listCheckouts()
      expect(checkouts.find(checkout => checkout.id === 'worktree-checkout')).toMatchObject({
        title: 'Manual title', kind: 'worktree', path: '/legacy/worktree',
      })
      expect(checkouts.find(checkout => checkout.id === 'local-checkout')).toMatchObject({
        title: null, kind: 'local', archived: true,
      })
      expect(checkouts.every(checkout => !Object.hasOwn(checkout, 'branch') && !Object.hasOwn(checkout, 'baseBranch'))).toBe(true)
    } finally {
      await first.ctx.fiber.dispose()
    }

    const verify = new DatabaseSync(dbPath)
    try {
      const unit = verify.prepare('SELECT version FROM units WHERE name = ?').get('agent_hub') as
        | { version?: unknown }
        | undefined
      expect(unit?.version).toBe(7)
      const rows = verify.prepare('SELECT key, value FROM u_agent_hub_checkouts ORDER BY key').all()
      const parsed = rows.map((row) => {
        const value = row['value']
        if (typeof value !== 'string') throw new TypeError('checkout row value is not text')
        const parsedValue: unknown = JSON.parse(value)
        const record = checkoutRecordSchema.parse(parsedValue)
        return { key: row['key'], record }
      })
      expect(parsed.find(entry => entry.key === 'worktree-checkout')?.record).toMatchObject({ title: 'Manual title', kind: 'worktree' })
      expect(parsed.every(entry => !Object.hasOwn(entry.record, 'branch') && !Object.hasOwn(entry.record, 'baseBranch'))).toBe(true)
      const migration = verify.prepare('SELECT value FROM u_agent_hub_migrations WHERE key = ?')
        .get('v5-drop-checkout-branches') as { value?: unknown } | undefined
      expect(typeof migration?.value).toBe('string')
      const v6Migration = verify.prepare('SELECT value FROM u_agent_hub_migrations WHERE key = ?')
        .get('v6-adapter-session-state') as { value?: unknown } | undefined
      expect(typeof v6Migration?.value).toBe('string')
      const v7Migration = verify.prepare('SELECT value FROM u_agent_hub_migrations WHERE key = ?')
        .get('v7-session-revert-points') as { value?: unknown } | undefined
      expect(typeof v7Migration?.value).toBe('string')
      const revertPoints = verify.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?')
        .get('table', 'u_agent_hub_session_revert_points') as { name?: unknown } | undefined
      expect(revertPoints?.name).toBe('u_agent_hub_session_revert_points')
    } finally {
      verify.close()
    }

    const second = await mount(root)
    try {
      expect(second.ctx.agentHub.listCheckouts()).toHaveLength(2)
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('opens a v5 database with the retired checkout_sessions table present', async () => {
    const root = await workspaceDir()
    const dbPath = join(root, 'agent-hub.sqlite')
    const seed = new DatabaseSync(dbPath)
    try {
      seed.exec(`
        PRAGMA user_version = 1;
        CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT;
        CREATE TABLE unit_globals (unit TEXT PRIMARY KEY REFERENCES units(name), value TEXT NOT NULL) STRICT;
        CREATE TABLE u_agent_hub_checkouts (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        CREATE TABLE u_agent_hub_checkout_sessions (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      `)
      seed.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run('agent_hub', 5)
      seed.prepare('INSERT INTO u_agent_hub_checkouts (key, value) VALUES (?, ?)').run('legacy-checkout', JSON.stringify({
        id: 'legacy-checkout',
        workspaceId: 'workspace-project',
        path: '/legacy/project',
        kind: 'local',
        archived: false,
        createdAt: 1,
        title: null,
      }))
      seed.prepare('INSERT INTO u_agent_hub_checkout_sessions (key, value) VALUES (?, ?)').run('native-old', JSON.stringify({
        checkoutId: 'legacy-checkout',
        createdAt: 2,
      }))
    } finally {
      seed.close()
    }
    const mounted = await mount(root)
    try {
      expect(mounted.ctx.agentHub.listCheckouts()).toHaveLength(1)
    } finally {
      await mounted.ctx.fiber.dispose()
    }
    const verify = new DatabaseSync(dbPath)
    try {
      const unit = verify.prepare('SELECT version FROM units WHERE name = ?').get('agent_hub') as
        | { version?: unknown }
        | undefined
      expect(unit?.version).toBe(7)
      const legacySession = verify.prepare('SELECT value FROM u_agent_hub_checkout_sessions WHERE key = ?')
        .get('native-old') as { value?: unknown } | undefined
      expect(typeof legacySession?.value).toBe('string')
      const sessions = verify.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?')
        .get('table', 'u_agent_hub_sessions') as { name?: unknown } | undefined
      expect(sessions?.name).toBe('u_agent_hub_sessions')
    } finally {
      verify.close()
    }
  })

  it('opens a v6 database and preserves session revert points', async () => {
    const root = await workspaceDir()
    const dbPath = join(root, 'agent-hub.sqlite')
    const sessionId = 'hub-fake-old'
    const messageId = 'message-1'
    const key = String(sessionId.length) + ':' + sessionId + messageId
    const point = { sessionId, messageId, restoreToken: 'native-token' }
    const seed = new DatabaseSync(dbPath)
    try {
      seed.exec(`
        PRAGMA user_version = 1;
        CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT;
        CREATE TABLE unit_globals (unit TEXT PRIMARY KEY REFERENCES units(name), value TEXT NOT NULL) STRICT;
        CREATE TABLE u_agent_hub_session_revert_points (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      `)
      seed.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run('agent_hub', 6)
      seed.prepare('INSERT INTO u_agent_hub_session_revert_points (key, value) VALUES (?, ?)').run(key, JSON.stringify(point))
    } finally {
      seed.close()
    }
    const mounted = await mount(root)
    await mounted.ctx.fiber.dispose()
    const verify = new DatabaseSync(dbPath)
    try {
      const unit = verify.prepare('SELECT version FROM units WHERE name = ?').get('agent_hub') as
        | { version?: unknown }
        | undefined
      expect(unit?.version).toBe(7)
      const row = verify.prepare('SELECT value FROM u_agent_hub_session_revert_points WHERE key = ?')
        .get(key) as { value?: unknown } | undefined
      expect(typeof row?.value).toBe('string')
      expect(JSON.parse(String(row?.value))).toEqual(point)
      const migration = verify.prepare('SELECT value FROM u_agent_hub_migrations WHERE key = ?')
        .get('v7-session-revert-points') as { value?: unknown } | undefined
      expect(typeof migration?.value).toBe('string')
    } finally {
      verify.close()
    }
  })

  it('bootstraps one checkout per unbound stored main session and inherits workspace membership', async () => {
    const root = await workspaceDir()
    const cwdA = await workspaceDir()
    const cwdB = await workspaceDir()
    const missingCwd = await workspaceDir()
    const ids = {
      a: 'native-main-a',
      b: 'native-main-b',
      c: 'native-main-c',
      subagent: 'native-subagent',
      side: 'native-side',
      missing: 'native-missing-cwd',
      noCwd: 'native-no-cwd',
    }
    const workspaceRegistry: WorkspaceRegistryLike = {
      archivedSessionIds: [],
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      list: () => [{
        id: 'workspace-1',
        path: cwdA,
        title: 'Workspace one',
        sessionIds: [ids.a],
        attachSession: async () => {},
      }],
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'workspace-created', path, title: path, sessionIds: [], attachSession: async () => {} }),
    }
    const first = await mount(root, undefined, {
      workspaceRegistry,
      prepare: async ctx => {
        await createStoredSession(ctx, ids.a, { cwd: cwdA })
        await createStoredSession(ctx, ids.b, { cwd: cwdA })
        await createStoredSession(ctx, ids.c, { cwd: cwdB })
        await createStoredSession(ctx, ids.subagent, {
          cwd: cwdA,
          origin: 'subagent',
          parentSession: brandString<SessionId>(ids.a),
          delegationDepth: 1,
        })
        await createStoredSession(ctx, ids.side, {
          cwd: cwdB,
          origin: 'side',
          parentSession: brandString<SessionId>(ids.a),
        })
        await createStoredSession(ctx, ids.missing, { cwd: missingCwd })
        await createStoredSession(ctx, ids.noCwd, {})
        await rm(missingCwd, { recursive: true, force: true })
      },
    })
    let firstById = new Map<string, string>()
    try {
      expect(first.ctx.agentHub.listCheckouts()).toHaveLength(3)
      const state = await first.ctx.agentHub.describe()
      expect(state.checkouts).toHaveLength(3)
      const viewA = state.checkouts.find(checkout => checkout.sessionIds.includes(ids.a))
      const viewB = state.checkouts.find(checkout => checkout.sessionIds.includes(ids.b))
      const viewC = state.checkouts.find(checkout => checkout.sessionIds.includes(ids.c))
      expect(viewA).toMatchObject({ path: cwdA, workspaceId: 'workspace-1', sessionIds: [ids.a] })
      expect(viewB).toMatchObject({ path: cwdA, workspaceId: 'workspace-1', sessionIds: [ids.b] })
      expect(viewC).toMatchObject({ path: cwdB, workspaceId: 'workspace-created', sessionIds: [ids.c] })
      expect(viewB?.id).not.toBe(viewA?.id)
      expect(state.checkouts.flatMap(checkout => checkout.sessionIds).toSorted())
        .toEqual([ids.a, ids.b, ids.c].toSorted())
      expect(state.workspaces).toEqual([{
        id: 'workspace-1',
        path: cwdA,
        title: 'Workspace one',
        sessionIds: [ids.a],
      }])
      firstById = new Map(state.checkouts.map(checkout => [checkout.id, checkout.sessionIds.join(',')]))
      expect((await first.ctx.agentHub.describe()).checkouts).toHaveLength(3)
    } finally {
      await first.ctx.fiber.dispose()
    }
    const second = await mount(root)
    try {
      expect(second.ctx.agentHub.listCheckouts()).toHaveLength(3)
      const state = await second.ctx.agentHub.describe()
      expect(state.checkouts).toHaveLength(3)
      const byId = new Map(state.checkouts.map(checkout => [checkout.id, checkout.sessionIds.join(',')]))
      expect(byId).toEqual(firstById)
      expect(state.checkouts.find(checkout => checkout.sessionIds.includes(ids.a))?.workspaceId)
        .toBe('workspace-1')
      expect(state.checkouts.flatMap(checkout => checkout.sessionIds)).not.toContain(ids.subagent)
      expect(state.checkouts.flatMap(checkout => checkout.sessionIds)).not.toContain(ids.side)
      expect(state.checkouts.flatMap(checkout => checkout.sessionIds)).not.toContain(ids.missing)
      expect(state.checkouts.flatMap(checkout => checkout.sessionIds)).not.toContain(ids.noCwd)
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('does not create checkouts while reading state after plugin load', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const sessionId = brandString<SessionId>('native-live-main')
    await withCtx(await mount(root), async (ctx) => {
      expect(ctx.agentHub.listCheckouts()).toHaveLength(0)
      const handle = await ctx.agents.create({ sessionId, meta: { cwd } })
      try {
        expect((await ctx.agentHub.describe()).checkouts).toHaveLength(0)
        expect((await ctx.agentHub.describe()).checkouts).toHaveLength(0)
      } finally {
        await handle.dispose()
      }
      expect(ctx.agentHub.listCheckouts()).toHaveLength(0)
    })
  })

  it('exposes checkout session membership through service and HTTP state schemas', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const connection = new FakeConnection()
    await withCtx(await mount(root, adapter, { connection }), async (ctx) => {
      const summary = await ctx.agentHub.startAgent({ message: 'state', adapterId: 'fake', cwd })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      const extra = await ctx.agentHub.registerCheckout({ path: await workspaceDir(), title: 'empty' })
      const serviceState = hubStateSchema.parse(await ctx.agentHub.describe())
      expect(serviceState.checkouts.find(checkout => checkout.id === summary.checkoutId)?.sessionIds)
        .toEqual([summary.sessionId])
      expect(serviceState.checkouts.find(checkout => checkout.id === extra.id)?.sessionIds).toEqual([])
      const route = connection.routes.get(HUB_STATE_PATH)
      if (route === undefined) throw new Error('missing Agent Hub state route')
      const response = await route.fetch(new Request('http://localhost' + HUB_STATE_PATH, { method: 'GET' }))
      expect(response.status).toBe(200)
      const httpState = hubStateSchema.parse(await response.json())
      expect(httpState.checkouts.find(checkout => checkout.id === summary.checkoutId)?.sessionIds)
        .toEqual([summary.sessionId])
      expect(httpState.checkouts.find(checkout => checkout.id === extra.id)?.sessionIds).toEqual([])

      const actionRoute = connection.routes.get(HUB_ACTION_PATH)
      if (actionRoute === undefined) throw new Error('missing Agent Hub action route')
      const renameResponse = await actionRoute.fetch(new Request('http://localhost' + HUB_ACTION_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'renameCheckout', id: extra.id, title: '  Renamed checkout  ' }),
      }))
      expect(renameResponse.status).toBe(200)
      expect((await renameResponse.json())).toMatchObject({ id: extra.id, title: '  Renamed checkout  ' })
      expect((await ctx.agentHub.describe()).checkouts.find(checkout => checkout.id === extra.id)?.title)
        .toBe('  Renamed checkout  ')
      const emptyRename = await actionRoute.fetch(new Request('http://localhost' + HUB_ACTION_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'renameCheckout', id: extra.id, title: '' }),
      }))
      expect(emptyRename.status).toBe(200)
      expect((await emptyRename.json())).toMatchObject({ id: extra.id, title: '' })
      expect((await ctx.agentHub.describe()).checkouts.find(checkout => checkout.id === extra.id)?.title)
        .toBe('')
      const followRename = await actionRoute.fetch(new Request('http://localhost' + HUB_ACTION_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'renameCheckout', id: extra.id, title: null }),
      }))
      expect(followRename.status).toBe(200)
      expect((await followRename.json())).toMatchObject({ id: extra.id, title: null })
      expect((await ctx.agentHub.describe()).checkouts.find(checkout => checkout.id === extra.id)?.title)
        .toBeNull()
    })
  })

  it('streams hub state change events over the SSE route', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const connection = new FakeConnection()
    await withCtx(await mount(root, undefined, { connection }), async (ctx) => {
      const route = connection.routes.get(HUB_EVENTS_PATH)
      if (route === undefined) throw new Error('missing Agent Hub events route')
      const controller = new AbortController()
      const response = await route.fetch(new Request('http://localhost' + HUB_EVENTS_PATH, {
        method: 'GET',
        signal: controller.signal,
      }))
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/event-stream')
      const reader = response.body?.getReader()
      if (reader === undefined) throw new Error('missing event stream body')
      const decoder = new TextDecoder()
      const initial = await reader.read()
      expect(decoder.decode(initial.value)).toContain('retry: 1000')
      await ctx.agentHub.registerCheckout({ path: cwd })
      const changed = await reader.read()
      expect(decoder.decode(changed.value)).toContain('event: changed')
      controller.abort()
      await reader.cancel()
    })
  })

  it('stores nullable checkout titles and only changes them through rename', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => { completeTurn(session, context, 'ok') }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const checkout = await ctx.agentHub.registerCheckout({ path: cwd })
      expect(checkout.title).toBeNull()
      expect((await ctx.agentHub.registerCheckout({ path: cwd, title: '' })).title).toBe('')
      expect((await ctx.agentHub.registerCheckout({ path: cwd, title: '  Spaced  ' })).title).toBe('  Spaced  ')
      const summary = await ctx.agentHub.startAgent({ adapterId: 'fake', checkoutId: checkout.id, message: 'hello' })
      const agent = liveAgent(ctx, summary.sessionId)
      await agent.whenIdle()
      agent.session.append('session/title', { title: 'First title', messageSeqs: [], source: { kind: 'user' } })
      await nextTick()
      expect(ctx.agentHub.listCheckouts().find(record => record.id === checkout.id))
        .toMatchObject({ title: null })
      await ctx.agentHub.renameCheckout(checkout.id, '')
      expect(ctx.agentHub.listCheckouts().find(record => record.id === checkout.id)?.title).toBe('')
      await ctx.agentHub.renameCheckout(checkout.id, 'Manual title')
      agent.session.append('session/title', { title: 'Second title', messageSeqs: [], source: { kind: 'user' } })
      await nextTick()
      expect(ctx.agentHub.listCheckouts().find(record => record.id === checkout.id))
        .toMatchObject({ title: 'Manual title' })
      await ctx.agentHub.renameCheckout(checkout.id, null)
      expect(ctx.agentHub.listCheckouts().find(record => record.id === checkout.id)?.title).toBeNull()
    })
  })

  it('creates a blank Hub session and replaces a blank native session without leaving a visible duplicate', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const archived: SessionId[] = []
    const handles: import('@deepseek-ai/dsh-agent').AgentHandle[] = []
    const workspaceRegistry: WorkspaceRegistryLike = {
      archivedSessionIds: [],
      archiveSession: async (sessionId) => { archived.push(sessionId) },
      unarchiveSession: async () => {},
      list: () => [],
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'workspace-created', path, title: path, sessionIds: [], attachSession: async () => {} }),
    }
    const adapter = new FakeAdapter()
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry,
      prepare: async (prepareCtx) => {
        prepareCtx.provide('sessionController', {
          create: async (request: { sessionId?: SessionId; cwd?: string }) => {
            if (request.sessionId === undefined || request.cwd === undefined) {
              throw new Error('expected explicit id and cwd')
            }
            const handle = await prepareCtx.agents.create({
              sessionId: request.sessionId,
              meta: { cwd: request.cwd },
            })
            handles.push(handle)
            return { sessionId: handle.agent.session.header.id }
          },
        })
      },
    })
    try {
      const checkout = await ctx.agentHub.registerCheckout({ path: cwd })
      const blank = await ctx.agentHub.startBlankAgent({ checkoutId: checkout.id, adapterId: 'fake' })
      expect(adapter.sessions.at(-1)?.sent).toEqual([])
      const reusedBlank = await ctx.agentHub.startBlankAgent({ checkoutId: checkout.id, adapterId: 'fake', reuseBlank: true })
      expect(reusedBlank.sessionId).toBe(blank.sessionId)
      expect(adapter.sessions).toHaveLength(1)
      expect(await ctx.agentHub.getSessionState(blank.sessionId)).toMatchObject({ status: 'idle' })
      const blankEvents = await storedEvents(ctx, blank.sessionId)
      expect(blankEvents.some(event => event.type === 'turn/start')).toBe(false)

      const native = await ctx.agentHub.createCheckoutSession(checkout.id)
      const replacement = await ctx.agentHub.replaceBlankRuntime({ sessionId: native.sessionId, runtime: { kind: 'hub', adapterId: 'fake' } })
      expect(replacement.sessionId).toMatch(/^hub-fake-/)
      expect(adapter.sessions.at(-1)?.sent).toEqual([])
      expect(archived.map(String)).toContain(native.sessionId)
      const after = await ctx.agentHub.describe()
      const members = after.checkouts.find(record => record.id === checkout.id)?.sessionIds ?? []
      expect(members).toContain(blank.sessionId)
      expect(members).toContain(replacement.sessionId)
      expect(members).not.toContain(native.sessionId)

      const secondNative = await ctx.agentHub.createCheckoutSession(checkout.id)
      adapter.openSession = async () => { throw new Error('replacement native open failed') }
      await expect(ctx.agentHub.replaceBlankRuntime({ sessionId: secondNative.sessionId, runtime: { kind: 'hub', adapterId: 'fake' } }))
        .rejects.toThrow(/replacement native open failed/)
      const unchanged = await ctx.agentHub.describe()
      const unchangedMembers = unchanged.checkouts.find(record => record.id === checkout.id)?.sessionIds ?? []
      expect(unchangedMembers).toContain(secondNative.sessionId)
      expect(unchangedMembers).not.toContain(native.sessionId)
      expect(archived.map(String)).not.toContain(secondNative.sessionId)
    } finally {
      for (const handle of handles) await handle.dispose()
      await ctx.fiber.dispose()
    }
  })
  it('switches a blank between native and harness runtimes until the first turn starts', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const archived: SessionId[] = []
    const handles: import('@deepseek-ai/dsh-agent').AgentHandle[] = []
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => { completeTurn(session, context, 'ok') }
    const workspaceRegistry: WorkspaceRegistryLike = {
      archivedSessionIds: [],
      archiveSession: async (sessionId) => { archived.push(sessionId) },
      unarchiveSession: async () => {},
      list: () => [],
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'workspace-' + path, path, title: path, sessionIds: [], attachSession: async () => {} }),
    }
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry,
      prepare: async (prepareCtx) => {
        prepareCtx.provide('sessionController', {
          create: async (request: { sessionId?: SessionId; cwd?: string }) => {
            if (request.sessionId === undefined || request.cwd === undefined) {
              throw new Error('expected explicit id and cwd')
            }
            const existing = prepareCtx.agents.get(request.sessionId)
            if (existing !== undefined) return { sessionId: existing.session.header.id }
            const handle = await prepareCtx.agents.create({
              sessionId: request.sessionId,
              meta: { cwd: request.cwd },
            })
            handles.push(handle)
            return { sessionId: handle.agent.session.header.id }
          },
        })
      },
    })
    try {
      const checkout = await ctx.agentHub.registerCheckout({ path: cwd })
      const native = await ctx.agentHub.createCheckoutSession(checkout.id)
      const hubBlank = await ctx.agentHub.replaceBlankRuntime({
        sessionId: native.sessionId,
        runtime: { kind: 'hub', adapterId: 'fake' },
      })
      expect(hubBlank.sessionId).toMatch(/^hub-fake-/)
      expect(archived.map(String)).toEqual([native.sessionId])
      expect((await ctx.agentHub.replaceBlankRuntime({
        sessionId: hubBlank.sessionId,
        runtime: { kind: 'hub', adapterId: 'fake' },
      })).sessionId).toBe(hubBlank.sessionId)

      const backToNative = await ctx.agentHub.replaceBlankRuntime({
        sessionId: hubBlank.sessionId,
        runtime: { kind: 'native' },
      })
      expect(backToNative.sessionId).toMatch(/^session-/)
      expect(archived.map(String)).toContain(hubBlank.sessionId)
      expect(ctx.agents.get(brandString<SessionId>(hubBlank.sessionId))).toBeUndefined()
      const after = await ctx.agentHub.describe()
      expect(after.checkouts.find(record => record.id === checkout.id)?.sessionIds).toEqual([backToNative.sessionId])
      expect((await ctx.agentHub.replaceBlankRuntime({
        sessionId: backToNative.sessionId,
        runtime: { kind: 'native' },
      })).sessionId).toBe(backToNative.sessionId)

      const hubForTurn = await ctx.agentHub.replaceBlankRuntime({
        sessionId: backToNative.sessionId,
        runtime: { kind: 'hub', adapterId: 'fake' },
      })
      await ctx.agentHub.sendAgentMessage({
        sessionId: hubForTurn.sessionId,
        text: 'start',
        senderSessionId: 'test-sender',
      })
      await liveAgent(ctx, hubForTurn.sessionId).whenIdle()
      await expect(ctx.agentHub.replaceBlankRuntime({
        sessionId: hubForTurn.sessionId,
        runtime: { kind: 'native' },
      })).rejects.toThrow(/runtime is fixed once a Session has started a turn/)
    } finally {
      for (const handle of handles) await handle.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('preserves the current working directory when switching blank runtimes', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const nested = join(project, 'worktree')
    const moved = join(project, 'moved')
    await mkdir(nested, { recursive: true })
    await mkdir(moved, { recursive: true })
    const handles: import('@deepseek-ai/dsh-agent').AgentHandle[] = []
    const archived: SessionId[] = []
    const workspaceRegistry: WorkspaceRegistryLike = {
      archivedSessionIds: [],
      archiveSession: async (sessionId) => { archived.push(sessionId) },
      unarchiveSession: async () => {},
      list: () => [{
        id: 'workspace-project',
        path: project,
        title: 'Project',
        sessionIds: [],
        attachSession: async () => {},
      }],
      resolveByPath: async path => path === project
        ? { id: 'workspace-project', path: project, title: 'Project', sessionIds: [], attachSession: async () => {} }
        : undefined,
      create: async path => ({ id: 'workspace-' + path, path, title: path, sessionIds: [], attachSession: async () => {} }),
    }
    const cwdBySession = new Map<string, string>()
    let workingDirectory: { get: (session: import('@deepseek-ai/dsh-session').Session) => string; set: (agent: import('@deepseek-ai/dsh-agent').Agent, path: string) => Promise<string> } | undefined
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => { completeTurn(session, context, 'ok') }
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry,
      prepare: async (prepareCtx) => {
        prepareCtx.provide('sessionController', {
          create: async (request: { sessionId?: SessionId; cwd?: string; workspaceId?: string }) => {
            if (request.sessionId === undefined) throw new Error('expected explicit id')
            const cwd = request.workspaceId === 'workspace-project' ? project : request.cwd
            if (cwd === undefined) throw new Error('expected cwd or workspaceId')
            const existing = prepareCtx.agents.get(request.sessionId)
            if (existing !== undefined) return { sessionId: existing.session.header.id }
            const handle = await prepareCtx.agents.create({
              sessionId: request.sessionId,
              meta: { cwd },
            })
            cwdBySession.set(String(handle.agent.id), cwd)
            handles.push(handle)
            return { sessionId: handle.agent.session.header.id }
          },
        })
        prepareCtx.provide('workingDirectory', {
          get: (session: import('@deepseek-ai/dsh-session').Session) =>
            cwdBySession.get(String(session.header.id)) ?? session.header.cwd ?? project,
          set: async (agent: import('@deepseek-ai/dsh-agent').Agent, path: string) => {
            cwdBySession.set(String(agent.id), path)
            agent.session.append('workspace-root/change', { cwd: path })
            return path
          },
        })
      },
    })
    workingDirectory = ctx.get('workingDirectory') as typeof workingDirectory
    try {
      const checkout = await ctx.agentHub.registerCheckout({ path: nested, workspaceId: 'workspace-project' })
      const native = await ctx.agentHub.createCheckoutSession(checkout.id)
      const nativeAgent = ctx.agents.get(brandString<SessionId>(native.sessionId))
      if (nativeAgent === undefined || workingDirectory === undefined) throw new Error('missing native agent')
      await workingDirectory.set(nativeAgent, moved)
      const hub = await ctx.agentHub.replaceBlankRuntime({
        sessionId: native.sessionId,
        runtime: { kind: 'hub', adapterId: 'fake' },
      })
      const hubAgent = ctx.agents.get(brandString<SessionId>(hub.sessionId))
      expect(hubAgent?.session.header.cwd).toBe(project)
      expect(workingDirectory.get(hubAgent!.session)).toBe(moved)
      expect(adapter.launches.at(-1)?.cwd).toBe(moved)
      expect(archived.map(String)).toContain(native.sessionId)

      const backToNative = await ctx.agentHub.replaceBlankRuntime({
        sessionId: hub.sessionId,
        runtime: { kind: 'native' },
      })
      const backAgent = ctx.agents.get(brandString<SessionId>(backToNative.sessionId))
      expect(backAgent?.session.header.cwd).toBe(project)
      expect(backAgent === undefined ? undefined : workingDirectory.get(backAgent.session)).toBe(moved)
      const state = await ctx.agentHub.describe()
      const view = state.checkouts.find(record => record.id === checkout.id)
      expect(view?.path).toBe(nested)
      expect(view?.sessionIds).toEqual([backToNative.sessionId])
    } finally {
      for (const handle of handles) await handle.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('turns a pending checkout session into a checkout after its first turn starts', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const handleRef: { current?: import('@deepseek-ai/dsh-agent').AgentHandle } = {}
    const attached: string[] = []
    type WorkspaceStub = { id: string; path: string; title: string; sessionIds: SessionId[]; attachSession: (sessionId: SessionId) => Promise<void> }
    const workspaces = new Map<string, WorkspaceStub>([['workspace-project', {
      id: 'workspace-project',
      path: project,
      title: 'Project',
      sessionIds: [],
      attachSession: async (sessionId) => { attached.push(String(sessionId)); workspaces.get('workspace-project')?.sessionIds.push(sessionId) },
    }]])
    const workspaceRegistry: WorkspaceRegistryLike = {
      archivedSessionIds: [],
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      list: () => [...workspaces.values()],
      resolveByPath: async path => [...workspaces.values()].find(workspace => workspace.path === path),
      create: async path => {
        const workspace: WorkspaceStub = { id: 'workspace-' + path, path, title: path, sessionIds: [], attachSession: async () => {} }
        workspaces.set(workspace.id, workspace)
        return workspace
      },
    }
    const { ctx } = await mount(root, undefined, {
      workspaceRegistry,
      prepare: async (prepareCtx) => {
        prepareCtx.provide('sessionController', {
          create: async (request: { sessionId: SessionId; workspaceId?: string; cwd?: string }) => {
            if (request.workspaceId === undefined) throw new Error('expected workspaceId request')
            const workspace = workspaces.get(request.workspaceId)
            if (workspace === undefined) throw new Error('unknown workspace')
            const handle = await prepareCtx.agents.create({
              sessionId: request.sessionId,
              meta: { cwd: workspace.path },
            })
            await workspace.attachSession(handle.agent.session.header.id)
            handleRef.current = handle
            return { sessionId: handle.agent.session.header.id }
          },
        })
      },
    })
    try {
      const pending = await ctx.agentHub.beginPendingCheckout('workspace-project')
      const state = await ctx.agentHub.describe()
      expect(state.pendingCheckouts).toEqual([{ sessionId: pending.sessionId, workspaceId: 'workspace-project', title: null }])
      await ctx.agentHub.finalizePendingCheckout(pending.sessionId, 'My checkout')
      const handle = handleRef.current
      if (handle === undefined) throw new Error('missing native handle')
      handle.agent.followup(userMessage('first message'))
      await handle.agent.whenIdle()
      await waitFor(() => ctx.agentHub.listCheckouts().length === 1, 'pending checkout promotion')
      const checkout = ctx.agentHub.listCheckouts()[0]
      expect(checkout).toMatchObject({ path: project, workspaceId: 'workspace-project', kind: 'local', title: 'My checkout' })
      expect((await ctx.agentHub.describe()).checkouts[0]?.sessionIds).toEqual([pending.sessionId])
      expect((await ctx.agentHub.describe()).pendingCheckouts).toEqual([])
      expect(attached).toContain(pending.sessionId)
      const events = await storedEvents(ctx, pending.sessionId)
      expect(pluginRecords(events, 'plugin:agent-hub/pending-checkout')).toEqual([])
    } finally {
      await handleRef.current?.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('archives the first session through checkout semantics and orders it last', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => { completeTurn(session, context, 'ok') }
    const archived = new Set<SessionId>()
    const archiveCalls: string[] = []
    const workspaceRegistry: WorkspaceRegistryLike = {
      get archivedSessionIds() { return [...archived] },
      archiveSession: async (sessionId) => {
        archiveCalls.push(String(sessionId))
        archived.add(sessionId)
      },
      unarchiveSession: async (sessionId) => { archived.delete(sessionId) },
      list: () => [],
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'workspace-' + path, path, title: path, sessionIds: [], attachSession: async () => {} }),
    }
    await withCtx(await mount(root, adapter, { workspaceRegistry }), async (ctx) => {
      const checkout = await ctx.agentHub.registerCheckout({ path: cwd })
      const first = await ctx.agentHub.startAgent({ adapterId: 'fake', checkoutId: checkout.id, message: 'one' })
      const second = await ctx.agentHub.startAgent({ adapterId: 'fake', checkoutId: checkout.id, message: 'two' })
      await liveAgent(ctx, first.sessionId).whenIdle()
      await liveAgent(ctx, second.sessionId).whenIdle()
      await ctx.workspaceRegistry.archiveSession(brandString<SessionId>(first.sessionId), { stopActivity: true })
      await waitFor(() => archiveCalls.length === 2, 'cascaded archive')
      expect(archiveCalls).toEqual([second.sessionId, first.sessionId])
      expect(ctx.agentHub.listCheckouts().find(record => record.id === checkout.id)?.archived).toBe(true)
      expect([...archived].map(String).toSorted()).toEqual([first.sessionId, second.sessionId].toSorted())
    })
  })

  it('creates nested checkout sessions in the project workspace and moves them into the checkout', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const nested = join(project, 'worktree')
    await mkdir(nested, { recursive: true })
    const requests: { sessionId: string; workspaceId?: string; cwd?: string }[] = []
    const attached: string[] = []
    const cwdBySession = new Map<string, string>()
    const workspaceRegistry: WorkspaceRegistryLike = {
      archivedSessionIds: [],
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      list: () => [{ id: 'workspace-project', path: project, title: 'Project', sessionIds: [], attachSession: async (id) => { attached.push(String(id)) } }],
      resolveByPath: async path => path === project ? { id: 'workspace-project', path: project, title: 'Project', sessionIds: [], attachSession: async (id) => { attached.push(String(id)) } } : undefined,
      create: async path => ({ id: 'workspace-' + path, path, title: path, sessionIds: [], attachSession: async () => {} }),
    }
    const setCalls: string[] = []
    const { ctx } = await mount(root, undefined, {
      workspaceRegistry,
      prepare: async (prepareCtx) => {
        prepareCtx.provide('sessionController', {
          create: async (request: { sessionId: SessionId; workspaceId?: string; cwd?: string }) => {
            requests.push({
              sessionId: String(request.sessionId),
              ...(request.workspaceId === undefined ? {} : { workspaceId: request.workspaceId }),
              ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
            })
            const handle = await prepareCtx.agents.create({
              sessionId: request.sessionId,
              meta: { cwd: request.cwd ?? project },
            })
            cwdBySession.set(String(handle.agent.session.header.id), handle.agent.session.header.cwd ?? project)
            return { sessionId: handle.agent.session.header.id }
          },
        })
        prepareCtx.provide('workingDirectory', {
          get: (session: import('@deepseek-ai/dsh-session').Session) => cwdBySession.get(String(session.header.id)) ?? session.header.cwd ?? project,
          set: async (agent: import('@deepseek-ai/dsh-agent').Agent, path: string) => {
            setCalls.push(path)
            cwdBySession.set(String(agent.session.header.id), path)
            return path
          },
        })
      },
    })
    try {
      const checkout = await ctx.agentHub.registerCheckout({ path: nested, workspaceId: 'workspace-project', kind: 'worktree' })
      const created = await ctx.agentHub.createCheckoutSession(checkout.id)
      expect(requests[0]).toMatchObject({ workspaceId: 'workspace-project' })
      expect(requests[0]?.cwd).toBeUndefined()
      expect(setCalls).toEqual([nested])
      expect(attached).toEqual([])
      expect((await ctx.agentHub.describe()).checkouts.find(record => record.id === checkout.id)?.sessionIds).toEqual([created.sessionId])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
