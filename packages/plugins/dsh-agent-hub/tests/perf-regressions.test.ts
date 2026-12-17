/** 性能优化与边界修复回归测试：缓存探测、无历史读取、启动跳过、延迟建组与迟到投递失败。 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { realpath } from 'node:fs/promises'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { HarnessLaunch, HarnessSession } from '../src/shared/contract.ts'
import {
  brandString,
  cleanupRoots,
  completeTurn,
  eventText,
  FakeAdapter,
  FakeConnection,
  FakeSession,
  HUB_ACTION_PATH,
  HUB_EVENTS_PATH,
  hubTableRecords,
  lastTurnEnd,
  liveAgent,
  mount,
  recordEvents,
  storedEvents,
  userMessage,
  waitFor,
  workspaceDir,
} from './support/hub-harness.ts'

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanupRoots()
})

describe('agent hub: 性能优化与边界修复', () => {
  it('serves cached adapter status in describe and only probes on explicit refresh', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => { completeTurn(session, context, 'ok') }
    const { ctx } = await mount(root, adapter)
    try {
      const summary = await ctx.agentHub.startAgent({ message: 'start', adapterId: 'fake', cwd: root })
      const agent = liveAgent(ctx, summary.sessionId)
      await agent.whenIdle()
      const statusSpy = vi.spyOn(adapter, 'status')

      await ctx.agentHub.describe()
      await ctx.agentHub.describe()
      expect(statusSpy).not.toHaveBeenCalled()

      agent.followup(userMessage('second'))
      await agent.whenIdle()
      const state = await ctx.agentHub.describe()
      expect(state.agents[0]?.status).toBe('idle')
      expect(statusSpy).not.toHaveBeenCalled()

      adapter.statusValue = { available: false, diagnostic: 'native missing' }
      expect((await ctx.agentHub.describe()).adapters[0]?.status).toEqual({ available: true })
      await ctx.agentHub.refreshAdapters()
      expect(statusSpy).toHaveBeenCalledTimes(1)
      const refreshed = await ctx.agentHub.describe()
      expect(refreshed.adapters[0]?.status).toEqual({ available: false, diagnostic: 'native missing' })
      expect(statusSpy).toHaveBeenCalledTimes(1)
      statusSpy.mockRestore()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reads live session state without opening persisted session history', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, configure: true }
    adapter.behavior = (session, _input, _mode, context) => { completeTurn(session, context, 'ok') }
    const { ctx } = await mount(root, adapter)
    try {
      const summary = await ctx.agentHub.startAgent({ message: 'start', adapterId: 'fake', cwd: root })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      const openSpy = vi.spyOn(ctx.sessionData, 'open')
      const state = await ctx.agentHub.getSessionState(summary.sessionId)
      expect(openSpy).not.toHaveBeenCalled()
      expect(state).toMatchObject({ sessionId: summary.sessionId, adapterId: 'fake' })
      expect('timeline' in state).toBe(false)
      expect('checkpoints' in state).toBe(false)
      openSpy.mockRestore()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('skips opening zero-event native blank sessions during checkout bootstrap', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const blankId = brandString<SessionId>('session-zero-events')
    let openSpy: { readonly mock: { readonly calls: readonly unknown[][] } } | undefined
    const { ctx } = await mount(root, undefined, {
      prepare: async prepareCtx => {
        const data = await prepareCtx.sessionData.create(blankId, { cwd: project })
        await data.flush()
        await data.close()
        const list = prepareCtx.sessionPersistence.list.bind(prepareCtx.sessionPersistence)
        vi.spyOn(prepareCtx.sessionPersistence, 'list').mockImplementation(async (options) => {
          const snapshots = await list(options)
          return snapshots.map(snapshot => String(snapshot.header.id) === String(blankId)
            ? { ...snapshot, eventCount: 0 }
            : snapshot)
        })
        openSpy = vi.spyOn(prepareCtx.sessionData, 'open')
      },
    })
    try {
      expect(openSpy).toBeDefined()
      expect(openSpy!.mock.calls.some(call => String(call[0]) === String(blankId))).toBe(false)
      expect(ctx.agentHub.listCheckouts()).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('publishes an automatic cwd checkout only after the external session opens', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => { completeTurn(session, context, 'ok') }
    const originalOpen = adapter.openSession.bind(adapter)
    const openStarted = Promise.withResolvers<void>()
    const openGate = Promise.withResolvers<void>()
    let holdOpen = true
    adapter.openSession = async (launch: HarnessLaunch): Promise<HarnessSession> => {
      if (holdOpen) {
        holdOpen = false
        openStarted.resolve()
        await openGate.promise
      }
      return await originalOpen(launch)
    }
    const { ctx } = await mount(root, adapter)
    try {
      const started = ctx.agentHub.startAgent({ message: 'start', adapterId: 'fake', cwd })
      await openStarted.promise
      expect(ctx.agentHub.listCheckouts()).toEqual([])
      expect((await ctx.agentHub.describe()).checkouts).toEqual([])
      expect(hubTableRecords(root, 'checkouts').size).toBe(0)
      expect(hubTableRecords(root, 'sessions').size).toBe(0)

      openGate.resolve()
      const summary = await started
      await liveAgent(ctx, summary.sessionId).whenIdle()
      const checkout = ctx.agentHub.listCheckouts()[0]
      expect(checkout).toMatchObject({ id: summary.checkoutId, path: await realpath(cwd), kind: 'local' })
      expect((await ctx.agentHub.describe()).checkouts[0]?.sessionIds).toEqual([summary.sessionId])
      expect(hubTableRecords(root, 'checkouts').get(summary.checkoutId)).toMatchObject({ path: checkout?.path, kind: 'local' })
      expect(hubTableRecords(root, 'sessions').get(summary.sessionId)).toMatchObject({
        checkout_id: summary.checkoutId,
        adapter_id: 'fake',
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('leaves no empty checkout when automatic cwd checkout creation fails during open', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.openSession = async () => { throw new Error('open failed before publish') }
    const { ctx } = await mount(root, adapter)
    try {
      await expect(ctx.agentHub.startAgent({ message: 'start', adapterId: 'fake', cwd }))
        .rejects.toThrow(/open failed before publish/)
      expect(ctx.agentHub.listCheckouts()).toEqual([])
      expect((await ctx.agentHub.describe()).checkouts).toEqual([])
      expect(hubTableRecords(root, 'checkouts').size).toBe(0)
      expect(hubTableRecords(root, 'sessions').size).toBe(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('ignores a late send rejection from the previous turn while the next turn runs', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    let rejectFirst: ((error: Error) => void) | undefined
    let sends = 0
    adapter.behavior = async (session, _input, _mode, context): Promise<void> => {
      sends += 1
      if (sends === 1) {
        const turn = session.turn(context.turnId)
        turn.assistant([{ type: 'text', text: 'first answer' }])
        turn.end('completed')
        await new Promise<void>((_resolve, reject) => { rejectFirst = reject })
        return
      }
      completeTurn(session, context, 'second answer')
    }
    const { ctx } = await mount(root, adapter)
    try {
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({ message: 'first', adapterId: 'fake', cwd: root })
      const agent = liveAgent(ctx, summary.sessionId)
      await waitFor(() => agent.status === 'idle' && rejectFirst !== undefined, 'first turn end')
      expect(rejectFirst).toBeDefined()
      agent.followup(userMessage('second'))
      await waitFor(() => events.filter(event => event.type === 'turn/start').length === 2, 'second turn start')
      rejectFirst!(new Error('late first send rejection'))
      await waitFor(() => agent.status === 'idle' && events.some(event => event.type === 'assistant/message'
        && eventText(event) === 'second answer'), 'second turn complete')
      const stored = await storedEvents(ctx, summary.sessionId)
      expect(lastTurnEnd(stored).data.reason).toEqual({ kind: 'completed' })
      expect(stored.some(event => event.type === 'assistant/message' && eventText(event) === 'second answer')).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('streams session-changed SSE events with the changed session id', async () => {
    const root = await workspaceDir()
    const connection = new FakeConnection()
    const { ctx } = await mount(root, undefined, { connection })
    try {
      const route = connection.routes.get(HUB_EVENTS_PATH)
      if (route === undefined) throw new Error('missing Agent Hub events route')
      const controller = new AbortController()
      const response = await route.fetch(new Request('http://localhost' + HUB_EVENTS_PATH, {
        method: 'GET',
        signal: controller.signal,
      }))
      const reader = response.body?.getReader()
      if (reader === undefined) throw new Error('missing event stream body')
      const decoder = new TextDecoder()
      await reader.read()
      ctx.emit('agent-hub/agents-changed', 'hub-fake-sse')
      let payload = ''
      while (!payload.includes('event: session-changed')) {
        const chunk = await reader.read()
        if (chunk.done) break
        payload += decoder.decode(chunk.value)
      }
      expect(payload).toContain('event: session-changed')
      expect(payload).toContain('"sessionId":"hub-fake-sse"')
      controller.abort()
      await reader.cancel()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('uses one session describe per model or config change and HTTP configure response', async () => {
    const root = await workspaceDir()
    const connection = new FakeConnection()
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, configure: true }
    adapter.models = [
      { id: 'fake-model', reasoningEfforts: [{ id: 'low' }, { id: 'high' }] },
      { id: 'two', reasoningEfforts: [{ id: 'high' }] },
    ]
    adapter.modes = [{ id: 'plan', name: 'Plan' }, { id: 'build', name: 'Build' }]
    adapter.behavior = (session, _input, _mode, context) => { completeTurn(session, context, 'ok') }
    const { ctx } = await mount(root, adapter, { connection })
    try {
      const summary = await ctx.agentHub.startAgent({ message: 'start', adapterId: 'fake', cwd: root })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      const describeSpy = vi.spyOn(FakeSession.prototype, 'describe')

      await ctx.agentHub.selectModel(summary.sessionId, { model: 'two', reasoningEffort: 'high' })
      expect(describeSpy).toHaveBeenCalledTimes(1)

      describeSpy.mockClear()
      await ctx.agentHub.configureAgent(summary.sessionId, { mode: 'plan' })
      expect(describeSpy).toHaveBeenCalledTimes(1)

      describeSpy.mockClear()
      await ctx.agentHub.configureSession({
        sessionId: summary.sessionId,
        model: 'fake-model',
        reasoningEffort: 'low',
        mode: 'build',
      })
      expect(describeSpy).toHaveBeenCalledTimes(1)

      const route = connection.routes.get(HUB_ACTION_PATH)
      if (route === undefined) throw new Error('missing Agent Hub action route')
      describeSpy.mockClear()
      const response = await route.fetch(new Request('http://localhost' + HUB_ACTION_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'configure', sessionId: summary.sessionId, changes: { mode: 'plan' } }),
      }))
      expect(response.status).toBe(200)
      const state = await response.json()
      expect(state).toMatchObject({ sessionId: summary.sessionId, config: { mode: 'plan' } })
      expect(describeSpy).toHaveBeenCalledTimes(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
