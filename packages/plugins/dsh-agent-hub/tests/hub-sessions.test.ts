/** Hub 测试：agent hub 会话生命周期。 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveRevertBoundary } from '../src/host/revert.ts'
import {
  withCtx,
  FakeAdapter,
  SessionSeq,
  brandString,
  cleanupRoots,
  completeTurn,
  errorChain,
  eventText,
  hubTableRecords,
  inputText,
  liveAgent,
  mount,
  nextTick,
  pluginRecords,
  provideSessionController,
  recordEvents,
  storedEvents,
  userMessage,
  waitFor,
  workspaceDir,
  type HarnessHistoryMessage,
  type HarnessListSessionsRequest,
  type HarnessPersistence,
  type HarnessSessionSummary,
  type SessionId,
} from './support/hub-harness.ts'
import { createCheckoutFixture } from './support/hub-harness.ts'

afterEach(cleanupRoots)

describe('agent hub: agent hub 会话生命周期', () => {
  it('ignores an empty wake during maintenance for a later injected message', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const { ctx } = await mount(root, adapter)
    try {
      const checkout = await createCheckoutFixture(ctx, { path: cwd })
      const summary = await ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'checkout', checkoutId: checkout.id },
      })
      const agent = liveAgent(ctx, summary.sessionId)
      await agent.whenIdle()
      const turnCount = agent.session
        .snapshotEvents()
        .filter((event) => event.type === 'turn/start').length
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const maintenance = agent.runMaintenance(async () => {
        started.resolve()
        await release.promise
      })
      await started.promise
      agent.wake()
      agent.inject(userMessage('context'))
      release.resolve()
      await maintenance
      await nextTick()
      expect(agent.status).toBe('idle')
      expect(
        agent.session.snapshotEvents().filter((event) => event.type === 'turn/start'),
      ).toHaveLength(turnCount)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('exposes adapter type metadata from SQLite for timeline renderer lookup', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter('fake-id', 'fake-type')
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const summary = await ctx.agentHub.startAgent({
        message: 'metadata',
        runtime: { kind: 'adapter', adapterId: 'fake-id' },
        target: { kind: 'new-checkout', cwd: root },
      })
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
    adapter.capabilities = { ...adapter.capabilities, fork: true, describeCatalog: true }
    adapter.providerOptionsSchema = {
      type: 'object',
      additionalProperties: false,
      properties: { fast: { type: 'boolean' } },
    }
    adapter.describeCatalogImpl = async (request) => ({
      config: {
        model: 'fake-model',
        reasoningEffort: 'low',
        providerOptions: request.config.providerOptions ?? {},
      },
      catalog: {
        models: adapter.models,
        modes: adapter.modes,
        providerOptionsSchema: adapter.providerOptionsSchema,
      },
      commands: [],
      skills: [],
    })
    adapter.models = [
      {
        id: 'fake-model',
        reasoningEfforts: [{ id: 'low' }, { id: 'high' }],
        defaultReasoningEffort: 'low',
      },
      { id: 'other-model', reasoningEfforts: [], defaultReasoningEffort: null },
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
      const parent = await ctx.agentHub.startAgent({
        message: 'parent prompt',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      const parentAgent = liveAgent(ctx, parent.sessionId)
      await parentAgent.whenIdle()
      parentAgent.followup(userMessage('second prompt'))
      await parentAgent.whenIdle()
      const parentEvents = await storedEvents(ctx, parent.sessionId)
      const launchesBeforeInvalidFork = adapter.launches.length
      await expect(
        ctx.agentHub.startAgent({
          runtime: { kind: 'adapter', adapterId: 'fake' },
          fork: true,
          callerSessionId: parent.sessionId,
          message: 'bad fork options',
          config: { mode: null, providerOptions: { missing: true } },
        }),
      ).rejects.toThrow(/providerOptions\.missing/)
      expect(adapter.launches).toHaveLength(launchesBeforeInvalidFork)
      const child = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        fork: true,
        callerSessionId: parent.sessionId,
        createdBy: parent.sessionId,
        model: 'other-model',
        message: 'child prompt',
      })
      expect(child.sessionId).not.toBe(parent.sessionId)
      expect(child.checkoutId).toBe(parent.checkoutId)
      const childAgent = liveAgent(ctx, child.sessionId)
      expect(childAgent.model.current()).toEqual({
        provider: 'agent-hub:fake',
        model: 'other-model',
      })
      await childAgent.whenIdle()
      expect(adapter.launches).toHaveLength(2)
      expect(adapter.launches[1]?.origin).toEqual({
        kind: 'fork',
        parentSessionId: parent.sessionId,
      })
      expect(adapter.launches[1]?.model).toBe('other-model')
      expect(adapter.persistenceReads).toEqual([null, parentHandle])
      expect(await adapter.launches[1]?.persistence.read()).toEqual(childHandle)
      const childEvents = await storedEvents(ctx, child.sessionId)
      for (const expected of [
        'parent prompt',
        'parent answer:parent prompt',
        'second prompt',
        'parent answer:second prompt',
        'child prompt',
        'child answer',
      ]) {
        expect(childEvents.some((event) => eventText(event) === expected)).toBe(true)
      }
      expect(hubTableRecords(root, 'sessions').get(child.sessionId)).toMatchObject({
        adapter_type: 'fake',
        adapter_id: 'fake',
        origin: { kind: 'fork', parentSessionId: parent.sessionId },
        checkout_id: parent.checkoutId,
      })
      expect((await ctx.agentHub.getSessionState(child.sessionId)).checkoutId).toBe(
        parent.checkoutId,
      )
      expect(
        (await ctx.agentHub.describe()).checkouts.find(
          (checkout) => checkout.id === parent.checkoutId,
        )?.sessionIds,
      ).toEqual(expect.arrayContaining([parent.sessionId, child.sessionId]))
      expect(hubTableRecords(root, 'session_adapter_resume_handles').get(child.sessionId)).toEqual({
        adapter_resume_protocol_version: childHandle.version,
        data_json: childHandle.data,
      })
      expect(await storedEvents(ctx, parent.sessionId)).toEqual(parentEvents)
      expect(ctx.agentHub.listRelations().births).toEqual([
        expect.objectContaining({
          childSessionId: child.sessionId,
          creatorSessionId: parent.sessionId,
        }),
      ])
      expect(ctx.agentHub.listRelations().dependencies).toEqual([])
      expect(
        ctx.agentHub.listAgents().find((agent) => agent.sessionId === child.sessionId)?.checkoutId,
      ).toBe(parent.checkoutId)
    })
  })

  it('does not persist the parent resume handle as a forked child handle when the adapter writes none', async () => {
    const root = await workspaceDir()
    const parentHandle: HarnessPersistence = { version: 1, data: { native: 'parent-only' } }
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, fork: true }
    adapter.behavior = async (session, _input, _mode, context) => {
      if (session.launch.origin.kind === 'create')
        await session.launch.persistence.write(parentHandle)
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const parent = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'parent',
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, parent.sessionId).whenIdle()
      const child = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        fork: true,
        callerSessionId: parent.sessionId,
        message: 'child',
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, child.sessionId).whenIdle()
      expect(adapter.persistenceReads).toEqual([null, parentHandle])
      const handles = hubTableRecords(root, 'session_adapter_resume_handles')
      expect(handles.has(child.sessionId)).toBe(false)
      expect(handles.get(parent.sessionId)).toMatchObject({ data_json: parentHandle.data })
    })
  })

  it('rejects fork without the capability, a calling session, or the source adapter', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const parent = await ctx.agentHub.startAgent({
        message: 'parent',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, parent.sessionId).whenIdle()
      await expect(
        ctx.agentHub.startAgent({
          runtime: { kind: 'adapter', adapterId: 'fake' },
          fork: true,
          callerSessionId: parent.sessionId,
          message: 'fork',
        }),
      ).rejects.toThrow(/does not support forking from a native session/)
      await expect(
        ctx.agentHub.startAgent({
          runtime: { kind: 'adapter', adapterId: 'fake' },
          fork: true,
          message: 'fork',
        }),
      ).rejects.toThrow(/fork requires a calling Hub Session/)
      await expect(
        ctx.agentHub.startAgent({
          runtime: { kind: 'adapter', adapterId: 'fake' },
          fork: true,
          callerSessionId: parent.sessionId,
          message: ' ',
        }),
      ).rejects.toThrow(/message must not be empty/)
      const other = new FakeAdapter('other')
      other.capabilities = { ...other.capabilities, fork: true }
      await ctx.agentHub.registerAdapter(other)
      await expect(
        ctx.agentHub.startAgent({
          runtime: { kind: 'adapter', adapterId: 'other' },
          fork: true,
          callerSessionId: parent.sessionId,
          message: 'fork',
        }),
      ).rejects.toThrow(/source harness adapter/)
    })
  })

  it('binds native forks of ordinary sessions to the source checkout', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    let forkCalls = 0
    let controller:
      | {
          create: (request: {
            sessionId?: SessionId
            cwd?: string
            workspaceId?: string
          }) => Promise<{ sessionId: SessionId }>
          fork?: (request: { sessionId: SessionId }) => Promise<{ sessionId: SessionId }>
        }
      | undefined
    const { ctx } = await mount(root, undefined, {
      prepare: async (prepareCtx) => {
        const mock = provideSessionController(prepareCtx, {
          workspacePaths: { 'workspace-default': cwd },
          requireSessionId: true,
          fork: async (request) => {
            forkCalls += 1
            const source = prepareCtx.sessions.get(request.sessionId)
            if (source === undefined) throw new Error('fork source is missing')
            const childId = brandString<SessionId>('session-forked-' + String(forkCalls))
            const handle = await prepareCtx.agents.create({
              sessionId: childId,
              meta: { cwd: source.header.cwd ?? cwd },
            })
            return { sessionId: handle.agent.session.header.id }
          },
        })
        controller = mock
      },
    })
    try {
      const checkout = await createCheckoutFixture(ctx, { path: cwd })
      const native = await ctx.agentHub.beginDraftSession({
        kind: 'existing-checkout',
        checkoutId: checkout.id,
      })
      const nativeAgent = ctx.agents.get(brandString<SessionId>(native.sessionId))
      if (nativeAgent === undefined) throw new Error('missing native draft')
      nativeAgent.followup(userMessage('commit draft'))
      await nativeAgent.whenIdle()
      await waitFor(
        () => hubTableRecords(root, 'sessions').has(native.sessionId),
        'native draft commit',
      )
      if (controller?.fork === undefined) throw new Error('missing fork bridge')
      const forked = await controller.fork({ sessionId: brandString<SessionId>(native.sessionId) })
      expect(forkCalls).toBe(1)
      expect(String(forked.sessionId)).not.toBe(native.sessionId)
      expect(
        (await ctx.agentHub.describe()).checkouts.find((record) => record.id === checkout.id)
          ?.sessionIds,
      ).toEqual(expect.arrayContaining([native.sessionId, String(forked.sessionId)]))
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
    let controller:
      | {
          fork?: (request: {
            sessionId: SessionId
            atSeq?: number
          }) => Promise<{ sessionId: SessionId }>
        }
      | undefined
    const { ctx } = await mount(root, adapter, {
      prepare: async (prepareCtx) => {
        const mock = provideSessionController(prepareCtx, {
          fork: async () => {
            originalForkCalls += 1
            throw new Error('original fork should not be called for hub sessions')
          },
        })
        controller = mock
      },
    })
    try {
      const checkout = await createCheckoutFixture(ctx, { path: cwd })
      const hub = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'checkout', checkoutId: checkout.id },
        message: 'parent',
      })
      await liveAgent(ctx, hub.sessionId).whenIdle()
      if (controller?.fork === undefined) throw new Error('missing fork bridge')
      await expect(
        controller.fork({ sessionId: brandString<SessionId>(hub.sessionId) }),
      ).rejects.toThrow(/does not support forking from a native session/)
      expect(originalForkCalls).toBe(0)
      expect(adapter.launches).toHaveLength(1)
      const sessionIds = (await ctx.agentHub.describe()).checkouts.find(
        (record) => record.id === checkout.id,
      )?.sessionIds
      expect(sessionIds).toEqual([checkout.firstSessionId, hub.sessionId])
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
    let controller:
      | {
          fork?: (request: {
            sessionId: SessionId
            atSeq?: number
          }) => Promise<{ sessionId: SessionId }>
        }
      | undefined
    const { ctx } = await mount(root, adapter, {
      prepare: async (prepareCtx) => {
        const mock = provideSessionController(prepareCtx, {
          fork: async () => {
            throw new Error('hub fork must not call the original fork')
          },
        })
        controller = mock
      },
    })
    try {
      const checkout = await createCheckoutFixture(ctx, { path: cwd })
      const parent = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'checkout', checkoutId: checkout.id },
        message: 'parent',
      })
      const parentAgent = liveAgent(ctx, parent.sessionId)
      await parentAgent.whenIdle()
      if (controller?.fork === undefined) throw new Error('missing fork bridge')
      const child = await controller.fork({ sessionId: brandString<SessionId>(parent.sessionId) })
      const childId = String(child.sessionId)
      expect(childId.startsWith('hub-fake-')).toBe(true)
      expect(childId).not.toBe(parent.sessionId)
      expect(adapter.launches).toHaveLength(2)
      expect(adapter.launches[1]?.sessionId).toBe(childId)
      expect(adapter.launches[1]?.origin).toEqual({
        kind: 'fork',
        parentSessionId: parent.sessionId,
      })
      expect(adapter.persistenceReads).toEqual([null, parentHandle])
      expect(hubTableRecords(root, 'sessions').get(childId)).toMatchObject({
        adapter_type: 'fake',
        adapter_id: 'fake',
        origin: { kind: 'fork', parentSessionId: parent.sessionId },
        checkout_id: checkout.id,
      })
      expect(
        (await ctx.agentHub.describe()).checkouts.find((record) => record.id === checkout.id)
          ?.sessionIds,
      ).toEqual(expect.arrayContaining([parent.sessionId, childId]))
      expect((await ctx.agentHub.getSessionState(childId)).checkoutId).toBe(checkout.id)
      expect(ctx.agentHub.listAgents().some((agent) => agent.sessionId === childId)).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reverts multi-turn and multi-step sessions while preserving boundaries, live/cold ids and inherited config', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, revertConversation: true, configure: true }
    adapter.modes = [{ id: 'plan', name: 'Plan' }]
    adapter.providerOptionsSchema = {
      type: 'object',
      additionalProperties: false,
      properties: { fast: { type: 'boolean' } },
    }
    adapter.behavior = (session, input, _mode, context) => {
      const textInput = inputText(input)
      const turn = session.turn(context.turnId)
      if (textInput.includes('single')) {
        turn.assistant([{ type: 'text', text: 'single answer' }], { revertToken: 'single-token' })
      } else if (textInput.includes('multi')) {
        turn.assistant([{ type: 'text', text: 'first step' }], { revertToken: 'step-token' })
        turn.assistant([{ type: 'text', text: 'second step' }])
      } else if (textInput.includes('second message')) {
        turn.assistant([{ type: 'text', text: 'second answer' }], { revertToken: 'second-token' })
      } else {
        turn.timeline({
          type: 'adapter_custom',
          id: 'checkpoint-item',
          kind: 'checkpoint-item',
          kindVersion: 1,
          data: { step: 1 },
        })
        turn.assistant([{ type: 'text', text: 'original answer' }], {
          revertToken: 'assistant-token',
        })
      }
      turn.end('completed')
    }
    let parentSessionId = ''
    let parentFirstUserId = ''
    let parentExpectedIds: string[] = []
    await withCtx(await mount(root, adapter), async (ctx) => {
      const parent = await ctx.agentHub.startAgent({
        message: 'revert me',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      parentSessionId = parent.sessionId
      const agent = liveAgent(ctx, parent.sessionId)
      await agent.whenIdle()
      agent.followup(userMessage('second message'))
      await agent.whenIdle()
      const events = await storedEvents(ctx, parent.sessionId)
      const firstUser = events.find(
        (event) => event.type === 'user/message' && eventText(event) === 'revert me',
      )
      const secondUser = events.find(
        (event) => event.type === 'user/message' && eventText(event) === 'second message',
      )
      const firstAssistant = events.find(
        (event) => event.type === 'assistant/message' && eventText(event) === 'original answer',
      )
      const secondAssistant = events.find(
        (event) => event.type === 'assistant/message' && eventText(event) === 'second answer',
      )
      if (
        firstUser?.type !== 'user/message' ||
        secondUser?.type !== 'user/message' ||
        firstAssistant?.type !== 'assistant/message' ||
        secondAssistant?.type !== 'assistant/message'
      ) {
        throw new Error('missing test messages')
      }
      const firstUserId = String(firstUser.data.id)
      const secondUserId = String(secondUser.data.id)
      const firstAssistantId = String(firstAssistant.data.message.id)
      const secondAssistantId = String(secondAssistant.data.message.id)
      parentFirstUserId = firstUserId
      parentExpectedIds = [firstAssistantId, secondUserId, secondAssistantId]
      expect(pluginRecords(events, 'plugin:agent-hub/checkpoint')).toEqual([])
      const points = [...hubTableRecords(root, 'session_revert_points').values()]
      expect(points).toHaveLength(3)
      expect(points).toEqual(
        expect.arrayContaining([
          {
            sessionId: parent.sessionId,
            messageId: firstAssistantId,
            restoreToken: 'assistant-token',
          },
          { sessionId: parent.sessionId, messageId: secondUserId, restoreToken: 'assistant-token' },
          {
            sessionId: parent.sessionId,
            messageId: secondAssistantId,
            restoreToken: 'second-token',
          },
        ]),
      )
      expect(
        points.some(
          (point) =>
            typeof point === 'object' &&
            point !== null &&
            Reflect.get(point, 'messageId') === firstUserId,
        ),
      ).toBe(false)
      await expect(
        ctx.agentHub.revertAgent(parent.sessionId, { messageId: firstUserId }),
      ).rejects.toThrow(/no revert point/)
      await expect(
        ctx.agentHub.revertAgent(parent.sessionId, { messageId: 'missing-message' }),
      ).rejects.toThrow(/no revert point/)

      const openSpy = vi.spyOn(ctx.sessionData, 'open')
      const live = await ctx.agentHub.getSessionState(parent.sessionId)
      expect(openSpy).not.toHaveBeenCalled()
      openSpy.mockRestore()
      expect(live.revertableMessageIds).toHaveLength(3)
      expect(live.revertableMessageIds).toEqual(
        expect.arrayContaining([firstAssistantId, secondUserId, secondAssistantId]),
      )
      expect(live.revertableMessageIds).not.toContain(firstUserId)

      await ctx.agentHub.configureSession({
        sessionId: parent.sessionId,
        title: '保留标题',
        mode: 'plan',
        providerOptions: { fast: true },
      })
      const parentAfterConfig = await storedEvents(ctx, parent.sessionId)

      const atAssistant = await ctx.agentHub.revertAgent(parent.sessionId, {
        messageId: firstAssistantId,
      })
      expect(atAssistant.checkoutId).toBe(parent.checkoutId)
      expect(hubTableRecords(root, 'sessions').get(atAssistant.sessionId)).toMatchObject({
        adapter_type: 'fake',
        adapter_id: 'fake',
        origin: { kind: 'revert', parentSessionId: parent.sessionId, token: 'assistant-token' },
        checkout_id: parent.checkoutId,
      })
      expect(adapter.launches.at(-1)?.origin).toEqual({
        kind: 'revert',
        parentSessionId: parent.sessionId,
        token: 'assistant-token',
      })
      expect(adapter.launches.at(-1)?.config).toMatchObject({
        mode: 'plan',
        providerOptions: { fast: true },
      })
      expect(hubTableRecords(root, 'session_adapter_configs').get(atAssistant.sessionId)).toEqual({
        permission_mode: 'plan',
        options_json: { fast: true },
      })
      expect((await ctx.agentHub.getSessionState(atAssistant.sessionId)).config).toMatchObject({
        mode: 'plan',
        providerOptions: { fast: true },
      })
      const atAssistantEvents = await storedEvents(ctx, atAssistant.sessionId)
      expect(atAssistantEvents.some((event) => eventText(event) === 'revert me')).toBe(true)
      expect(atAssistantEvents.some((event) => eventText(event) === 'original answer')).toBe(true)
      expect(atAssistantEvents.some((event) => eventText(event) === 'second message')).toBe(false)
      expect(atAssistantEvents.some((event) => eventText(event) === 'second answer')).toBe(false)
      const titleEvent = atAssistantEvents.findLast((event) => event.type === 'session/title')
      expect(titleEvent?.type === 'session/title' ? titleEvent.data.title : undefined).toBe(
        '保留标题',
      )
      expect(
        [...hubTableRecords(root, 'session_revert_points').values()].filter(
          (point) =>
            typeof point === 'object' &&
            point !== null &&
            Reflect.get(point, 'sessionId') === atAssistant.sessionId,
        ),
      ).toEqual([
        {
          sessionId: atAssistant.sessionId,
          messageId: firstAssistantId,
          restoreToken: 'assistant-token',
        },
      ])

      const atUser = await ctx.agentHub.revertAgent(parent.sessionId, { messageId: secondUserId })
      expect(atUser.checkoutId).toBe(parent.checkoutId)
      expect(adapter.launches.at(-1)?.origin).toEqual({
        kind: 'revert',
        parentSessionId: parent.sessionId,
        token: 'assistant-token',
      })
      const atUserEvents = await storedEvents(ctx, atUser.sessionId)
      expect(atUserEvents.some((event) => eventText(event) === 'original answer')).toBe(true)
      expect(atUserEvents.some((event) => eventText(event) === 'second message')).toBe(false)
      expect(atUserEvents.some((event) => eventText(event) === 'second answer')).toBe(false)

      const atSecondAssistant = await ctx.agentHub.revertAgent(parent.sessionId, {
        messageId: secondAssistantId,
      })
      expect(atSecondAssistant.checkoutId).toBe(parent.checkoutId)
      expect(adapter.launches.at(-1)?.origin).toEqual({
        kind: 'revert',
        parentSessionId: parent.sessionId,
        token: 'second-token',
      })
      const atSecondAssistantEvents = await storedEvents(ctx, atSecondAssistant.sessionId)
      expect(atSecondAssistantEvents.some((event) => eventText(event) === 'second message')).toBe(
        true,
      )
      expect(atSecondAssistantEvents.some((event) => eventText(event) === 'second answer')).toBe(
        true,
      )
      expect(
        (await ctx.agentHub.describe()).checkouts.find(
          (checkout) => checkout.id === parent.checkoutId,
        )?.sessionIds,
      ).toEqual(
        expect.arrayContaining([
          parent.sessionId,
          atAssistant.sessionId,
          atUser.sessionId,
          atSecondAssistant.sessionId,
        ]),
      )
      expect(await storedEvents(ctx, parent.sessionId)).toEqual(parentAfterConfig)

      const single = await ctx.agentHub.startAgent({
        message: 'single',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, single.sessionId).whenIdle()
      const singleEvents = await storedEvents(ctx, single.sessionId)
      const singleAssistant = singleEvents.find(
        (event) => event.type === 'assistant/message' && eventText(event) === 'single answer',
      )
      if (singleAssistant?.type !== 'assistant/message')
        throw new Error('missing assistant message')
      const singleChild = await ctx.agentHub.revertAgent(single.sessionId, {
        messageId: String(singleAssistant.data.message.id),
      })
      const singleChildEvents = await storedEvents(ctx, singleChild.sessionId)
      const turnEnds = singleChildEvents.filter((event) => event.type === 'turn/end')
      expect(turnEnds).toHaveLength(1)
      expect(turnEnds[0]!.data).toEqual({ turn: 1, reason: { kind: 'completed' } })
      expect(singleChildEvents.filter((event) => event.type === 'step/end')).toHaveLength(1)
      expect(
        singleChildEvents.some(
          (event) => event.type === 'turn/end' && event.data.reason.kind === 'forked',
        ),
      ).toBe(false)

      const multi = await ctx.agentHub.startAgent({
        message: 'multi',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, multi.sessionId).whenIdle()
      const multiEvents = await storedEvents(ctx, multi.sessionId)
      const firstStep = multiEvents.find(
        (event) => event.type === 'assistant/message' && eventText(event) === 'first step',
      )
      if (firstStep?.type !== 'assistant/message')
        throw new Error('missing first assistant message')
      const multiChild = await ctx.agentHub.revertAgent(multi.sessionId, {
        messageId: String(firstStep.data.message.id),
      })
      const multiChildEvents = await storedEvents(ctx, multiChild.sessionId)
      expect(multiChildEvents.some((event) => eventText(event) === 'first step')).toBe(true)
      expect(multiChildEvents.some((event) => eventText(event) === 'second step')).toBe(false)
      const multiEnds = multiChildEvents.filter((event) => event.type === 'turn/end')
      expect(multiEnds).toHaveLength(1)
      expect(multiEnds[0]!.data.reason).toEqual({ kind: 'forked' })
      expect(adapter.launches.at(-1)?.origin).toEqual({
        kind: 'revert',
        parentSessionId: multi.sessionId,
        token: 'step-token',
      })
    })
    const second = await mount(root, new FakeAdapter())
    try {
      const cold = await second.ctx.agentHub.getSessionState(parentSessionId)
      expect(cold.status).toBe('cold')
      expect(cold.revertableMessageIds).toHaveLength(3)
      expect(cold.revertableMessageIds).toEqual(expect.arrayContaining(parentExpectedIds))
      expect(cold.revertableMessageIds).not.toContain(parentFirstUserId)
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('rejects revert without capability or points and ignores mid-turn steer messages', async () => {
    const root = await workspaceDir()
    const firstAdapter = new FakeAdapter()
    firstAdapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const first = await mount(root, firstAdapter)
    try {
      const summary = await first.ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(first.ctx, summary.sessionId).whenIdle()
      await expect(
        first.ctx.agentHub.revertAgent(summary.sessionId, { messageId: 'missing' }),
      ).rejects.toThrow(/does not support conversation revert/)
    } finally {
      await first.ctx.fiber.dispose()
    }
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, revertConversation: true }
    let endTurn: (() => void) | undefined
    adapter.behavior = (session, input, mode, context) => {
      if (mode === 'steer') return
      if (inputText(input).includes('no token')) {
        completeTurn(session, context, 'no token')
        return
      }
      const turn = session.turn(context.turnId)
      turn.assistant([{ type: 'text', text: 'partial' }], { revertToken: 'assistant-token' })
      endTurn = () => {
        turn.end('completed')
      }
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const noToken = await ctx.agentHub.startAgent({
        message: 'no token',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, noToken.sessionId).whenIdle()
      const noTokenEvents = await storedEvents(ctx, noToken.sessionId)
      const user = noTokenEvents.find(
        (event) => event.type === 'user/message' && eventText(event) === 'no token',
      )
      const assistant = noTokenEvents.find(
        (event) => event.type === 'assistant/message' && eventText(event) === 'no token',
      )
      if (user?.type !== 'user/message' || assistant?.type !== 'assistant/message')
        throw new Error('missing messages')
      expect(hubTableRecords(root, 'session_revert_points').size).toBe(0)
      await expect(
        ctx.agentHub.revertAgent(noToken.sessionId, { messageId: String(user.data.id) }),
      ).rejects.toThrow(/no revert point/)
      await expect(
        ctx.agentHub.revertAgent(noToken.sessionId, {
          messageId: String(assistant.data.message.id),
        }),
      ).rejects.toThrow(/no revert point/)

      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({
        message: 'run',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      const agent = liveAgent(ctx, summary.sessionId)
      await waitFor(
        () =>
          events.some(
            (event) => event.type === 'assistant/message' && eventText(event) === 'partial',
          ),
        'assistant message',
      )
      agent.steer(userMessage('mid steer'))
      await waitFor(
        () =>
          adapter.sessions
            .at(-1)!
            .sent.some(
              (sent) => sent.mode === 'steer' && inputText(sent.input).includes('mid steer'),
            ),
        'steer delivery',
      )
      await waitFor(
        () =>
          events.some((event) => event.type === 'user/message' && eventText(event) === 'mid steer'),
        'steer append',
      )
      await ctx.agentHub.getSessionState(summary.sessionId)
      const beforeEnd = await storedEvents(ctx, summary.sessionId)
      const partial = beforeEnd.find(
        (event) => event.type === 'assistant/message' && eventText(event) === 'partial',
      )
      const steer = beforeEnd.find(
        (event) => event.type === 'user/message' && eventText(event) === 'mid steer',
      )
      if (partial?.type !== 'assistant/message' || steer?.type !== 'user/message')
        throw new Error('missing test messages')
      const assistantId = String(partial.data.message.id)
      const steerId = String(steer.data.id)
      const points = [...hubTableRecords(root, 'session_revert_points').values()].filter(
        (point) =>
          typeof point === 'object' &&
          point !== null &&
          Reflect.get(point, 'sessionId') === summary.sessionId,
      )
      expect(points).toEqual([
        { sessionId: summary.sessionId, messageId: assistantId, restoreToken: 'assistant-token' },
      ])
      expect(
        points.some(
          (point) =>
            typeof point === 'object' &&
            point !== null &&
            Reflect.get(point, 'messageId') === steerId,
        ),
      ).toBe(false)
      expect(() => resolveRevertBoundary(beforeEnd, steerId)).toThrow(/not in the first step/)
      endTurn?.()
      await agent.whenIdle()
      await expect(
        ctx.agentHub.revertAgent(summary.sessionId, { messageId: steerId }),
      ).rejects.toThrow(/no revert point/)
    })
  })

  it('rejects createFromData and restores stored hub session data through resume', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const first = await mount(root, new FakeAdapter())
    let sessionId = ''
    try {
      const summary = await first.ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd },
      })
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
      const rejected = await second.ctx.sessionData.open(brandString<SessionId>(sessionId), {
        mode: 'write',
      })
      await expect(second.ctx.agents.createFromData(rejected)).rejects.toThrow(
        /must fork through hub_start_agent/,
      )
      // 拒绝交接时必须关闭 data，原句柄不能再写入。
      rejected.append([
        {
          seq: SessionSeq(999),
          time: Date.now(),
          type: 'session/title',
          data: { title: 'closed', messageSeqs: [], source: { kind: 'user' } },
        },
      ])
      await expect(rejected.flush()).rejects.toThrow()
      const handle = await second.ctx.agents.resume({
        resumeSessionId: brandString<SessionId>(sessionId),
      })
      expect(handle.agent.session.header.id).toBe(sessionId)
      const events = recordEvents(second.ctx)
      handle.agent.followup(userMessage('restored prompt'))
      await handle.agent.whenIdle()
      expect(adapter.launches).toHaveLength(1)
      expect(adapter.launches[0]?.origin).toEqual({ kind: 'create' })
      expect(
        events.some(
          (event) => event.type === 'assistant/message' && eventText(event) === 'restored answer',
        ),
      ).toBe(true)
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('cold-restores a blank origin-new adapter session with create origin and requires resume after a step', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const firstAdapter = new FakeAdapter()
    firstAdapter.capabilities = { ...firstAdapter.capabilities, resume: false }
    firstAdapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    let blankId = ''
    let startedId = ''
    const first = await mount(root, firstAdapter)
    try {
      const checkout = await createCheckoutFixture(first.ctx, { path: cwd })
      const blank = await first.ctx.agentHub.startBlankAgent({
        checkoutId: checkout.id,
        adapterId: 'fake',
      })
      blankId = blank.sessionId
      const started = await first.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'checkout', checkoutId: checkout.id },
        message: 'started',
      })
      startedId = started.sessionId
      await liveAgent(first.ctx, startedId).whenIdle()
    } finally {
      await first.ctx.fiber.dispose()
    }
    const secondAdapter = new FakeAdapter()
    secondAdapter.capabilities = { ...secondAdapter.capabilities, resume: false }
    secondAdapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const second = await mount(root, secondAdapter)
    try {
      const handle = await second.ctx.agents.resume({
        resumeSessionId: brandString<SessionId>(blankId),
      })
      expect(secondAdapter.launches.at(-1)?.origin).toEqual({ kind: 'create' })
      await handle.agent.whenIdle()
      await expect(
        second.ctx.agents.resume({ resumeSessionId: brandString<SessionId>(startedId) }),
      ).rejects.toThrow(/does not support resuming/)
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
      const summary = await first.ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd },
      })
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
        {
          seq: SessionSeq(seq),
          time: Date.now(),
          type: 'permission/preset',
          data: { preset: 'auto' },
        },
        {
          seq: SessionSeq(seq + 1),
          time: Date.now(),
          type: 'sandbox/mode',
          data: { mode: 'workspace-write' },
        },
        {
          seq: SessionSeq(seq + 2),
          time: Date.now(),
          type: 'approval/policy',
          data: { policy: 'ask' },
        },
      ])
      await data.flush()
      let announcedPermission: { preset?: string; sandbox?: string; approval?: string } = {}
      second.ctx.on(
        'agent/created',
        ({ agent }) => {
          const preset: { preset?: string; sandbox?: string; approval?: string } = {}
          for (const event of agent.session.snapshotEvents()) {
            if (event.type === 'permission/preset') preset.preset = event.data.preset
            else if (event.type === 'sandbox/mode') preset.sandbox = event.data.mode
            else if (event.type === 'approval/policy') preset.approval = event.data.policy
          }
          announcedPermission = preset
        },
        { prepend: true },
      )
      await data.close()
      const handle = await second.ctx.agents.resume({ resumeSessionId: id })
      expect(announcedPermission).toEqual({
        preset: 'danger-full-access',
        sandbox: 'danger-full-access',
        approval: 'never',
      })
      await handle.agent.whenIdle()
      const after = await storedEvents(second.ctx, sessionId)
      const permissions = after.filter(
        (event) =>
          event.type === 'permission/preset' ||
          event.type === 'sandbox/mode' ||
          event.type === 'approval/policy',
      )
      expect(permissions.slice(-3).map((event) => [event.type, event.data])).toEqual([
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
      adapter.listSessionsImpl = async () => [
        { persistence: { version: 0, data: null }, cwd: '/tmp/native' },
      ]
      await expect(first.ctx.agentHub.listRemoteSessions('fake', {})).rejects.toThrow(
        /persistence.version/,
      )
      adapter.listSessionsImpl = async () => [{ persistence: { version: 1, data: null }, cwd: '' }]
      await expect(first.ctx.agentHub.listRemoteSessions('fake', {})).rejects.toThrow(/cwd/)
    } finally {
      await first.ctx.fiber.dispose()
    }
    const second = await mount(root, new FakeAdapter())
    try {
      await expect(second.ctx.agentHub.listRemoteSessions('fake', {})).rejects.toThrow(
        /does not support listing native sessions/,
      )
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
        target: { kind: 'new-checkout', cwd: root },
        title: 'Imported native title',
      })
      sessionId = summary.sessionId
      checkoutId = summary.checkoutId
      expect(summary.status).toBe('idle')
      expect(summary.model).toBe('fake-model')
      expect(adapter.historyRequests).toEqual([persistence])
      const events = await storedEvents(first.ctx, sessionId)
      expect(events.filter((event) => event.type === 'user/message').map(eventText)).toContain(
        'native question',
      )
      expect(events.filter((event) => event.type === 'assistant/message').map(eventText)).toContain(
        'native answer',
      )
      expect(events.find((event) => event.type === 'session/title')?.data).toEqual({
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
      expect((await first.ctx.agentHub.getSessionState(sessionId)).checkoutId).toBe(
        summary.checkoutId,
      )
      expect(
        (await first.ctx.agentHub.describe()).checkouts.find(
          (checkout) => checkout.id === summary.checkoutId,
        ),
      ).toMatchObject({ title: null, sessionIds: [sessionId] })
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
      expect(after.filter((event) => event.type === 'assistant/message').map(eventText)).toContain(
        'live answer',
      )
    } finally {
      await first.ctx.fiber.dispose()
    }
    const secondAdapter = new FakeAdapter()
    secondAdapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'resumed after import')
    }
    const second = await mount(root, secondAdapter)
    try {
      const handle = await second.ctx.agents.resume({
        resumeSessionId: brandString<SessionId>(sessionId),
      })
      handle.agent.followup(userMessage('resume import'))
      await handle.agent.whenIdle()
      expect(secondAdapter.launches).toHaveLength(1)
      expect(secondAdapter.launches[0]?.origin).toEqual({ kind: 'resume' })
      expect(secondAdapter.persistenceReads).toEqual([persistence])
      const events = await storedEvents(second.ctx, sessionId)
      expect(events.filter((event) => event.type === 'assistant/message').map(eventText)).toEqual(
        expect.arrayContaining(['native answer', 'live answer', 'resumed after import']),
      )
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
      await expect(
        first.ctx.agentHub.importSession({
          adapterId: 'fake',
          persistence,
          target: { kind: 'new-checkout', cwd: root },
        }),
      ).rejects.toThrow(/does not support reading native history during import/)
    } finally {
      await first.ctx.fiber.dispose()
    }
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, history: true, resume: true }
    adapter.readHistoryImpl = async () => []
    const second = await mount(root, adapter)
    try {
      await expect(
        second.ctx.agentHub.importSession({
          adapterId: 'fake',
          persistence,
          target: { kind: 'new-checkout', cwd: root },
        }),
      ).rejects.toThrow(/empty/)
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
      const summary = await ctx.agentHub.startAgent({
        message: 'archive',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      await ctx.parallel('workspace/session-archived', {
        sessionId: brandString<SessionId>(summary.sessionId),
      })
      expect(adapter.archiveCalls).toEqual([persistence])
      await ctx.parallel('workspace/session-unarchiving', {
        sessionId: brandString<SessionId>(summary.sessionId),
      })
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
      const summary = await first.ctx.agentHub.startAgent({
        message: 'archive',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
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

  it('keeps stored hub sessions without SQLite records inside the Hub routing error path', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const orphanId = brandString<SessionId>('hub-orphan-route')
    let nativeForkCalls = 0
    const { ctx } = await mount(root, undefined, {
      prepare: async (prepareCtx) => {
        const handle = await prepareCtx.agents.create({
          sessionId: orphanId,
          meta: { cwd },
        })
        handle.agent.session.append('turn/start', { turn: 1 })
        handle.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        await handle.dispose()
        await prepareCtx.sessionPersistence.flush()
        provideSessionController(prepareCtx, {
          fork: async () => {
            nativeForkCalls += 1
            throw new Error('original fork must not be reached')
          },
        })
      },
    })
    try {
      expect(ctx.agents.get(orphanId)).toBeUndefined()
      await expect(ctx.agents.resume({ resumeSessionId: orphanId })).rejects.toThrow(
        /no Agent Hub record/,
      )
      expect(ctx.agents.get(orphanId)).toBeUndefined()
      const controller = ctx.get('sessionController') as
        | {
            fork: (request: { sessionId: SessionId }) => Promise<{ sessionId: SessionId }>
          }
        | undefined
      if (controller === undefined) throw new Error('missing session controller')
      await expect(controller.fork({ sessionId: orphanId })).rejects.toThrow(
        /not an Agent Hub Session/,
      )
      expect(nativeForkCalls).toBe(0)
      expect(ctx.agents.get(orphanId)).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects native creation and resume of reserved hub session ids', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    await withCtx(await mount(root, new FakeAdapter()), async (ctx) => {
      const reserved = brandString<SessionId>('hub-fake-native')
      await expect(ctx.agents.create({ sessionId: reserved, meta: { cwd } })).rejects.toThrow(
        /must be started through the agent hub service/,
      )

      const createdData = await ctx.sessionData.create(reserved, { cwd })
      await expect(ctx.agents.createFromData(createdData)).rejects.toThrow(
        /must fork through hub_start_agent/,
      )
      createdData.append([
        {
          seq: SessionSeq(999),
          time: Date.now(),
          type: 'session/title',
          data: { title: 'closed', messageSeqs: [], source: { kind: 'user' } },
        },
      ])
      await expect(createdData.flush()).rejects.toThrow()

      await expect(ctx.agents.resume({ resumeSessionId: reserved })).rejects.toThrow(
        /has no Agent Hub record|not found/,
      )
      expect(ctx.agents.get(reserved)).toBeUndefined()
    })
  })

  it('deduplicates concurrent cold-session resume calls through the registry', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const firstAdapter = new FakeAdapter()
    firstAdapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const first = await mount(root, firstAdapter)
    let sessionId = ''
    try {
      const summary = await first.ctx.agentHub.startAgent({
        message: 'resume me',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd },
      })
      sessionId = summary.sessionId
      await liveAgent(first.ctx, sessionId).whenIdle()
    } finally {
      await first.ctx.fiber.dispose()
    }
    const secondAdapter = new FakeAdapter()
    secondAdapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const originalOpen = secondAdapter.openSession.bind(secondAdapter)
    secondAdapter.openSession = async (launch) => {
      if (launch.origin.kind === 'resume') {
        entered.resolve()
        await gate.promise
      }
      return await originalOpen(launch)
    }
    const second = await mount(root, secondAdapter)
    try {
      const id = brandString<SessionId>(sessionId)
      const firstResume = second.ctx.agents.resume({ resumeSessionId: id })
      await entered.promise
      const secondResume = second.ctx.agents.resume({ resumeSessionId: id })
      await nextTick()
      gate.resolve()
      const [left, right] = await Promise.all([firstResume, secondResume])
      expect(left).toBe(right)
      expect(left.agent).toBe(second.ctx.agents.get(id))
      expect(
        secondAdapter.launches.filter((launch) => launch.origin.kind === 'resume'),
      ).toHaveLength(1)
      await expect(second.ctx.agents.resume({ resumeSessionId: id })).rejects.toThrow(
        /already running/,
      )
    } finally {
      await second.ctx.fiber.dispose()
    }
  })
})
