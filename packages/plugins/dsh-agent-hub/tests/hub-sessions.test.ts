/** Hub 测试：agent hub 会话生命周期。 */

import { afterEach, describe, expect, it } from 'vitest'
import { checkpointsOf } from '../src/host/records.ts'
import { withCtx, FakeAdapter, SessionSeq, TIMELINE_RECORD, brandString, cleanupRoots, completeTurn, errorChain, eventText, hubTableRecords, inputText, liveAgent, mount, pluginRecords, recordEvents, storedEvents, userMessage, workspaceDir, type HarnessHistoryMessage, type HarnessListSessionsRequest, type HarnessPersistence, type HarnessSessionSummary, type SessionId } from './support/hub-harness.ts'

afterEach(cleanupRoots)

describe('agent hub: agent hub 会话生命周期', () => {
  it('exposes adapter type metadata from SQLite for timeline renderer lookup', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter('fake-id', 'fake-type')
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const summary = await ctx.agentHub.startAgent({ message: 'metadata', adapterId: 'fake-id', cwd: root })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      const state = await ctx.agentHub.describe()
      expect(state.sessionAdapters).toContainEqual({
        sessionId: summary.sessionId,
        adapterType: 'fake-type',
        adapterId: 'fake-id',
      })
    })
  })

  it('forks a same-adapter peer with parent history, persistence and an initial message', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, fork: true }
    adapter.models = [
      { id: 'fake-model', reasoningEfforts: [{ id: 'low' }, { id: 'high' }] },
      { id: 'other-model' },
    ]
    const parentHandle: HarnessPersistence = { version: 1, data: { native: 'parent' } }
    const childHandle: HarnessPersistence = { version: 1, data: { native: 'child' } }
    adapter.behavior = async (session, input, _mode, context) => {
      const text = inputText(input)
      if (session.launch.origin.kind === 'fork') {
        await session.launch.persistence.write(childHandle)
        completeTurn(session, context, 'child answer')
      } else {
        await session.launch.persistence.write(parentHandle)
        completeTurn(session, context, 'parent answer:' + text)
      }
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const parent = await ctx.agentHub.startAgent({ message: 'parent prompt', adapterId: 'fake', cwd: root })
      const parentAgent = liveAgent(ctx, parent.sessionId)
      await parentAgent.whenIdle()
      parentAgent.followup(userMessage('second prompt'))
      await parentAgent.whenIdle()
      const parentEvents = await storedEvents(ctx, parent.sessionId)
      const child = await ctx.agentHub.startAgent({
        adapterId: 'fake',
        fork: true,
        callerSessionId: parent.sessionId,
        createdBy: parent.sessionId,
        model: 'other-model',
        message: 'child prompt',
      })
      expect(child.sessionId).not.toBe(parent.sessionId)
      expect(child.checkoutId).toBe(parent.checkoutId)
      const childAgent = liveAgent(ctx, child.sessionId)
      expect(childAgent.model.current()).toEqual({ provider: 'agent-hub:fake', model: 'other-model' })
      await childAgent.whenIdle()
      expect(adapter.launches).toHaveLength(2)
      expect(adapter.launches[1]?.origin).toEqual({ kind: 'fork', parentSessionId: parent.sessionId })
      expect(adapter.launches[1]?.model).toBe('other-model')
      expect(adapter.persistenceReads).toEqual([undefined, parentHandle])
      expect(await adapter.launches[1]?.persistence.read()).toEqual(childHandle)
      const childEvents = await storedEvents(ctx, child.sessionId)
      for (const expected of ['parent prompt', 'parent answer:parent prompt', 'second prompt', 'parent answer:second prompt', 'child prompt', 'child answer']) {
        expect(childEvents.some(event => eventText(event) === expected)).toBe(true)
      }
      expect(hubTableRecords(root, 'sessions').get(child.sessionId)).toMatchObject({
        adapter_type: 'fake',
        adapter_id: 'fake',
        origin: { kind: 'fork', parentSessionId: parent.sessionId },
        checkout_id: parent.checkoutId,
      })
      expect((await ctx.agentHub.getSessionState(child.sessionId)).checkoutId).toBe(parent.checkoutId)
      expect((await ctx.agentHub.describe()).checkouts.find(checkout => checkout.id === parent.checkoutId)?.sessionIds)
        .toEqual(expect.arrayContaining([parent.sessionId, child.sessionId]))
      expect(hubTableRecords(root, 'session_adapter_resume_handles').get(child.sessionId)).toEqual({
        adapter_resume_protocol_version: childHandle.version,
        data_json: childHandle.data,
      })
      expect(await storedEvents(ctx, parent.sessionId)).toEqual(parentEvents)
      expect(ctx.agentHub.listRelations().births).toEqual([
        expect.objectContaining({ childSessionId: child.sessionId, creatorSessionId: parent.sessionId }),
      ])
      expect(ctx.agentHub.listRelations().dependencies).toEqual([])
      expect(ctx.agentHub.listAgents().find(agent => agent.sessionId === child.sessionId)?.checkoutId).toBe(parent.checkoutId)
    })
  })

  it('rejects fork without the capability, a calling session, or the source adapter', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const parent = await ctx.agentHub.startAgent({ message: 'parent', adapterId: 'fake', cwd: root })
      await liveAgent(ctx, parent.sessionId).whenIdle()
      await expect(ctx.agentHub.startAgent({
        adapterId: 'fake', fork: true, callerSessionId: parent.sessionId, message: 'fork',
      })).rejects.toThrow(/does not support forking from a native session/)
      await expect(ctx.agentHub.startAgent({ adapterId: 'fake', fork: true, message: 'fork' }))
        .rejects.toThrow(/fork requires a calling Hub Session/)
      await expect(ctx.agentHub.startAgent({
        adapterId: 'fake', fork: true, callerSessionId: parent.sessionId, message: ' ',
      })).rejects.toThrow(/message must not be empty/)
      const other = new FakeAdapter('other')
      other.capabilities = { ...other.capabilities, fork: true }
      await ctx.agentHub.registerAdapter(other)
      await expect(ctx.agentHub.startAgent({
        adapterId: 'other', fork: true, callerSessionId: parent.sessionId, message: 'fork',
      })).rejects.toThrow(/source harness adapter/)
    })
  })

  it('binds native forks of ordinary sessions to the source checkout', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    let forkCalls = 0
    let controller: {
      create: (request: { sessionId?: SessionId; cwd?: string; workspaceId?: string }) => Promise<{ sessionId: SessionId }>
      fork?: (request: { sessionId: SessionId }) => Promise<{ sessionId: SessionId }>
    } | undefined
    const { ctx } = await mount(root, undefined, {
      prepare: async (prepareCtx) => {
        const mock = {
          create: async (request: { sessionId?: SessionId; cwd?: string; workspaceId?: string }) => {
            const resolvedCwd = request.workspaceId === undefined ? request.cwd : cwd
            if (request.sessionId === undefined || resolvedCwd === undefined) {
              throw new Error('expected explicit id and cwd or workspaceId')
            }
            const existing = prepareCtx.agents.get(request.sessionId)
            if (existing !== undefined) return { sessionId: existing.session.header.id }
            const handle = await prepareCtx.agents.create({
              sessionId: request.sessionId,
              meta: { cwd: resolvedCwd },
            })
            return { sessionId: handle.agent.session.header.id }
          },
          fork: async (request: { sessionId: SessionId }) => {
            forkCalls += 1
            const source = prepareCtx.sessions.get(request.sessionId)
            if (source === undefined) throw new Error('fork source is missing')
            const childId = brandString<SessionId>('session-forked-' + String(forkCalls))
            const handle = await prepareCtx.agents.create({
              sessionId: childId,
              meta: { cwd: source.header.cwd ?? root },
            })
            return { sessionId: handle.agent.session.header.id }
          },
        }
        controller = mock
        prepareCtx.provide('sessionController', mock)
      },
    })
    try {
      const checkout = await ctx.agentHub.registerCheckout({ path: cwd })
      const native = await ctx.agentHub.createCheckoutSession(checkout.id)
      if (controller?.fork === undefined) throw new Error('missing fork bridge')
      const forked = await controller.fork({ sessionId: brandString<SessionId>(native.sessionId) })
      expect(forkCalls).toBe(1)
      expect(String(forked.sessionId)).not.toBe(native.sessionId)
      expect((await ctx.agentHub.describe()).checkouts.find(record => record.id === checkout.id)?.sessionIds)
        .toEqual(expect.arrayContaining([native.sessionId, String(forked.sessionId)]))
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects native fork of a hub session when its adapter lacks fork', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'done')
    }
    let originalForkCalls = 0
    let controller: {
      fork?: (request: { sessionId: SessionId; atSeq?: number }) => Promise<{ sessionId: SessionId }>
    } | undefined
    const { ctx } = await mount(root, adapter, {
      prepare: async (prepareCtx) => {
        const mock = {
          create: async () => { throw new Error('not used') },
          fork: async () => {
            originalForkCalls += 1
            throw new Error('original fork should not be called for hub sessions')
          },
        }
        controller = mock
        prepareCtx.provide('sessionController', mock)
      },
    })
    try {
      const checkout = await ctx.agentHub.registerCheckout({ path: cwd })
      const hub = await ctx.agentHub.startAgent({ adapterId: 'fake', checkoutId: checkout.id, message: 'parent' })
      await liveAgent(ctx, hub.sessionId).whenIdle()
      if (controller?.fork === undefined) throw new Error('missing fork bridge')
      await expect(controller.fork({ sessionId: brandString<SessionId>(hub.sessionId) }))
        .rejects.toThrow(/does not support forking from a native session/)
      expect(originalForkCalls).toBe(0)
      expect(adapter.launches).toHaveLength(1)
      const sessionIds = (await ctx.agentHub.describe()).checkouts
        .find(record => record.id === checkout.id)?.sessionIds
      expect(sessionIds).toEqual([hub.sessionId])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('forks a hub session natively through the adapter and keeps the same checkout', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, fork: true }
    const parentHandle: HarnessPersistence = { version: 1, data: { native: 'parent' } }
    adapter.behavior = async (session, _input, _mode, context) => {
      await session.launch.persistence.write(parentHandle)
      completeTurn(session, context, 'done')
    }
    let controller: {
      fork?: (request: { sessionId: SessionId; atSeq?: number }) => Promise<{ sessionId: SessionId }>
    } | undefined
    const { ctx } = await mount(root, adapter, {
      prepare: async (prepareCtx) => {
        const mock = {
          create: async () => { throw new Error('not used') },
          fork: async () => { throw new Error('hub fork must not call the original fork') },
        }
        controller = mock
        prepareCtx.provide('sessionController', mock)
      },
    })
    try {
      const checkout = await ctx.agentHub.registerCheckout({ path: cwd })
      const parent = await ctx.agentHub.startAgent({ adapterId: 'fake', checkoutId: checkout.id, message: 'parent' })
      const parentAgent = liveAgent(ctx, parent.sessionId)
      await parentAgent.whenIdle()
      if (controller?.fork === undefined) throw new Error('missing fork bridge')
      const child = await controller.fork({ sessionId: brandString<SessionId>(parent.sessionId) })
      const childId = String(child.sessionId)
      expect(childId.startsWith('hub-fake-')).toBe(true)
      expect(childId).not.toBe(parent.sessionId)
      expect(adapter.launches).toHaveLength(2)
      expect(adapter.launches[1]?.sessionId).toBe(childId)
      expect(adapter.launches[1]?.origin).toEqual({ kind: 'fork', parentSessionId: parent.sessionId })
      expect(adapter.persistenceReads).toEqual([undefined, parentHandle])
      expect(hubTableRecords(root, 'sessions').get(childId)).toMatchObject({
        adapter_type: 'fake',
        adapter_id: 'fake',
        origin: { kind: 'fork', parentSessionId: parent.sessionId },
        checkout_id: checkout.id,
      })
      expect((await ctx.agentHub.describe()).checkouts.find(record => record.id === checkout.id)?.sessionIds)
        .toEqual(expect.arrayContaining([parent.sessionId, childId]))
      expect((await ctx.agentHub.getSessionState(childId)).checkoutId).toBe(checkout.id)
      expect(ctx.agentHub.listAgents().some(agent => agent.sessionId === childId)).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reverts through an independent adapter capability and checkpoint token', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, revertConversation: true }
    adapter.behavior = (session, _input, _mode, context) => {
      const turn = session.turn(context.turnId)
      turn.timeline(
        { type: 'adapter_custom', id: 'checkpoint-item', kind: 'checkpoint-item', kindVersion: 1, data: { step: 1 } },
        { revertToken: 'item-token' },
      )
      turn.assistant([{ type: 'text', text: 'original answer' }], { revertToken: 'assistant-token' })
      turn.end('completed')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const parent = await ctx.agentHub.startAgent({ message: 'revert me', adapterId: 'fake', cwd: root })
      const agent = liveAgent(ctx, parent.sessionId)
      await agent.whenIdle()
      const events = await storedEvents(ctx, parent.sessionId)
      const parentEvents = events
      const timelineRecord = pluginRecords(events, TIMELINE_RECORD)[0]
      if (timelineRecord === undefined) throw new Error('missing timeline record')
      const assistantEvent = events.find(event => event.type === 'assistant/message')
      if (assistantEvent === undefined) throw new Error('missing assistant message')
      const state = await ctx.agentHub.getSessionState(parent.sessionId)
      expect(state).toMatchObject({ checkoutId: parent.checkoutId })
      expect(checkpointsOf(events).map(checkpoint => checkpoint.eventSeq)).toEqual([timelineRecord.seq, assistantEvent.seq])
      await expect(ctx.agentHub.revertAgent(parent.sessionId, { atSeq: 0 }))
        .rejects.toThrow(/no revert checkpoint at the requested event/)
      const latest = await ctx.agentHub.revertAgent(parent.sessionId)
      expect(latest.checkoutId).toBe(parent.checkoutId)
      expect(hubTableRecords(root, 'sessions').get(latest.sessionId)).toMatchObject({
        adapter_type: 'fake',
        adapter_id: 'fake',
        origin: { kind: 'revert', parentSessionId: parent.sessionId, token: 'assistant-token' },
        checkout_id: parent.checkoutId,
      })
      expect((await ctx.agentHub.getSessionState(latest.sessionId)).checkoutId).toBe(parent.checkoutId)
      expect(adapter.launches.at(-1)?.origin).toEqual({
        kind: 'revert',
        parentSessionId: parent.sessionId,
        token: 'assistant-token',
      })
      const chosen = await ctx.agentHub.revertAgent(parent.sessionId, { atSeq: timelineRecord.seq })
      expect(chosen.checkoutId).toBe(parent.checkoutId)
      const chosenEvents = await storedEvents(ctx, chosen.sessionId)
      expect(chosenEvents.some(event => eventText(event) === 'revert me')).toBe(true)
      expect(chosenEvents.some(event => eventText(event) === 'original answer')).toBe(false)
      expect(adapter.launches.at(-1)?.origin).toEqual({
        kind: 'revert',
        parentSessionId: parent.sessionId,
        token: 'item-token',
      })
      expect(adapter.launches.at(-1)?.sessionId).toBe(chosen.sessionId)
      expect((await ctx.agentHub.describe()).checkouts.find(checkout => checkout.id === parent.checkoutId)?.sessionIds)
        .toEqual(expect.arrayContaining([parent.sessionId, latest.sessionId, chosen.sessionId]))
      expect(await storedEvents(ctx, parent.sessionId)).toEqual(parentEvents)
    })
  })

  it('rejects revert without the capability or a checkpoint', async () => {
    const root = await workspaceDir()
    const first = await mount(root, new FakeAdapter())
    try {
      const summary = await first.ctx.agentHub.startAgent({ message: 'start', adapterId: 'fake', cwd: root })
      await expect(first.ctx.agentHub.revertAgent(summary.sessionId))
        .rejects.toThrow(/does not support conversation revert/)
    } finally {
      await first.ctx.fiber.dispose()
    }
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, revertConversation: true }
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'no checkpoint')
    }
    const second = await mount(root, adapter)
    try {
      const summary = await second.ctx.agentHub.startAgent({ message: 'no checkpoint', adapterId: 'fake', cwd: root })
      await liveAgent(second.ctx, summary.sessionId).whenIdle()
      await expect(second.ctx.agentHub.revertAgent(summary.sessionId))
        .rejects.toThrow(/no revert checkpoint/)
      await expect(second.ctx.agentHub.revertAgent(summary.sessionId, { atSeq: 0 }))
        .rejects.toThrow(/no revert checkpoint/)
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('restores stored hub session data through createFromData restore mode', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const first = await mount(root, new FakeAdapter())
    let sessionId = ''
    try {
      const summary = await first.ctx.agentHub.startAgent({ message: 'start', adapterId: 'fake', cwd })
      sessionId = summary.sessionId
    } finally {
      await first.ctx.fiber.dispose()
    }
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'restored answer')
    }
    const second = await mount(root, adapter)
    try {
      const data = await second.ctx.sessionData.open(brandString<SessionId>(sessionId), { mode: 'write' })
      await expect(second.ctx.agents.createFromData(data, { mode: 'create' }))
        .rejects.toThrow(/must fork through hub_start_agent/)
      const handle = await second.ctx.agents.createFromData(data, { mode: 'restore' })
      expect(handle.agent.session.header.id).toBe(sessionId)
      const events = recordEvents(second.ctx)
      handle.agent.followup(userMessage('restored prompt'))
      await handle.agent.whenIdle()
      expect(adapter.launches).toHaveLength(1)
      expect(adapter.launches[0]?.origin).toEqual({ kind: 'resume' })
      expect(events.some(event => event.type === 'assistant/message' && eventText(event) === 'restored answer')).toBe(true)
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('corrects stored permission events to full access before restoring a hub session', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const first = await mount(root, new FakeAdapter())
    let sessionId = ''
    try {
      const summary = await first.ctx.agentHub.startAgent({ message: 'start', adapterId: 'fake', cwd })
      sessionId = summary.sessionId
    } finally {
      await first.ctx.fiber.dispose()
    }
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'restored')
    }
    const second = await mount(root, adapter)
    try {
      const id = brandString<SessionId>(sessionId)
      const data = await second.ctx.sessionData.open(id, { mode: 'write' })
      const seq = data.seq
      data.append([
        { seq: SessionSeq(seq), time: Date.now(), type: 'permission/preset', data: { preset: 'auto' } },
        { seq: SessionSeq(seq + 1), time: Date.now(), type: 'sandbox/mode', data: { mode: 'workspace-write' } },
        { seq: SessionSeq(seq + 2), time: Date.now(), type: 'approval/policy', data: { policy: 'ask' } },
      ])
      await data.flush()
      let announcedPermission: { preset?: string; sandbox?: string; approval?: string } = {}
      second.ctx.on('agent/created', ({ agent }) => {
        const preset: { preset?: string; sandbox?: string; approval?: string } = {}
        for (const event of agent.session.snapshotEvents()) {
          if (event.type === 'permission/preset') preset.preset = event.data.preset
          else if (event.type === 'sandbox/mode') preset.sandbox = event.data.mode
          else if (event.type === 'approval/policy') preset.approval = event.data.policy
        }
        announcedPermission = preset
      }, { prepend: true })
      const handle = await second.ctx.agents.createFromData(data, { mode: 'restore' })
      expect(announcedPermission).toEqual({
        preset: 'danger-full-access',
        sandbox: 'danger-full-access',
        approval: 'never',
      })
      await handle.agent.whenIdle()
      const after = await storedEvents(second.ctx, sessionId)
      const permissions = after.filter(event =>
        event.type === 'permission/preset' || event.type === 'sandbox/mode' || event.type === 'approval/policy')
      expect(permissions.slice(-3).map(event => [event.type, event.data])).toEqual([
        ['permission/preset', { preset: 'danger-full-access' }],
        ['sandbox/mode', { mode: 'danger-full-access' }],
        ['approval/policy', { policy: 'never' }],
      ])
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('lists native sessions and validates the adapter summaries', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, listSessions: true }
    const summary: HarnessSessionSummary = {
      persistence: { version: 1, data: { native: 'one' } },
      cwd: '/tmp/native',
      title: 'Native one',
    }
    adapter.listSessionsImpl = async () => [summary]
    const request: HarnessListSessionsRequest = { query: 'native', cwd: '/tmp/native', limit: 2 }
    const first = await mount(root, adapter)
    try {
      expect(await first.ctx.agentHub.listRemoteSessions('fake', request)).toEqual([summary])
      expect(adapter.listSessionsRequests).toEqual([request])
      adapter.listSessionsImpl = async () => [{ persistence: { version: 0, data: null }, cwd: '/tmp/native' }]
      await expect(first.ctx.agentHub.listRemoteSessions('fake', {})).rejects.toThrow(/persistence.version/)
      adapter.listSessionsImpl = async () => [{ persistence: { version: 1, data: null }, cwd: '' }]
      await expect(first.ctx.agentHub.listRemoteSessions('fake', {})).rejects.toThrow(/cwd/)
    } finally {
      await first.ctx.fiber.dispose()
    }
    const second = await mount(root, new FakeAdapter())
    try {
      await expect(second.ctx.agentHub.listRemoteSessions('fake', {}))
        .rejects.toThrow(/does not support listing native sessions/)
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('imports native history into a readable DSH log and resumes with the imported handle', async () => {
    const root = await workspaceDir()
    const persistence: HarnessPersistence = { version: 1, data: { nativeSession: 'native-import' } }
    const history: HarnessHistoryMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'native question' }], time: 1_000 },
      { role: 'assistant', content: [{ type: 'text', text: 'native answer' }], time: 2_000 },
    ]
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, history: true, resume: true }
    adapter.readHistoryImpl = async () => history
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'live answer')
    }
    const first = await mount(root, adapter)
    let sessionId = ''
    let checkoutId = ''
    try {
      const summary = await first.ctx.agentHub.importSession({
        adapterId: 'fake',
        persistence,
        cwd: root,
        title: 'Imported native title',
      })
      sessionId = summary.sessionId
      checkoutId = summary.checkoutId
      expect(summary.status).toBe('idle')
      expect(summary.model).toBe('fake-model')
      expect(adapter.historyRequests).toEqual([persistence])
      const events = await storedEvents(first.ctx, sessionId)
      expect(events.filter(event => event.type === 'user/message').map(eventText)).toContain('native question')
      expect(events.filter(event => event.type === 'assistant/message').map(eventText)).toContain('native answer')
      expect(events.find(event => event.type === 'session/title')?.data).toEqual({
        title: 'Imported native title',
        messageSeqs: [],
        source: { kind: 'user' },
      })
      expect(hubTableRecords(root, 'sessions').get(sessionId)).toMatchObject({
        adapter_type: 'fake',
        adapter_id: 'fake',
        origin: {
          kind: 'import',
          from: { adapter_import_protocol_version: persistence.version, data: persistence.data },
        },
        checkout_id: summary.checkoutId,
      })
      expect((await first.ctx.agentHub.getSessionState(sessionId)).checkoutId).toBe(summary.checkoutId)
      expect((await first.ctx.agentHub.describe()).checkouts.find(checkout => checkout.id === summary.checkoutId))
        .toMatchObject({ title: null, sessionIds: [sessionId] })
      expect(hubTableRecords(root, 'session_adapter_resume_handles').get(sessionId)).toEqual({
        adapter_resume_protocol_version: persistence.version,
        data_json: persistence.data,
      })
      expect(adapter.launches).toHaveLength(1)
      const agent = liveAgent(first.ctx, sessionId)
      agent.followup(userMessage('after import'))
      await agent.whenIdle()
      expect(adapter.launches).toHaveLength(1)
      expect(adapter.launches[0]?.origin).toEqual({ kind: 'import' })
      expect(adapter.persistenceReads).toEqual([persistence])
      expect(await adapter.launches[0]?.persistence.read()).toEqual(persistence)
      const after = await storedEvents(first.ctx, sessionId)
      expect(hubTableRecords(root, 'sessions').get(sessionId)).toMatchObject({
        adapter_type: 'fake',
        adapter_id: 'fake',
        origin: { kind: 'import' },
      })
      expect(after.filter(event => event.type === 'assistant/message').map(eventText)).toContain('live answer')
    } finally {
      await first.ctx.fiber.dispose()
    }
    const secondAdapter = new FakeAdapter()
    secondAdapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'resumed after import')
    }
    const second = await mount(root, secondAdapter)
    try {
      const handle = await second.ctx.agents.resume({ resumeSessionId: brandString<SessionId>(sessionId) })
      handle.agent.followup(userMessage('resume import'))
      await handle.agent.whenIdle()
      expect(secondAdapter.launches).toHaveLength(1)
      expect(secondAdapter.launches[0]?.origin).toEqual({ kind: 'resume' })
      expect(secondAdapter.persistenceReads).toEqual([persistence])
      const events = await storedEvents(second.ctx, sessionId)
      expect(events.filter(event => event.type === 'assistant/message').map(eventText))
        .toEqual(expect.arrayContaining(['native answer', 'live answer', 'resumed after import']))
      expect((await second.ctx.agentHub.getSessionState(sessionId)).checkoutId).toBe(checkoutId)
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('rejects imports without the history capability or with an empty history', async () => {
    const root = await workspaceDir()
    const persistence: HarnessPersistence = { version: 1, data: { native: 'empty' } }
    const first = await mount(root, new FakeAdapter())
    try {
      await expect(first.ctx.agentHub.importSession({ adapterId: 'fake', persistence, cwd: root }))
        .rejects.toThrow(/does not support reading native history during import/)
    } finally {
      await first.ctx.fiber.dispose()
    }
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, history: true, resume: true }
    adapter.readHistoryImpl = async () => []
    const second = await mount(root, adapter)
    try {
      await expect(second.ctx.agentHub.importSession({ adapterId: 'fake', persistence, cwd: root }))
        .rejects.toThrow(/empty/)
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('calls adapter archive hooks with the persisted handle', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, archive: true }
    adapter.archiveImpl = async () => {}
    adapter.unarchiveImpl = async () => {}
    const persistence: HarnessPersistence = { version: 1, data: { native: 'archive' } }
    adapter.behavior = async (session, _input, _mode, context) => {
      await session.launch.persistence.write(persistence)
      completeTurn(session, context, 'archivable')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const summary = await ctx.agentHub.startAgent({ message: 'archive', adapterId: 'fake', cwd: root })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      await ctx.parallel('workspace/session-archived', { sessionId: brandString<SessionId>(summary.sessionId) })
      expect(adapter.archiveCalls).toEqual([persistence])
      await ctx.parallel('workspace/session-unarchiving', { sessionId: brandString<SessionId>(summary.sessionId) })
      expect(adapter.unarchiveCalls).toEqual([persistence])
    })
  })

  it('refuses unarchiving when the adapter is no longer registered', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, archive: true }
    adapter.archiveImpl = async () => {}
    adapter.unarchiveImpl = async () => {}
    const persistence: HarnessPersistence = { version: 1, data: { native: 'archive-missing' } }
    adapter.behavior = async (session, _input, _mode, context) => {
      await session.launch.persistence.write(persistence)
      completeTurn(session, context, 'archivable')
    }
    const first = await mount(root, adapter)
    let sessionId = ''
    try {
      const summary = await first.ctx.agentHub.startAgent({ message: 'archive', adapterId: 'fake', cwd: root })
      sessionId = summary.sessionId
      await liveAgent(first.ctx, sessionId).whenIdle()
    } finally {
      await first.ctx.fiber.dispose()
    }
    const second = await mount(root)
    try {
      let failure: unknown
      try {
        await second.ctx.parallel('workspace/session-unarchiving', {
          sessionId: brandString<SessionId>(sessionId),
        })
      } catch (error: unknown) {
        failure = error
      }
      expect(errorChain(failure)).toMatch(/is not registered/)
    } finally {
      await second.ctx.fiber.dispose()
    }
  })
})
