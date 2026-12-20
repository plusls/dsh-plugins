/** Hub 测试：agent hub 运行时与交互。 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { timelineOf } from '../src/host/records.ts'
import {
  withCtx,
  DatabaseSync,
  DSH_SHARED_SKILL_NAME,
  FakeAdapter,
  FakeSession,
  HARNESS_MCP_SERVER_NAME,
  HARNESS_MCP_TOOL_PREFIX,
  TIMELINE_RECORD,
  TOOL_CLAIM_TIMEOUT_MS,
  askActivity,
  brandString,
  cleanupRoots,
  completeTurn,
  createUserMessage,
  defineTool,
  eventText,
  expandAssistantStream,
  harnessMcpToolName,
  inputText,
  join,
  lastTurnEnd,
  liveAgent,
  messageContent,
  mount,
  negotiateCapabilities,
  nextTick,
  hubTableRecords,
  pluginRecords,
  readFile,
  recordEvents,
  registerEchoTool,
  rejectionOf,
  storedEvents,
  testWorkspaceRegistry,
  timelineRecordEvents,
  userMessage,
  validateInput,
  waitFor,
  workspaceDir,
  type AskUserQuestionRequest,
  type FakeSentInput,
  type HarnessInteractionResponse,
  type HarnessPersistence,
  type HarnessToolResult,
  type SessionId,
  type AdapterCustomTimelineEntry,
  type ExternalToolCall,
  type ExternalToolResult,
  type ToolCallId,
} from './support/hub-harness.ts'
import { createCheckoutFixture } from './support/hub-harness.ts'

afterEach(cleanupRoots)

async function withEchoHarness(
  root: string,
  adapter: FakeAdapter,
  run: (
    ctx: Awaited<ReturnType<typeof mount>>['ctx'],
    events: ReturnType<typeof recordEvents>,
  ) => Promise<void>,
): Promise<void> {
  const { ctx } = await mount(root, adapter)
  registerEchoTool(ctx)
  const events = recordEvents(ctx)
  try {
    await run(ctx, events)
  } finally {
    await ctx.fiber.dispose()
  }
}

describe('agent hub: agent hub 运行时与交互', () => {
  it('runs an external agent as an ordinary session with a durable turn log', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, input, _mode, context) => {
      const turn = session.turn(context.turnId)
      turn.assistant([{ type: 'text', text: 'echo:' + inputText(input) }])
      turn.end('completed')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({
        message: 'hello',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      expect(summary.status).toBe('running')
      expect(summary.model).toBe('fake-model')
      expect(ctx.agentHub.listAgents()).toEqual([
        expect.objectContaining({ sessionId: summary.sessionId, adapterId: 'fake' }),
      ])
      const agent = liveAgent(ctx, summary.sessionId)
      await agent.whenIdle()
      expect(events.some((event) => event.type === 'turn/start')).toBe(true)
      expect(events.some((event) => event.type === 'step/start')).toBe(true)
      expect(events.some((event) => event.type === 'step/end')).toBe(true)
      expect(events.some((event) => event.type === 'turn/end')).toBe(true)
      expect(events.filter((event) => event.type === 'user/message').map(eventText)).toContain(
        'hello',
      )
      expect(events.filter((event) => event.type === 'assistant/message').map(eventText)).toContain(
        'echo:hello',
      )
      expect(
        events.some(
          (event) => event.type === 'request/context' && event.data.provider === 'agent-hub:fake',
        ),
      ).toBe(true)
      expect(adapter.launches).toHaveLength(1)
      expect(adapter.launches[0]?.origin).toEqual({ kind: 'create' })
      expect(adapter.launches[0]?.config).toEqual({ mode: null })
      expect(typeof adapter.launches[0]?.tools.listTools).toBe('function')
      expect(typeof adapter.launches[0]?.tools.callTool).toBe('function')
      expect(typeof adapter.launches[0]?.attachments.readFile).toBe('function')
      const sent = adapter.sessions[0]?.sent ?? []
      expect(sent.some((item) => item.mode === 'followup')).toBe(true)
      expect(sent.every((item) => item.context.turnId.length > 0)).toBe(true)
      expect(agent.status).toBe('idle')
      expect(hubTableRecords(root, 'sessions').get(summary.sessionId)).toMatchObject({
        adapter_type: 'fake',
        adapter_id: 'fake',
        origin: { kind: 'new' },
        checkout_id: summary.checkoutId,
      })
      expect((await ctx.agentHub.getSessionState(summary.sessionId)).checkoutId).toBe(
        summary.checkoutId,
      )
      expect(
        (await ctx.agentHub.describe()).checkouts.find(
          (checkout) => checkout.id === summary.checkoutId,
        )?.sessionIds,
      ).toEqual([summary.sessionId])
    })
  })

  it.each([
    { source: 'requested', catalog: false },
    { source: 'default catalog', catalog: true },
  ])('uses the $source model in the first launch system prompt', async ({ catalog }) => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    if (catalog) {
      adapter.capabilities = { ...adapter.capabilities, describeCatalog: true }
      adapter.describeCatalogImpl = async () => ({
        config: { model: 'fake-model', reasoningEffort: null, providerOptions: {} },
        catalog: {
          models: adapter.models,
          modes: [],
          providerOptionsSchema: adapter.providerOptionsSchema,
        },
        commands: [],
        skills: [],
      })
    }
    await withCtx(
      await mount(root, adapter, { personaPrefix: 'Running on {{model}}.' }),
      async (ctx) => {
        const summary = await ctx.agentHub.startAgent({
          message: 'hello',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
          ...(catalog ? {} : { model: 'fake-model' }),
        })
        await liveAgent(ctx, summary.sessionId).whenIdle()
        expect(adapter.launches[0]?.systemPrompt).toContain('Running on fake-model.')
        if (catalog) {
          expect(adapter.catalogRequests).toHaveLength(1)
          expect(adapter.catalogRequests[0]).toMatchObject({ cwd: root, config: { mode: null } })
        } else {
          expect(summary.model).toBe('fake-model')
        }
      },
    )
  })

  it('exposes DSH tools through the direct launch tool server and pairs tool events by callId', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    const { ctx } = await mount(root, adapter)
    registerEchoTool(ctx)
    const events = recordEvents(ctx)
    const argumentsJson = JSON.stringify({ value: 'hub' })
    let result: HarnessToolResult | undefined
    adapter.behavior = async (session, _input, _mode, context) => {
      const turn = session.turn(context.turnId)
      const tools = await session.launch.tools.listTools()
      expect(tools.map((tool) => tool.name)).toContain('echo_value')
      turn.assistant([
        {
          type: 'tool-call',
          id: brandString<ToolCallId>('call-1'),
          name: 'echo_value',
          arguments: argumentsJson,
        },
      ])
      // 原生工具请求故意不等待 assistant 事件提交，验证 Hub 内的确认屏障。
      result = await session.launch.tools.callTool({
        callId: 'call-1',
        name: 'echo_value',
        arguments: argumentsJson,
        signal: session.launch.signal,
      })
      turn.assistant([{ type: 'text', text: 'done' }])
      turn.end('completed')
    }
    try {
      const summary = await ctx.agentHub.startAgent({
        message: 'use tool',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      expect(result?.isError).toBe(false)
      expect(result?.content).toEqual([{ type: 'text', text: 'hub' }])
      const calls = events.filter((event) => event.type === 'tool/call')
      const results = events.filter((event) => event.type === 'tool/result')
      expect(calls).toHaveLength(1)
      expect(results).toHaveLength(1)
      if (calls[0]?.type !== 'tool/call') throw new Error('missing tool/call')
      if (results[0]?.type !== 'tool/result') throw new Error('missing tool/result')
      expect(calls[0].data).toMatchObject({
        callId: 'call-1',
        name: 'echo_value',
        arguments: argumentsJson,
      })
      expect(results[0].data.message.toolCallId).toBe('call-1')
      expect(calls[0].data.callId).toBe(results[0].data.message.toolCallId)
      expect(events.filter((event) => event.type === 'step/start')).toHaveLength(2)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects mismatched and duplicate harness tool calls', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    const { ctx } = await mount(root, adapter)
    registerEchoTool(ctx)
    const events = recordEvents(ctx)
    const argumentsJson = JSON.stringify({ value: 'hub' })
    const results: HarnessToolResult[] = []
    const rejections: Promise<unknown>[] = []
    adapter.behavior = async (session, _input, _mode, context) => {
      const turn = session.turn(context.turnId)
      const signal = session.launch.signal
      turn.assistant([
        {
          type: 'tool-call',
          id: brandString<ToolCallId>('call-1'),
          name: 'echo_value',
          arguments: argumentsJson,
        },
      ])
      const mismatch = rejectionOf(
        session.launch.tools.callTool({
          callId: 'call-1',
          name: 'other_tool',
          arguments: argumentsJson,
          signal,
        }),
      )
      results.push(
        await session.launch.tools.callTool({
          callId: 'call-1',
          name: 'echo_value',
          arguments: argumentsJson,
          signal,
        }),
      )
      rejections.push(
        mismatch,
        rejectionOf(
          session.launch.tools.callTool({
            callId: 'call-1',
            name: 'echo_value',
            arguments: argumentsJson,
            signal,
          }),
        ),
      )
      turn.assistant([{ type: 'text', text: 'done' }])
      turn.end('completed')
    }
    try {
      const summary = await ctx.agentHub.startAgent({
        message: 'use tool',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      const failed = await Promise.all(rejections)
      expect(failed).toHaveLength(2)
      expect(failed.every((error) => error !== undefined)).toBe(true)
      expect(results.map((result) => result.isError)).toEqual([false])
      expect(results[0]?.content).toEqual([{ type: 'text', text: 'hub' }])
      expect(events.filter((event) => event.type === 'tool/call')).toHaveLength(1)
      expect(events.filter((event) => event.type === 'tool/result')).toHaveLength(1)
      const launch = adapter.launches[0]
      if (launch === undefined) throw new Error('missing launch')
      const closed = await rejectionOf(
        launch.tools.callTool({
          callId: 'call-1',
          name: 'echo_value',
          arguments: argumentsJson,
          signal: launch.signal,
        }),
      )
      expect(closed).toMatchObject({
        message: expect.stringMatching(/closed turn or step|duplicate/),
      })
      expect(events.filter((event) => event.type === 'tool/call')).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('waits for a tool declaration across step, pre-turn and turn-boundary timing', async () => {
    {
      const root = await workspaceDir()
      const adapter = new FakeAdapter()
      const argumentsJson = JSON.stringify({ value: 'step2' })
      await withEchoHarness(root, adapter, async (ctx, events) => {
        const prepareEntered = Promise.withResolvers<void>()
        const releasePrepare = Promise.withResolvers<void>()
        let assemblies = 0
        ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
          assemblies += 1
          if (assemblies === 3) {
            prepareEntered.resolve()
            await releasePrepare.promise
          }
          return await next()
        })
        let settledDuringGate = false
        let result: HarnessToolResult | undefined
        adapter.behavior = async (session, _input, _mode, context) => {
          const turn = session.turn(context.turnId)
          turn.assistant([{ type: 'text', text: 'first' }])
          turn.assistant([
            {
              type: 'tool-call',
              id: brandString<ToolCallId>('call-step2'),
              name: 'echo_value',
              arguments: argumentsJson,
            },
          ])
          await prepareEntered.promise
          let settled = false
          const pending = session.launch.tools
            .callTool({
              callId: 'call-step2',
              name: 'echo_value',
              arguments: argumentsJson,
              signal: session.launch.signal,
            })
            .finally(() => {
              settled = true
            })
          await nextTick()
          settledDuringGate = settled
          releasePrepare.resolve()
          result = await pending
          turn.end('completed')
        }
        const summary = await ctx.agentHub.startAgent({
          message: 'two steps',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
        })
        await liveAgent(ctx, summary.sessionId).whenIdle()
        expect(settledDuringGate).toBe(false)
        expect(result?.isError).toBe(false)
        expect(result?.content).toEqual([{ type: 'text', text: 'step2' }])
        const calls = events.filter((event) => event.type === 'tool/call')
        expect(calls).toHaveLength(1)
        const call = calls[0]
        if (call?.type !== 'tool/call') throw new Error('missing tool/call')
        expect(call.data).toMatchObject({ turn: 1, step: 2, callId: 'call-step2' })
        expect(events.filter((event) => event.type === 'step/start')).toHaveLength(2)
      })
    }
    {
      const root = await workspaceDir()
      const adapter = new FakeAdapter()
      const argumentsJson = JSON.stringify({ value: 'early' })
      await withEchoHarness(root, adapter, async (ctx) => {
        const toolResult = Promise.withResolvers<HarnessToolResult>()
        let startedBeforeTurn = false
        ctx.on(
          'agent/created',
          () => {
            const launch = adapter.launches.at(-1)
            if (launch === undefined) {
              toolResult.reject(new Error('missing launch'))
              return
            }
            startedBeforeTurn = true
            void launch.tools
              .callTool({
                callId: 'call-early',
                name: 'echo_value',
                arguments: argumentsJson,
                signal: launch.signal,
              })
              .then(toolResult.resolve, toolResult.reject)
          },
          { prepend: true },
        )
        let result: HarnessToolResult | undefined
        adapter.behavior = async (session, _input, _mode, context) => {
          const turn = session.turn(context.turnId)
          turn.assistant([
            {
              type: 'tool-call',
              id: brandString<ToolCallId>('call-early'),
              name: 'echo_value',
              arguments: argumentsJson,
            },
          ])
          result = await toolResult.promise
          turn.end('completed')
        }
        const summary = await ctx.agentHub.startAgent({
          message: 'early',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
        })
        await liveAgent(ctx, summary.sessionId).whenIdle()
        expect(startedBeforeTurn).toBe(true)
        expect(result?.isError).toBe(false)
        expect(result?.content).toEqual([{ type: 'text', text: 'early' }])
      })
    }
    {
      const root = await workspaceDir()
      const adapter = new FakeAdapter()
      const argumentsJson = JSON.stringify({ value: 'next-turn' })
      await withEchoHarness(root, adapter, async (ctx) => {
        const toolResult = Promise.withResolvers<HarnessToolResult>()
        adapter.behavior = async (session, input, _mode, context) => {
          if (inputText(input) === 'first') {
            completeTurn(session, context, 'first done')
            return
          }
          const turn = session.turn(context.turnId)
          turn.assistant([
            {
              type: 'tool-call',
              id: brandString<ToolCallId>('call-next'),
              name: 'echo_value',
              arguments: argumentsJson,
            },
          ])
          const result = await toolResult.promise
          if (result.isError) throw new Error('tool failed')
          turn.end('completed')
        }
        const summary = await ctx.agentHub.startAgent({
          message: 'first',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
        })
        const agent = liveAgent(ctx, summary.sessionId)
        await agent.whenIdle()
        const launch = adapter.launches[0]
        if (launch === undefined) throw new Error('missing launch')
        const pending = launch.tools.callTool({
          callId: 'call-next',
          name: 'echo_value',
          arguments: argumentsJson,
          signal: launch.signal,
        })
        pending.then(toolResult.resolve, toolResult.reject)
        await nextTick()
        agent.followup(userMessage('second'))
        await agent.whenIdle()
        const result = await toolResult.promise
        expect(result.isError).toBe(false)
        expect(result.content).toEqual([{ type: 'text', text: 'next-turn' }])
      })
    }
  })

  it('aborts, times out and rejects pending tool claims on disposal', async () => {
    {
      const root = await workspaceDir()
      const adapter = new FakeAdapter()
      adapter.behavior = (session, _input, _mode, context) => {
        completeTurn(session, context, 'done')
      }
      await withEchoHarness(root, adapter, async (ctx) => {
        const summary = await ctx.agentHub.startAgent({
          message: 'idle',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
        })
        await liveAgent(ctx, summary.sessionId).whenIdle()
        const launch = adapter.launches[0]
        if (launch === undefined) throw new Error('missing launch')
        const controller = new AbortController()
        const aborted = rejectionOf(
          launch.tools.callTool({
            callId: 'call-aborted',
            name: 'echo_value',
            arguments: '{}',
            signal: controller.signal,
          }),
        )
        controller.abort(new Error('cancelled by adapter'))
        expect(await aborted).toMatchObject({ message: 'cancelled by adapter' })
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        try {
          const timedOut = rejectionOf(
            launch.tools.callTool({
              callId: 'call-timeout',
              name: 'echo_value',
              arguments: '{}',
              signal: launch.signal,
            }),
          )
          await vi.advanceTimersByTimeAsync(TOOL_CLAIM_TIMEOUT_MS)
          expect(await timedOut).toMatchObject({ message: expect.stringMatching(/timed out/) })
        } finally {
          vi.useRealTimers()
        }
      })
    }
    {
      const root = await workspaceDir()
      const adapter = new FakeAdapter()
      adapter.behavior = (session, _input, _mode, context) => {
        completeTurn(session, context, 'done')
      }
      const { ctx } = await mount(root, adapter)
      try {
        registerEchoTool(ctx)
        const summary = await ctx.agentHub.startAgent({
          message: 'idle',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
        })
        await liveAgent(ctx, summary.sessionId).whenIdle()
        const launch = adapter.launches[0]
        if (launch === undefined) throw new Error('missing launch')
        const pending = rejectionOf(
          launch.tools.callTool({
            callId: 'call-disposed',
            name: 'echo_value',
            arguments: '{}',
            signal: launch.signal,
          }),
        )
        await ctx.fiber.dispose()
        expect(await pending).toMatchObject({ message: expect.stringMatching(/disposed|aborted/) })
      } finally {
        await ctx.fiber.dispose()
      }
    }
  })

  it('fails the turn and writes a TOOL_NOT_STARTED repair when the adapter ends it with unanswered DSH tool calls', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    const { ctx } = await mount(root, adapter)
    const events = recordEvents(ctx)
    adapter.behavior = (session, _input, _mode, context) => {
      const turn = session.turn(context.turnId)
      turn.assistant([
        {
          type: 'tool-call',
          id: brandString<ToolCallId>('orphan'),
          name: 'echo_value',
          arguments: '{}',
        },
      ])
      turn.end('completed')
    }
    try {
      const summary = await ctx.agentHub.startAgent({
        message: 'use tool',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      expect(lastTurnEnd(events).data.reason).toMatchObject({
        kind: 'error',
        error: { code: 'HUB_EVENT_ERROR', message: expect.stringContaining('orphan') },
      })
      expect(events.some((event) => event.type === 'tool/call')).toBe(false)
      const results = events.filter((event) => event.type === 'tool/result')
      expect(results).toHaveLength(1)
      const result = results[0]
      if (result?.type !== 'tool/result') throw new Error('missing synthetic tool result')
      expect(result.data).toMatchObject({
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: 'orphan',
          isError: true,
          source: { kind: 'tool', callId: 'orphan' },
          content: [
            {
              type: 'text',
              text: 'The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed.',
            },
          ],
        },
        error: { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' },
      })
      expect(result.data.message.id).toBe('interrupted-tool-result-orphan-' + String(result.seq))
      const resultIndex = events.indexOf(result)
      const stepEndIndex = events.findIndex((event) => event.type === 'step/end')
      const turnEndIndex = events.findIndex((event) => event.type === 'turn/end')
      expect(resultIndex).toBeLessThan(stepEndIndex)
      expect(stepEndIndex).toBeLessThan(turnEndIndex)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('repairs an abandoned tool call before advancing to the next step', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    const { ctx } = await mount(root, adapter)
    const events = recordEvents(ctx)
    adapter.behavior = (session, _input, _mode, context) => {
      const turn = session.turn(context.turnId)
      turn.assistant([
        {
          type: 'tool-call',
          id: brandString<ToolCallId>('abandoned'),
          name: 'echo_value',
          arguments: '{}',
        },
      ])
      turn.assistant([{ type: 'text', text: 'next step' }])
      turn.end('completed')
    }
    try {
      const summary = await ctx.agentHub.startAgent({
        message: 'use tool',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      expect(lastTurnEnd(events).data.reason).toEqual({ kind: 'completed' })
      expect(events.filter((event) => event.type === 'step/start')).toHaveLength(2)
      expect(events.some((event) => event.type === 'tool/call')).toBe(false)
      const result = events.find((event) => event.type === 'tool/result')
      if (result?.type !== 'tool/result') throw new Error('missing synthetic tool result')
      expect(result.data).toMatchObject({
        message: { toolCallId: 'abandoned', isError: true },
        error: { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' },
      })
      const assistantIndex = events.findIndex((event) => event.type === 'assistant/message')
      const resultIndex = events.indexOf(result)
      const stepEndIndex = events.findIndex((event) => event.type === 'step/end')
      expect(assistantIndex).toBeLessThan(resultIndex)
      expect(resultIndex).toBeLessThan(stepEndIndex)
      expect(
        events.slice(stepEndIndex + 1).some((event) => event.type === 'assistant/message'),
      ).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps history readable but refuses resume when the harness adapter is absent', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const firstAdapter = new FakeAdapter()
    const first = await mount(root, firstAdapter)
    let sessionId = ''
    try {
      firstAdapter.behavior = (session, _input, _mode, context) => {
        completeTurn(session, context, 'persisted')
      }
      const summary = await first.ctx.agentHub.startAgent({
        message: 'prompt',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd },
      })
      sessionId = summary.sessionId
      await liveAgent(first.ctx, sessionId).whenIdle()
    } finally {
      await first.ctx.fiber.dispose()
    }
    const second = await mount(root)
    try {
      const stored = await storedEvents(second.ctx, sessionId)
      expect(stored.some((event) => eventText(event) === 'persisted')).toBe(true)
      await expect(
        second.ctx.agents.resume({ resumeSessionId: brandString<SessionId>(sessionId) }),
      ).rejects.toThrow(/unknown harness adapter/)
      expect(second.ctx.agents.get(brandString<SessionId>(sessionId))).toBeUndefined()
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('keeps registry entry points for native and Hub sessions', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context)
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const nativeId = brandString<SessionId>('native-session')
      const native = await ctx.agents.create({ sessionId: nativeId, meta: { cwd: root } })
      expect(native.agent.session.header.id).toBe(nativeId)
      await native.dispose()
      await expect(
        ctx.agents.create({ sessionId: brandString<SessionId>('hub-fake-x') }),
      ).rejects.toThrow(/must be started through the agent hub service/)
      const summary = await ctx.agentHub.startAgent({
        message: 'hello',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      const live = liveAgent(ctx, summary.sessionId)
      await expect(
        ctx.agents.resume({ resumeSessionId: brandString<SessionId>(summary.sessionId) }),
      ).rejects.toThrow(/already running/)
      expect(ctx.agents.get(brandString<SessionId>(summary.sessionId))).toBe(live)
    })
  })

  it('persists birth relations and detachable dependency edges', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const first = await mount(root, new FakeAdapter())
    let parentId = ''
    let childId = ''
    try {
      const parent = await first.ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd },
      })
      parentId = parent.sessionId
      const child = await first.ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd },
        createdBy: parentId,
      })
      childId = child.sessionId
      expect(child.createdBy).toBe(parentId)
      expect(
        first.ctx.agentHub.listAgents().find((agent) => agent.sessionId === childId)?.createdBy,
      ).toBe(parentId)
      expect(first.ctx.agentHub.listRelations().births).toHaveLength(1)
      await first.ctx.agentHub.linkAgents(parentId, childId)
      expect(first.ctx.agentHub.listRelations().dependencies).toEqual([
        expect.objectContaining({ parentSessionId: parentId, childSessionId: childId }),
      ])
      expect(await first.ctx.agentHub.unlinkAgents(parentId, childId)).toBe(true)
      expect(await first.ctx.agentHub.unlinkAgents(parentId, childId)).toBe(false)
      expect(first.ctx.agentHub.listRelations().births).toHaveLength(1)
      await first.ctx.agentHub.linkAgents(parentId, childId)
    } finally {
      await first.ctx.fiber.dispose()
    }
    const second = await mount(root, new FakeAdapter())
    try {
      expect(second.ctx.agentHub.listRelations()).toEqual({
        births: [expect.objectContaining({ childSessionId: childId, creatorSessionId: parentId })],
        dependencies: [
          expect.objectContaining({ parentSessionId: parentId, childSessionId: childId }),
        ],
      })
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('maps a PTC preset to the run_code tool surface', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    let captured: { names: string[]; prompt: string } | undefined
    const { ctx } = await mount(root, adapter, { tools: 'ptc' })
    registerEchoTool(ctx)
    adapter.behavior = async (session, _input, _mode, context) => {
      const tools = await session.launch.tools.listTools()
      captured = { names: tools.map((tool) => tool.name), prompt: session.launch.systemPrompt }
      completeTurn(session, context, 'ok')
    }
    try {
      const summary = await ctx.agentHub.startAgent({
        message: 'ptc',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      expect(captured).toBeDefined()
      expect(captured?.names).toEqual(['run_code'])
      expect(captured?.prompt).toContain('run_code')
      expect(captured?.prompt).toContain('echo_value')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects operations an adapter did not declare', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.capabilities = {
      steer: false,
      modelSwitch: false,
      resume: false,
      streaming: true,
      timeline: true,
      describeCatalog: true,
    }
    const { ctx } = await mount(root, adapter)
    let sessionId = ''
    try {
      const summary = await ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      sessionId = summary.sessionId
      const agent = liveAgent(ctx, sessionId)
      expect(() => {
        agent.steer(userMessage('steer'))
      }).toThrow(/does not support steer/)
      expect(() => {
        agent.model.select({ provider: 'agent-hub:fake', model: 'other-model' })
      }).toThrow(/does not support model switching/)
      await expect(ctx.agentHub.configureAgent(sessionId, { mode: 'plan' })).rejects.toThrow(
        /does not support configuration changes/,
      )
      expect(ctx.commands.list(agent)).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
    const secondAdapter = new FakeAdapter()
    secondAdapter.capabilities = {
      steer: true,
      modelSwitch: true,
      resume: false,
      streaming: true,
      timeline: true,
      describeCatalog: true,
    }
    const second = await mount(root, secondAdapter)
    try {
      await expect(
        second.ctx.agents.resume({ resumeSessionId: brandString<SessionId>(sessionId) }),
      ).rejects.toThrow(/does not support resuming a native session/)
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('streams assistant deltas into transient frames and durable stream records', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      const turn = session.turn(context.turnId)
      turn.delta('reasoning', 0, 'think')
      turn.delta('text', 1, 'hel')
      turn.delta('text', 1, 'lo')
      turn.assistant([
        { type: 'reasoning', text: 'think' },
        { type: 'text', text: 'hello' },
      ])
      turn.end('completed')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const events = recordEvents(ctx)
      const frames: string[] = []
      ctx.on('agent/assistant-stream', ({ frame }) => {
        frames.push(frame.type)
      })
      const summary = await ctx.agentHub.startAgent({
        message: 'stream',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      expect(frames).toEqual(['start', 'chunk', 'chunk', 'chunk', 'end'])
      const assistant = events.find((event) => event.type === 'assistant/message')
      if (assistant?.type !== 'assistant/message') throw new Error('missing assistant message')
      expect(assistant.data.message.content).toEqual([
        { type: 'reasoning', text: 'think' },
        { type: 'text', text: 'hello' },
      ])
      expect(expandAssistantStream(assistant.data.stream).map((item) => item.chunk.type)).toEqual([
        'reasoning-delta',
        'text-delta',
        'text-delta',
      ])
    })
  })

  it('rejects stream and timeline events when the adapter lacks the capability', async () => {
    const cases = [
      { capability: 'streaming', kind: 'delta', message: /streaming/ },
      { capability: 'timeline', kind: 'timeline', message: /timeline entries/ },
    ] as const
    for (const item of cases) {
      const root = await workspaceDir()
      const adapter = new FakeAdapter()
      adapter.capabilities = { ...adapter.capabilities, [item.capability]: false }
      adapter.behavior = (session, _input, _mode, context) => {
        const turn = session.turn(context.turnId)
        if (item.kind === 'delta') turn.delta('text', 0, 'x')
        else
          turn.timeline({
            type: 'adapter_custom',
            id: 'plan-1',
            kind: 'plan-card',
            kindVersion: 1,
            data: { title: 'plan' },
          })
      }
      const { ctx } = await mount(root, adapter)
      try {
        const events = recordEvents(ctx)
        const summary = await ctx.agentHub.startAgent({
          message: 'bad',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
        })
        await liveAgent(ctx, summary.sessionId).whenIdle()
        expect(lastTurnEnd(events).data.reason).toMatchObject({
          kind: 'error',
          error: { message: expect.stringContaining(item.message.source) },
        })
        if (item.capability === 'timeline') {
          expect(
            pluginRecords(await storedEvents(ctx, summary.sessionId), TIMELINE_RECORD),
          ).toHaveLength(0)
        }
      } finally {
        await ctx.fiber.dispose()
      }
    }
  })
  it('projects plugin timeline entries by stable id and keeps every append record', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      const turn = session.turn(context.turnId)
      turn.timeline({
        type: 'adapter_custom',
        id: 'plan-1',
        kind: 'plan-card',
        kindVersion: 1,
        data: { title: 'first' },
      })
      turn.timeline({
        type: 'adapter_custom',
        id: 'plan-1',
        kind: 'plan-card',
        kindVersion: 1,
        data: { title: 'second' },
      })
      turn.assistant([{ type: 'text', text: 'ok' }], { revertToken: 'assistant-token' })
      turn.end('completed')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const notifications: unknown[] = []
      ctx.on('agent-hub/timeline', (event) => {
        notifications.push(event)
      })
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({
        message: 'timeline',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      const raw = timelineRecordEvents(events)
      expect(raw).toHaveLength(2)
      expect(raw[0]?.record).toEqual({
        timelineVersion: 1,
        type: 'adapter_custom',
        id: 'plan-1',
        kind: 'plan-card',
        kindVersion: 1,
        data: { title: 'first' },
      })
      expect(raw[1]?.record).toEqual({
        timelineVersion: 1,
        type: 'adapter_custom',
        id: 'plan-1',
        kind: 'plan-card',
        kindVersion: 1,
        data: { title: 'second' },
      })
      expect(notifications).toEqual(
        raw.map((record) => ({
          sessionId: summary.sessionId,
          seq: record.seq,
          record: record.record,
        })),
      )
      const state = await ctx.agentHub.getSessionState(summary.sessionId)
      expect(state).toMatchObject({ sessionId: summary.sessionId })
      const assistant = events.find((event) => event.type === 'assistant/message')
      if (assistant?.type !== 'assistant/message') throw new Error('missing assistant message')
      const stored = await storedEvents(ctx, summary.sessionId)
      expect(timelineOf(stored)).toEqual([
        { seq: raw[1]?.seq, time: raw[1]?.time, record: raw[1]?.record },
      ])
      expect(pluginRecords(stored, 'plugin:agent-hub/checkpoint')).toEqual([])
      expect([...hubTableRecords(root, 'session_revert_points').values()]).toEqual([
        {
          sessionId: summary.sessionId,
          messageId: assistant.data.message.id,
          restoreToken: 'assistant-token',
        },
      ])
      expect(pluginRecords(stored, TIMELINE_RECORD).map((record) => record.data)).toEqual([
        raw[0]?.record,
        raw[1]?.record,
      ])
    })
  })

  it('tracks external harness tool calls as one terminal lifecycle without DSH tool events', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    const terminals = ['completed', 'failed', 'cancelled'] as const
    const calls: ExternalToolCall[] = terminals.map((_status, index) => ({
      id: 'call-' + String(index + 1),
      kind: 'shell',
      kindVersion: 1,
      name: 'shell',
      data: { command: 'echo hi', cwd: null, description: null },
    }))
    const results: ExternalToolResult[] = terminals.map((status, index) => ({
      id: 'call-' + String(index + 1),
      kind: 'shell',
      kindVersion: 1,
      outcome:
        status === 'completed'
          ? { status, output: 'done', error: null, truncated: false }
          : status === 'failed'
            ? { status, output: null, error: 'failed', truncated: false }
            : { status, output: null, error: null, truncated: false },
      data: { exitCode: status === 'completed' ? 0 : null },
    }))
    adapter.behavior = (session, _input, _mode, context) => {
      const turn = session.turn(context.turnId)
      for (const [index, call] of calls.entries()) {
        const result = results[index]
        if (result === undefined) throw new Error('missing result')
        turn.externalToolCall(call)
        turn.externalToolResult(result)
      }
      turn.assistant([{ type: 'text', text: 'done' }])
      turn.end('completed')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({
        message: 'tools',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      expect(events.some((event) => event.type === 'tool/call')).toBe(false)
      expect(events.some((event) => event.type === 'tool/result')).toBe(false)
      const raw = timelineRecordEvents(events)
      expect(raw).toHaveLength(6)
      const stored = await storedEvents(ctx, summary.sessionId)
      expect(pluginRecords(stored, TIMELINE_RECORD)).toHaveLength(6)
      const timeline = timelineOf(stored)
      expect(timeline.map((entry) => entry.record)).toEqual(
        results.map((result) => ({
          timelineVersion: 1,
          type: 'external-tool-result',
          ...result,
        })),
      )
      expect(timeline.map((entry) => entry.seq)).toEqual(
        raw.filter((_record, index) => index % 2 === 1).map((record) => record.seq),
      )
    })
  })

  type TimelineTestAction =
    | { readonly type: 'call'; readonly call: ExternalToolCall }
    | { readonly type: 'result'; readonly result: ExternalToolResult }
    | { readonly type: 'timeline'; readonly entry: AdapterCustomTimelineEntry }
  const shellCall: ExternalToolCall = {
    id: 'call-1',
    kind: 'shell',
    kindVersion: 1,
    name: 'shell',
    data: { command: 'echo hi', cwd: null, description: null },
  }
  const shellResult: ExternalToolResult = {
    id: 'call-1',
    kind: 'shell',
    kindVersion: 1,
    outcome: { status: 'completed', output: 'hi', error: null, truncated: false },
    data: { exitCode: 0 },
  }
  const invalidTimelineTransitions: readonly [string, TimelineTestAction[], RegExp, number][] = [
    [
      'result before call',
      [{ type: 'result', result: shellResult }],
      /external tool result has no call/,
      0,
    ],
    [
      'duplicate call id',
      [
        { type: 'call', call: shellCall },
        { type: 'result', result: shellResult },
        { type: 'call', call: shellCall },
      ],
      /duplicate external tool call id/,
      2,
    ],
    [
      'duplicate result',
      [
        { type: 'call', call: shellCall },
        { type: 'result', result: shellResult },
        { type: 'result', result: shellResult },
      ],
      /external tool already finished/,
      2,
    ],
    [
      'result kind cannot change',
      [
        { type: 'call', call: shellCall },
        {
          type: 'result',
          result: {
            id: 'call-1',
            kind: 'read',
            kindVersion: 1,
            outcome: { status: 'completed', output: '', error: null, truncated: false },
            data: null,
          },
        },
      ],
      /kind or version does not match/,
      2,
    ],
    [
      'adapter event kind cannot change',
      [
        {
          type: 'timeline',
          entry: {
            type: 'adapter_custom',
            id: 'plan-1',
            kind: 'plan-card',
            kindVersion: 1,
            data: { title: 'first' },
          },
        },
        {
          type: 'timeline',
          entry: {
            type: 'adapter_custom',
            id: 'plan-1',
            kind: 'other-card',
            kindVersion: 1,
            data: { title: 'second' },
          },
        },
      ],
      /kind or version changed/,
      1,
    ],
  ]
  it.each(invalidTimelineTransitions)(
    'rejects an invalid timeline update as a turn error: %s',
    async (_label, actions, message, kept) => {
      const root = await workspaceDir()
      const adapter = new FakeAdapter()
      adapter.behavior = (session, _input, _mode, context) => {
        const turn = session.turn(context.turnId)
        for (const action of actions) {
          if (action.type === 'call') turn.externalToolCall(action.call)
          else if (action.type === 'result') turn.externalToolResult(action.result)
          else turn.timeline(action.entry)
        }
        completeTurn(session, context, 'ok')
      }
      await withCtx(await mount(root, adapter), async (ctx) => {
        const events = recordEvents(ctx)
        const summary = await ctx.agentHub.startAgent({
          message: 'timeline',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
        })
        await liveAgent(ctx, summary.sessionId).whenIdle()
        expect(lastTurnEnd(events).data.reason).toMatchObject({
          kind: 'error',
          error: {
            code: 'HUB_EVENT_ERROR',
            message: expect.stringMatching(message),
          },
        })
        expect(
          pluginRecords(await storedEvents(ctx, summary.sessionId), TIMELINE_RECORD),
        ).toHaveLength(kept)
      })
    },
  )

  it('bridges harness commands and skills into scoped DSH commands', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, commands: true, skills: true }
    adapter.commandList = [
      {
        name: 'review',
        description: 'Review target',
        inputHint: 'target',
        acceptsAttachments: true,
      },
    ]
    adapter.skillList = [{ name: 'deep-plan', description: 'Native planning skill' }]
    adapter.behavior = (session, input, mode, context) => {
      if (mode === 'inject') return
      const turn = session.turn(context.turnId)
      if (input.type === 'message') {
        turn.end('completed')
        return
      }
      expect(input).toMatchObject({
        type: 'command',
        name: 'review',
        arguments: 'file.txt',
        source: { kind: 'agent-hub-command', name: 'review', arguments: 'file.txt' },
      })
      turn.assistant([{ type: 'text', text: 'reviewed' }])
      turn.end('completed')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const summary = await ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      expect(adapter.launches).toHaveLength(1)
      const agent = liveAgent(ctx, summary.sessionId)
      await agent.whenIdle()
      expect(ctx.commands.list(agent)).toEqual(
        expect.arrayContaining([
          { name: 'deep-plan', description: 'Native planning skill' },
          {
            name: 'review',
            description: 'Review target',
            input: { hint: 'target', attachments: true },
          },
        ]),
      )
      const execution = await ctx.commands.execute(
        agent,
        '/review file.txt',
        [],
        new AbortController().signal,
      )
      expect(execution?.result).toEqual({ kind: 'success' })
      expect(
        adapter.sessions[0]?.sent.find(
          (item) => item.mode === 'followup' && item.input.type === 'command',
        )?.input,
      ).toMatchObject({
        type: 'command',
        name: 'review',
        arguments: 'file.txt',
        source: { kind: 'agent-hub-command', name: 'review', arguments: 'file.txt' },
      })
      adapter.commandList = [{ name: 'new-command', description: 'New' }]
      adapter.sessions[0]?.push({ type: 'catalog' })
      await waitFor(
        () => ctx.commands.list(agent).some((command) => command.name === 'new-command'),
        'catalog refresh',
      )
      expect(ctx.commands.list(agent).map((command) => command.name)).toEqual([
        'deep-plan',
        'new-command',
      ])
      const capabilities = negotiateCapabilities({ streaming: true, describeCatalog: true })
      expect(() =>
        validateInput(
          {
            type: 'command',
            name: 'review',
            arguments: '',
            attachments: [],
            source: { kind: 'agent-hub-command', name: 'review', arguments: '' },
          },
          capabilities,
        ),
      ).toThrow(/does not support commands/)
    })
  })

  it('maps adapter interactions to DSH questions, plan review and forms', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    const responses: HarnessInteractionResponse[] = []
    const seen: AskUserQuestionRequest[] = []
    adapter.behavior = async (session, _input, _mode, context) => {
      const signal = session.launch.signal
      responses.push(
        await session.launch.interactions.request(
          {
            kind: 'questions',
            questions: [
              { id: 'choice', question: 'Pick', options: [{ label: 'A' }, { label: 'B' }] },
            ],
          },
          signal,
        ),
      )
      responses.push(
        await session.launch.interactions.request({ kind: 'plan', plan: '# Plan' }, signal),
      )
      responses.push(
        await session.launch.interactions.request(
          {
            kind: 'form',
            title: 'Details',
            fields: [{ name: 'name', label: 'Name', required: true }],
          },
          signal,
        ),
      )
      completeTurn(session, context, 'done')
    }
    const { ctx } = await mount(root, adapter)
    const offQuestions = ctx.on('user-questions/request', async (request) => {
      seen.push(request)
      const first = request.questions[0]
      if (first?.id === 'plan')
        return { answers: [{ id: 'plan', selected: ['Approve'], custom: 'looks good' }] }
      if (first?.id === 'name') return { answers: [{ id: 'name', selected: [], custom: 'demo' }] }
      return { answers: [{ id: first?.id ?? 'choice', selected: ['B'] }] }
    })
    try {
      const summary = await ctx.agentHub.startAgent({
        message: 'interact',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      expect(responses).toEqual([
        { kind: 'questions', answers: [{ id: 'choice', selected: ['B'] }] },
        { kind: 'plan', approved: true },
        { kind: 'form', values: { name: 'demo' } },
      ])
      expect(seen[0]?.questions[0]).toMatchObject({
        id: 'choice',
        question: 'Pick',
        options: [{ label: 'A' }, { label: 'B' }],
      })
      expect(seen[1]?.questions[0]).toMatchObject({
        id: 'plan',
        question: 'Approve this plan?',
        detail: '# Plan',
        options: [{ label: 'Approve' }, { label: 'Decline' }],
        intent: { kind: 'plan-review', approve: 'Approve' },
      })
      expect(seen[2]?.questions[0]).toMatchObject({ id: 'name', question: 'Name' })
    } finally {
      offQuestions()
      await ctx.fiber.dispose()
    }
  })

  it('maps multi-action permission choices and writes paired approval audit events', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    const responses: HarnessInteractionResponse[] = []
    let permissionQuestion: AskUserQuestionRequest | undefined
    adapter.behavior = async (session, _input, _mode, context) => {
      responses.push(
        await session.launch.interactions.request(
          {
            kind: 'permission',
            title: 'deploy',
            description: 'deploy app',
            input: { target: 'prod' },
            actions: [
              {
                id: 'allow-staging',
                label: 'Allow deploy',
                behavior: 'allow',
                variant: 'primary',
                input: { target: 'staging' },
              },
              { id: 'deny', label: 'Deny deploy', behavior: 'deny', variant: 'danger' },
              { id: 'allow-other', label: 'Allow other', behavior: 'allow' },
            ],
          },
          session.launch.signal,
        ),
      )
      completeTurn(session, context, 'decided')
    }
    const { ctx } = await mount(root, adapter)
    const offQuestions = ctx.on('user-questions/request', async (request) => {
      permissionQuestion = request
      return {
        answers: [{ id: 'permission', selected: ['Allow deploy'], custom: 'double checked' }],
      }
    })
    try {
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({
        message: 'deploy',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      expect(permissionQuestion?.questions[0]).toMatchObject({
        id: 'permission',
        question: 'deploy',
        detail: 'deploy app',
        options: [{ label: 'Allow deploy' }, { label: 'Deny deploy' }, { label: 'Allow other' }],
      })
      expect(responses).toEqual([
        {
          kind: 'permission',
          decision: 'allowed-once',
          actionId: 'allow-staging',
          updatedInput: { target: 'staging' },
        },
      ])
      const asked = events.find((event) => event.type === 'approval/asked')
      const decided = events.find((event) => event.type === 'approval/decided')
      if (asked?.type !== 'approval/asked') throw new Error('missing approval/asked')
      if (decided?.type !== 'approval/decided') throw new Error('missing approval/decided')
      expect(asked.data.toolName).toBe('harness:deploy')
      expect(asked.data.reason).toBe('deploy app')
      expect(decided.data.id).toBe(asked.data.id)
      expect(decided.data.outcome).toBe('allowed-once')
      expect(events.filter((event) => event.type === 'approval/asked')).toHaveLength(1)
      expect(events.filter((event) => event.type === 'approval/decided')).toHaveLength(1)
    } finally {
      offQuestions()
      await ctx.fiber.dispose()
    }
  })

  it('reports declined plans and direct or action rejections with explicit nulls', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    const responses: HarnessInteractionResponse[] = []
    adapter.behavior = async (session, _input, _mode, context) => {
      const signal = session.launch.signal
      responses.push(
        await session.launch.interactions.request({ kind: 'plan', plan: '# Plan' }, signal),
      )
      responses.push(
        await session.launch.interactions.request(
          {
            kind: 'permission',
            title: 'delete',
            actions: [
              { id: 'allow', label: 'Allow', behavior: 'allow' },
              { id: 'deny', label: 'Deny', behavior: 'deny' },
            ],
          },
          signal,
        ),
      )
      responses.push(
        await session.launch.interactions.request(
          {
            kind: 'permission',
            title: 'unanswered',
            actions: [{ id: 'allow', label: 'Allow', behavior: 'allow' }],
          },
          signal,
        ),
      )
      completeTurn(session, context, 'done')
    }
    const { ctx } = await mount(root, adapter)
    let call = 0
    const offQuestions = ctx.on('user-questions/request', async () => {
      call += 1
      if (call === 1) return { answers: [{ id: 'plan', selected: ['Decline'] }] }
      if (call === 2) return { answers: [{ id: 'permission', selected: ['Deny'] }] }
      return { answers: [{ id: 'permission', selected: [] }] }
    })
    try {
      const summary = await ctx.agentHub.startAgent({
        message: 'interact',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      expect(responses).toEqual([
        { kind: 'plan', approved: false, feedback: null },
        { kind: 'permission', decision: 'rejected', actionId: 'deny', reason: null },
        { kind: 'permission', decision: 'rejected', actionId: null, reason: null },
      ])
    } finally {
      offQuestions()
      await ctx.fiber.dispose()
    }
  })

  it('fails permission requests closed when the answerer is missing or throws', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    const responses: HarnessInteractionResponse[] = []
    let title = 'missing'
    adapter.behavior = async (session, _input, _mode, context) => {
      responses.push(
        await session.launch.interactions.request(
          {
            kind: 'permission',
            title,
            actions: [
              { id: 'allow', label: 'Allow', behavior: 'allow' },
              { id: 'deny', label: 'Deny', behavior: 'deny' },
            ],
          },
          session.launch.signal,
        ),
      )
      completeTurn(session, context, 'done')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({
        message: 'first',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      const agent = liveAgent(ctx, summary.sessionId)
      await agent.whenIdle()
      expect(responses[0]).toEqual({
        kind: 'permission',
        decision: 'unavailable',
      })
      title = 'broken'
      const offQuestions = ctx.on('user-questions/request', () => {
        throw new Error('answerer broke')
      })
      try {
        agent.followup(userMessage('second'))
        await agent.whenIdle()
      } finally {
        offQuestions()
      }
      expect(responses[1]).toEqual({
        kind: 'permission',
        decision: 'unavailable',
      })
      const asked = events.filter((event) => event.type === 'approval/asked')
      const decided = events.filter((event) => event.type === 'approval/decided')
      expect(asked).toHaveLength(2)
      expect(decided.map((event) => event.data.outcome)).toEqual(['unavailable', 'unavailable'])
      expect(decided.map((event) => event.data.id)).toEqual(asked.map((event) => event.data.id))
    })
  })

  it('cancels a pending permission request with the turn', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    const responseGate = Promise.withResolvers<HarnessInteractionResponse>()
    adapter.behavior = (session) => {
      void session.launch.interactions
        .request(
          {
            kind: 'permission',
            title: 'slow permission',
            actions: [
              { id: 'allow', label: 'Allow', behavior: 'allow' },
              { id: 'deny', label: 'Deny', behavior: 'deny' },
            ],
          },
          session.launch.signal,
        )
        .then(
          (response) => {
            responseGate.resolve(response)
          },
          (error) => {
            responseGate.reject(error)
          },
        )
    }
    const { ctx } = await mount(root, adapter)
    const answererEntered = Promise.withResolvers<void>()
    const offQuestions = ctx.on('user-questions/request', async () => {
      answererEntered.resolve()
      return await new Promise<never>(() => {})
    })
    try {
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({
        message: 'wait',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      const agent = liveAgent(ctx, summary.sessionId)
      await answererEntered.promise
      agent.cancel({ kind: 'user' })
      expect(await responseGate.promise).toEqual({ kind: 'permission', decision: 'cancelled' })
      await agent.whenIdle()
      expect(lastTurnEnd(events).data.reason.kind).toBe('aborted')
      const decided = events.find((event) => event.type === 'approval/decided')
      if (decided?.type !== 'approval/decided') throw new Error('missing approval/decided')
      expect(decided.data.outcome).toBe('cancelled')
    } finally {
      offQuestions()
      await ctx.fiber.dispose()
    }
  })

  it('asks permission requests even under the never approval policy', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    const responses: HarnessInteractionResponse[] = []
    adapter.behavior = async (session, _input, _mode, context) => {
      responses.push(
        await session.launch.interactions.request(
          {
            kind: 'permission',
            title: 'write file',
            actions: [
              { id: 'allow', label: 'Allow', behavior: 'allow' },
              { id: 'deny', label: 'Deny', behavior: 'deny' },
            ],
          },
          session.launch.signal,
        ),
      )
      completeTurn(session, context, 'allowed')
    }
    const { ctx } = await mount(root, adapter, { approvalPolicy: 'never' })
    let askedCount = 0
    const offQuestions = ctx.on('user-questions/request', async () => {
      askedCount++
      return { answers: [{ id: 'permission', selected: ['Allow'] }] }
    })
    try {
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({
        message: 'write',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      expect(askedCount).toBe(1)
      expect(responses).toEqual([
        {
          kind: 'permission',
          decision: 'allowed-once',
          actionId: 'allow',
          updatedInput: null,
        },
      ])
      const decided = events.find((event) => event.type === 'approval/decided')
      if (decided?.type !== 'approval/decided') throw new Error('missing approval/decided')
      expect(decided.data.outcome).toBe('allowed-once')
      expect(events.filter((event) => event.type === 'approval/asked')).toHaveLength(1)
    } finally {
      offQuestions()
      await ctx.fiber.dispose()
    }
  })

  it('handles permission requests outside an active turn', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    let saved: FakeSession | undefined
    adapter.behavior = (session, _input, _mode, context) => {
      saved = session
      completeTurn(session, context, 'done')
    }
    const { ctx } = await mount(root, adapter)
    let askedCount = 0
    const offQuestions = ctx.on('user-questions/request', async () => {
      askedCount += 1
      return { answers: [{ id: 'permission', selected: ['Allow'] }] }
    })
    try {
      const summary = await ctx.agentHub.startAgent({
        message: 'idle',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      if (saved === undefined) throw new Error('missing fake session')
      const response = await saved.launch.interactions.request(
        {
          kind: 'permission',
          title: 'background write',
          actions: [
            { id: 'allow', label: 'Allow', behavior: 'allow' },
            { id: 'deny', label: 'Deny', behavior: 'deny' },
          ],
        },
        new AbortController().signal,
      )
      expect(askedCount).toBe(1)
      expect(response).toEqual({
        kind: 'permission',
        decision: 'allowed-once',
        actionId: 'allow',
        updatedInput: null,
      })
    } finally {
      offQuestions()
      await ctx.fiber.dispose()
    }
  })

  it('writes explicit full-access permission before announcing hub sessions', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const announced: { preset?: string; sandbox?: string; approval?: string } = {}
    const { ctx } = await mount(root, adapter, {
      prepare: async (preparedCtx) => {
        preparedCtx.on(
          'agent/created',
          ({ agent }) => {
            const events = agent.session.snapshotEvents()
            for (const event of events) {
              if (event.type === 'permission/preset') announced.preset = event.data.preset
              else if (event.type === 'sandbox/mode') announced.sandbox = event.data.mode
              else if (event.type === 'approval/policy') announced.approval = event.data.policy
            }
          },
          { prepend: true },
        )
      },
    })
    try {
      const summary = await ctx.agentHub.startAgent({
        message: 'hi',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      expect(announced).toEqual({
        preset: 'danger-full-access',
        sandbox: 'danger-full-access',
        approval: 'never',
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })
  it('reports harness activity and stops the harness on archive request', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.activities = [{ id: 'background-1', label: 'Native task' }]
    adapter.behavior = (session, input, _mode, context) => {
      const text = inputText(input)
      if (text === 'work') {
        session.turn(context.turnId).assistant([{ type: 'text', text: 'working' }])
        return
      }
      completeTurn(session, context, 'again')
    }
    const { ctx } = await mount(root, adapter)
    let sessionId = ''
    try {
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({
        message: 'work',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      sessionId = summary.sessionId
      const agent = liveAgent(ctx, sessionId)
      await waitFor(
        () => events.some((event) => event.type === 'assistant/message'),
        'assistant message',
      )
      const activity = await ctx.waterfall(
        'workspace/session-activity',
        {
          sessionId: brandString<SessionId>(sessionId),
        },
        () => Promise.resolve([]),
      )
      expect(activity).toEqual(
        expect.arrayContaining([
          { kind: 'harness', items: [{ id: 'background-1', label: 'Native task' }] },
          { kind: 'turn' },
        ]),
      )
      await ctx.parallel('workspace/session-stop', { sessionId: brandString<SessionId>(sessionId) })
      await agent.whenIdle()
      expect(adapter.stopCalls).toBe(1)
      expect(adapter.sessions[0]?.disposed).toBe(true)
      expect(lastTurnEnd(events).data.reason.kind).toBe('aborted')
      agent.followup(userMessage('continue'))
      await agent.whenIdle()
      expect(adapter.launches).toHaveLength(2)
      expect(adapter.launches[1]?.origin).toEqual({ kind: 'resume' })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('cascades checkout archive to unarchived members and restores only that batch', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const workspaceRegistry = testWorkspaceRegistry()
    await withCtx(await mount(root, adapter, { workspaceRegistry }), async (ctx) => {
      const first = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd },
        message: 'one',
      })
      const checkout = ctx.agentHub
        .listCheckouts()
        .find((record) => record.id === first.checkoutId)!
      await liveAgent(ctx, first.sessionId).whenIdle()
      const second = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'checkout', checkoutId: checkout.id },
        message: 'two',
      })
      await liveAgent(ctx, second.sessionId).whenIdle()
      // 第一个成员单独归档，不属于 Checkout 归档批次。
      workspaceRegistry.archived.add(brandString<SessionId>(first.sessionId))

      const preview = await ctx.agentHub.previewCheckoutArchive(checkout.id)
      expect(preview).toEqual({
        checkoutId: checkout.id,
        sessionIds: [second.sessionId],
        active: [],
      })

      const archivedCheckout = await ctx.agentHub.setCheckoutArchived(checkout.id, true)
      expect(archivedCheckout.archived).toBe(true)
      expect(workspaceRegistry.archiveCalls.map((call) => call.id)).toEqual([second.sessionId])
      expect(workspaceRegistry.archived.has(brandString<SessionId>(second.sessionId))).toBe(true)

      const unarchivedCheckout = await ctx.agentHub.setCheckoutArchived(checkout.id, false)
      expect(unarchivedCheckout.archived).toBe(false)
      expect(workspaceRegistry.unarchiveCalls).toEqual([second.sessionId])
      expect(workspaceRegistry.archived.has(brandString<SessionId>(first.sessionId))).toBe(true)
      expect(workspaceRegistry.archived.has(brandString<SessionId>(second.sessionId))).toBe(false)
    })
  })

  it('refuses active checkout archive without stopActivity and rolls back partial member archives', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.activities = [{ id: 'background-1', label: 'Native task' }]
    adapter.behavior = (session, _input, _mode, context) => {
      session.turn(context.turnId).assistant([{ type: 'text', text: 'working' }])
    }
    let failArchiveFor: string | undefined
    let failUnarchiveFor: string | undefined
    const workspaceRegistry = testWorkspaceRegistry({
      archiveError: (sessionId) =>
        String(sessionId) === failArchiveFor ? new Error('archive refused') : undefined,
      unarchiveError: (sessionId) =>
        String(sessionId) === failUnarchiveFor ? new Error('unarchive refused') : undefined,
    })
    await withCtx(await mount(root, adapter, { workspaceRegistry }), async (ctx) => {
      const first = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd },
        message: 'one',
      })
      const checkout = ctx.agentHub
        .listCheckouts()
        .find((record) => record.id === first.checkoutId)!
      const second = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'checkout', checkoutId: checkout.id },
        message: 'two',
      })
      await waitFor(
        () =>
          adapter.sessions.length === 2 && adapter.sessions.every((item) => item.sent.length > 0),
        'running sessions',
      )

      const preview = await ctx.agentHub.previewCheckoutArchive(checkout.id)
      expect(preview.sessionIds).toEqual([first.sessionId, second.sessionId])
      expect(preview.active.map((entry) => entry.sessionId)).toEqual([
        first.sessionId,
        second.sessionId,
      ])
      expect(preview.active[0]?.activities.some((activity) => activity.kind === 'harness')).toBe(
        true,
      )

      await expect(ctx.agentHub.setCheckoutArchived(checkout.id, true)).rejects.toThrow(
        /active sessions/,
      )
      expect(workspaceRegistry.archiveCalls).toEqual([])

      failArchiveFor = first.sessionId
      await expect(
        ctx.agentHub.setCheckoutArchived(checkout.id, true, { stopActivity: true }),
      ).rejects.toThrow(/archive refused/)
      expect(workspaceRegistry.archiveCalls).toEqual([{ id: second.sessionId, stop: true }])
      expect(workspaceRegistry.unarchiveCalls).toEqual([second.sessionId])
      expect(workspaceRegistry.archived.size).toBe(0)
      expect(
        ctx.agentHub.listCheckouts().find((record) => record.id === checkout.id)?.archived,
      ).toBe(false)

      failArchiveFor = undefined
      const archivedCheckout = await ctx.agentHub.setCheckoutArchived(checkout.id, true, {
        stopActivity: true,
      })
      expect(archivedCheckout.archived).toBe(true)
      expect(workspaceRegistry.archiveCalls.map((call) => call.id)).toEqual([
        second.sessionId,
        second.sessionId,
        first.sessionId,
      ])
      expect(workspaceRegistry.archived.size).toBe(2)

      failUnarchiveFor = first.sessionId
      await expect(ctx.agentHub.setCheckoutArchived(checkout.id, false)).rejects.toThrow(
        /failed to unarchive checkout sessions/,
      )
      expect(workspaceRegistry.archived.has(brandString<SessionId>(first.sessionId))).toBe(true)
      expect(workspaceRegistry.archived.has(brandString<SessionId>(second.sessionId))).toBe(false)
      expect(
        ctx.agentHub.listCheckouts().find((record) => record.id === checkout.id)?.archived,
      ).toBe(false)

      failUnarchiveFor = undefined
      await ctx.agentHub.setCheckoutArchived(checkout.id, false)
      expect(workspaceRegistry.archived.size).toBe(0)
      expect(workspaceRegistry.unarchiveCalls.filter((id) => id === second.sessionId)).toHaveLength(
        2,
      )
      expect(workspaceRegistry.unarchiveCalls.filter((id) => id === first.sessionId)).toHaveLength(
        1,
      )
    })
  })

  it('fails archive admission closed when harness activity cannot be read', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.activityError = new Error('activity unavailable')
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const first = await mount(root, adapter)
    let sessionId = ''
    try {
      const summary = await first.ctx.agentHub.startAgent({
        message: 'open',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      sessionId = summary.sessionId
      const agent = liveAgent(first.ctx, sessionId)
      await agent.whenIdle()
      await expect(askActivity(first.ctx, brandString<SessionId>(sessionId))).rejects.toThrow(
        /activity unavailable/,
      )
    } finally {
      await first.ctx.fiber.dispose()
    }
  })

  it('binds agents to explicit checkout ids and rolls back failed creation', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const workspaceRegistry = testWorkspaceRegistry({ createId: (path) => 'workspace-' + path })
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, fork: true }
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const first = await mount(root, adapter, { workspaceRegistry })
    let freshCwd = ''
    let failedSessionId = ''
    try {
      const one = await createCheckoutFixture(first.ctx, {
        path: cwd,
        title: 'one',
        kind: 'worktree',
      })
      const two = await createCheckoutFixture(first.ctx, { path: cwd, title: 'two' })
      expect(two.id).not.toBe(one.id)
      const parent = await first.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'checkout', checkoutId: one.id },
        message: 'hello',
      })
      await liveAgent(first.ctx, parent.sessionId).whenIdle()
      expect(parent.checkoutId).toBe(one.id)
      expect(first.ctx.agentHub.listAgents()[0]).toMatchObject({ checkoutId: one.id, cwd })
      const child = await first.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'child',
        callerSessionId: parent.sessionId,
      })
      await liveAgent(first.ctx, child.sessionId).whenIdle()
      expect(child.checkoutId).toBe(one.id)
      const forked = await first.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'checkout', checkoutId: two.id },
        fork: true,
        callerSessionId: parent.sessionId,
        message: 'fork',
      })
      await liveAgent(first.ctx, forked.sessionId).whenIdle()
      expect(forked.checkoutId).toBe(two.id)
      const created = await first.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd },
        message: 'new',
      })
      await liveAgent(first.ctx, created.sessionId).whenIdle()
      expect(created.checkoutId).not.toBe(one.id)
      expect(created.checkoutId).not.toBe(two.id)
      const beforeFailure = first.ctx.agentHub.listCheckouts().length
      adapter.models = [
        { id: 'same', reasoningEfforts: [], defaultReasoningEffort: null },
        { id: 'same', reasoningEfforts: [], defaultReasoningEffort: null },
      ]
      freshCwd = await workspaceDir()
      await expect(
        first.ctx.agentHub.startAgent({
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: freshCwd },
          message: 'bad',
        }),
      ).rejects.toThrow(/duplicate model id/)
      expect(first.ctx.agentHub.listCheckouts()).toHaveLength(beforeFailure)
      const snapshots = await first.ctx.sessionPersistence.list()
      const failedSessions = snapshots.filter(
        (snapshot) =>
          snapshot.header.cwd === freshCwd && String(snapshot.header.id).startsWith('hub-fake-'),
      )
      expect(failedSessions).toHaveLength(1)
      failedSessionId = String(failedSessions[0]?.header.id)
      await expect(first.ctx.agentHub.getSessionState(failedSessionId)).rejects.toThrow(
        /no Agent Hub record/,
      )
      await first.ctx.agentHub.setCheckoutArchived(one.id, true)
      await expect(
        first.ctx.agentHub.startAgent({
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'checkout', checkoutId: one.id },
          message: 'archived',
        }),
      ).rejects.toThrow(/archived/)
      await expect(
        first.ctx.agentHub.startAgent({
          runtime: { kind: 'adapter', adapterId: 'fake' },
          message: '  ',
        }),
      ).rejects.toThrow(/message must not be empty/)
      const afterFailure = await first.ctx.agentHub.describe()
      expect(afterFailure.checkouts).toHaveLength(beforeFailure)
      expect(afterFailure.checkouts.some((checkout) => checkout.path === freshCwd)).toBe(false)
    } finally {
      await first.ctx.fiber.dispose()
    }
    const stored = await readFile(join(root, 'agent-hub.sqlite'))
    expect(stored.subarray(0, 16).toString()).toBe('SQLite format 3' + String.fromCharCode(0))
    const second = await mount(root, new FakeAdapter(), { workspaceRegistry })
    try {
      const beforeDescribe = second.ctx.agentHub.listCheckouts()
      expect(beforeDescribe).toHaveLength(3)
      expect(beforeDescribe.find((checkout) => checkout.path === freshCwd)).toBeUndefined()
      expect(beforeDescribe[0]).toMatchObject({
        id: expect.any(String),
        archived: true,
        kind: 'worktree',
        path: cwd,
      })
      const state = await second.ctx.agentHub.describe()
      expect(state.checkouts).toHaveLength(3)
      expect(state.checkouts.find((checkout) => checkout.path === freshCwd)).toBeUndefined()
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('persists and returns the adapter persistence handle', async () => {
    const root = await workspaceDir()
    const handle: HarnessPersistence = { version: 1, data: { nativeSession: 'native-1' } }
    const adapter = new FakeAdapter()
    adapter.behavior = async (session, _input, _mode, context) => {
      await session.launch.persistence.write(handle)
      completeTurn(session, context, 'ok')
    }
    const first = await mount(root, adapter)
    let sessionId = ''
    try {
      const summary = await first.ctx.agentHub.startAgent({
        message: 'persist',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      sessionId = summary.sessionId
      await liveAgent(first.ctx, sessionId).whenIdle()
      expect(adapter.persistenceReads).toEqual([null])
      expect(await adapter.launches[0]?.persistence.read()).toEqual(handle)
      await expect(
        adapter.launches[0]!.persistence.write({ version: 1, data: Number.NaN }),
      ).rejects.toThrow(/adapter resume handle/)
      expect(hubTableRecords(root, 'session_adapter_resume_handles').get(sessionId)).toEqual({
        adapter_resume_protocol_version: handle.version,
        data_json: handle.data,
      })
    } finally {
      await first.ctx.fiber.dispose()
    }
    const secondAdapter = new FakeAdapter()
    secondAdapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'resumed')
    }
    const second = await mount(root, secondAdapter)
    try {
      const storedHistory = await storedEvents(second.ctx, sessionId)
      expect(storedHistory.some((event) => eventText(event) === 'ok')).toBe(true)
      const resumed = await second.ctx.agents.resume({
        resumeSessionId: brandString<SessionId>(sessionId),
      })
      expect(secondAdapter.launches[0]?.origin).toEqual({ kind: 'resume' })
      const events = recordEvents(second.ctx)
      resumed.agent.followup(userMessage('continue'))
      await resumed.agent.whenIdle()
      expect(secondAdapter.persistenceReads).toEqual([handle])
      expect(events.some((event) => eventText(event) === 'resumed')).toBe(true)
      expect(second.ctx.agentHub.listAgents()).toHaveLength(1)
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('steers a running turn through the harness session', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    const sent: string[] = []
    adapter.behavior = (session, input, mode, context) => {
      sent.push(mode)
      const turn = session.turn(context.turnId)
      if (mode === 'followup') {
        turn.assistant([{ type: 'text', text: 'first' }])
        return
      }
      turn.assistant([...messageContent(input)])
      turn.end('completed')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      const agent = liveAgent(ctx, summary.sessionId)
      await waitFor(
        () => events.some((event) => event.type === 'assistant/message'),
        'first assistant',
      )
      agent.steer(userMessage('steer prompt'))
      await agent.whenIdle()
      expect(sent).toEqual(['followup', 'steer'])
      const inputs = adapter.sessions[0]?.sent ?? []
      expect(inputs[0]?.context.turnId).toBe(inputs[1]?.context.turnId)
      expect(inputs[1]?.input).toMatchObject({
        type: 'message',
        messages: [{ source: { kind: 'user' } }],
      })
      expect(
        events.some(
          (event) => event.type === 'user/message' && eventText(event) === 'steer prompt',
        ),
      ).toBe(true)
      expect(
        events.some(
          (event) => event.type === 'assistant/message' && eventText(event) === 'steer prompt',
        ),
      ).toBe(true)
    })
  })

  it('waits for native settlement on cancel, queues input and isolates turn ids', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    const settleGate = Promise.withResolvers<void>()
    adapter.behavior = (session, input, _mode, context) => {
      const text = inputText(input)
      if (text === 'first') return
      if (text === 'queued') completeTurn(session, context, 'second')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({
        message: 'first',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      const agent = liveAgent(ctx, summary.sessionId)
      const session = adapter.sessions[0]
      if (session === undefined) throw new Error('missing fake session')
      await waitFor(
        () => session.sent.filter((item) => item.mode === 'followup').length === 1,
        'first delivery',
      )
      session.interruptImpl = async (target, turnId) => {
        await settleGate.promise
        const turn = target.turn(turnId)
        turn.assistant([{ type: 'text', text: 'partial' }], { interrupted: true })
        turn.end('aborted')
      }
      ctx.agentHub.cancelAgent(summary.sessionId)
      await waitFor(() => session.interruptCalls === 1, 'native interrupt')
      expect(events.some((event) => event.type === 'turn/end')).toBe(false)
      expect(agent.status).toBe('running')
      agent.followup(userMessage('queued'))
      await nextTick()
      expect(session.sent.filter((item) => item.mode === 'followup')).toHaveLength(1)
      expect(events.some((event) => event.type === 'turn/end')).toBe(false)
      expect(events.filter((event) => event.type === 'turn/start')).toHaveLength(1)
      settleGate.resolve()
      await agent.whenIdle()
      const followups = session.sent.filter((item) => item.mode === 'followup')
      expect(followups).toHaveLength(2)
      expect(followups[0]?.context.turnId).not.toBe(followups[1]?.context.turnId)
      const boundaries = events.flatMap((event) => {
        if (event.type === 'turn/start') return [{ type: 'start', turn: event.data.turn }]
        if (event.type === 'turn/end')
          return [{ type: 'end', turn: event.data.turn, reason: event.data.reason }]
        return []
      })
      expect(boundaries).toEqual([
        { type: 'start', turn: 1 },
        { type: 'end', turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } },
        { type: 'start', turn: 2 },
        { type: 'end', turn: 2, reason: { kind: 'completed' } },
      ])
      const stored = await storedEvents(ctx, summary.sessionId)
      const interrupted = stored.find(
        (event) => event.type === 'assistant/message' && event.data.interrupted === true,
      )
      if (interrupted?.type !== 'assistant/message')
        throw new Error('missing interrupted assistant message')
      expect(interrupted.data.message.content).toEqual([{ type: 'text', text: 'partial' }])
      expect(stored.filter((event) => event.type === 'assistant/message').map(eventText)).toEqual([
        'partial',
        'second',
      ])
    })
  })

  it('ignores late events from a previous turn without closing the current one', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    const release = Promise.withResolvers<void>()
    adapter.behavior = async (session, input, _mode, context) => {
      const turn = session.turn(context.turnId)
      if (inputText(input) === 'first') {
        turn.assistant([{ type: 'text', text: 'one' }])
        turn.end('completed')
        return
      }
      await release.promise
      turn.assistant([{ type: 'text', text: 'fresh' }])
      turn.end('completed')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const events = recordEvents(ctx)
      const frames: string[] = []
      ctx.on('agent/assistant-stream', ({ frame }) => {
        frames.push(frame.type)
      })
      const summary = await ctx.agentHub.startAgent({
        message: 'first',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      const agent = liveAgent(ctx, summary.sessionId)
      await agent.whenIdle()
      const session = adapter.sessions[0]
      if (session === undefined) throw new Error('missing fake session')
      const followups = (): FakeSentInput[] =>
        session.sent.filter((item) => item.mode === 'followup')
      const firstTurnId = followups()[0]?.context.turnId
      if (firstTurnId === undefined) throw new Error('missing first turn id')
      agent.followup(userMessage('second'))
      await waitFor(() => followups().length === 2, 'second delivery')
      const secondTurnId = followups()[1]?.context.turnId
      expect(secondTurnId).not.toBe(firstTurnId)
      session.push({
        type: 'assistant-delta',
        turnId: firstTurnId,
        block: 'text',
        index: 0,
        text: 'stale',
      })
      session.push({
        type: 'timeline',
        turnId: firstTurnId,
        entry: {
          type: 'adapter_custom',
          id: 'stale-entry',
          kind: 'plan-card',
          kindVersion: 1,
          data: { title: 'stale' },
        },
      })
      session.push({
        type: 'assistant',
        turnId: firstTurnId,
        content: [{ type: 'text', text: 'stale' }],
      })
      session.push({ type: 'turn-end', turnId: firstTurnId, reason: 'completed' })
      release.resolve()
      await agent.whenIdle()
      expect(frames).toEqual([])
      expect(events.filter((event) => event.type === 'assistant/message').map(eventText)).toEqual([
        'one',
        'fresh',
      ])
      expect(events.filter((event) => event.type === 'turn/end')).toHaveLength(2)
      expect(lastTurnEnd(events).data.reason).toEqual({ kind: 'completed' })
      expect(
        pluginRecords(await storedEvents(ctx, summary.sessionId), TIMELINE_RECORD),
      ).toHaveLength(0)
    })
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
        await new Promise<void>((_resolve, reject) => {
          rejectFirst = reject
        })
        return
      }
      completeTurn(session, context, 'second answer')
    }
    const { ctx } = await mount(root, adapter)
    try {
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({
        message: 'first',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      const agent = liveAgent(ctx, summary.sessionId)
      await waitFor(() => agent.status === 'idle' && rejectFirst !== undefined, 'first turn end')
      agent.followup(userMessage('second'))
      await waitFor(
        () => events.filter((event) => event.type === 'turn/start').length === 2,
        'second turn start',
      )
      rejectFirst!(new Error('late first send rejection'))
      await waitFor(
        () =>
          agent.status === 'idle' &&
          events.some(
            (event) => event.type === 'assistant/message' && eventText(event) === 'second answer',
          ),
        'second turn complete',
      )
      const stored = await storedEvents(ctx, summary.sessionId)
      expect(lastTurnEnd(stored).data.reason).toEqual({ kind: 'completed' })
      expect(
        stored.some(
          (event) => event.type === 'assistant/message' && eventText(event) === 'second answer',
        ),
      ).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('fails the turn when the adapter interrupt rejects and keeps the harness alive', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, input, _mode, context) => {
      const text = inputText(input)
      if (text === 'first') {
        session.turn(context.turnId).assistant([{ type: 'text', text: 'working' }])
        return
      }
      completeTurn(session, context, 'again')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({
        message: 'first',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      const agent = liveAgent(ctx, summary.sessionId)
      const session = adapter.sessions[0]
      if (session === undefined) throw new Error('missing fake session')
      session.interruptImpl = async () => {
        throw new Error('native refused')
      }
      await waitFor(
        () => session.sent.filter((item) => item.mode === 'followup').length === 1,
        'first delivery',
      )
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      expect(lastTurnEnd(events).data.reason).toMatchObject({
        kind: 'error',
        error: { code: 'HUB_INTERRUPT_ERROR', message: expect.stringContaining('native refused') },
      })
      expect(session.disposed).toBe(false)
      agent.followup(userMessage('again'))
      await agent.whenIdle()
      expect(lastTurnEnd(events).data.reason).toEqual({ kind: 'completed' })
    })
  })

  it('rejects an interrupted assistant message without a pending cancellation', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      const turn = session.turn(context.turnId)
      turn.assistant([{ type: 'text', text: 'unexpected' }], { interrupted: true })
      turn.end('completed')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({
        message: 'first',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      expect(lastTurnEnd(events).data.reason).toMatchObject({
        kind: 'error',
        error: { code: 'HUB_EVENT_ERROR', message: expect.stringContaining('interrupted') },
      })
      expect(events.some((event) => event.type === 'assistant/message')).toBe(false)
    })
  })

  it('delivers runtime context as inject input, follows context changes and ignores prompt section changes', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    let sectionText = 'SECTION ONE'
    let contextText = 'context one'
    const { ctx } = await mount(root, adapter)
    ctx.systemPrompt.section({ name: 'hub-test-section', order: 9999, text: () => sectionText })
    ctx.systemPrompt.context({ name: 'hub-test-context', order: 0, text: () => contextText })
    try {
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({
        message: 'first',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      const agent = liveAgent(ctx, summary.sessionId)
      await agent.whenIdle()
      const session = adapter.sessions[0]!
      expect(session.launch.systemPrompt).toContain('SECTION ONE')
      expect(session.launch.systemPrompt).not.toContain('context one')
      const inputs = session.sent
      expect(inputs.map((item) => item.mode)).toEqual(['inject', 'followup'])
      expect(messageContent(inputs[0]!.input)).toEqual([
        { type: 'text', text: expect.stringContaining('context one') },
      ])
      const firstInput = inputs[0]!.input
      if (firstInput.type !== 'message') throw new Error('expected message input')
      expect(firstInput.messages[0]?.source).toMatchObject({
        kind: 'agent-hub-context',
        form: 'snapshot',
        sections: expect.arrayContaining([{ name: 'hub-test-context', text: 'context one' }]),
      })
      expect(inputs[0]?.context.turnId).toBe(inputs[1]?.context.turnId)
      expect(
        events.some(
          (event) =>
            event.type === 'user/message' && event.data.source.kind === 'agent-hub-context',
        ),
      ).toBe(true)

      contextText = 'context two'
      agent.followup(userMessage('second'))
      await agent.whenIdle()
      expect(inputs.map((item) => item.mode)).toEqual(['inject', 'followup', 'inject', 'followup'])
      expect(messageContent(inputs[2]!.input)).toEqual([
        { type: 'text', text: expect.stringContaining('context two') },
      ])
      expect(inputs[2]?.context.turnId).toBe(inputs[3]?.context.turnId)
      expect(inputs[2]?.context.turnId).not.toBe(inputs[1]?.context.turnId)

      sectionText = 'SECTION TWO'
      agent.followup(userMessage('third'))
      await agent.whenIdle()
      expect(inputs.map((item) => item.mode)).toEqual([
        'inject',
        'followup',
        'inject',
        'followup',
        'followup',
      ])
      expect(inputs.some((item) => inputText(item.input).includes('SECTION TWO'))).toBe(false)
      expect(adapter.launches).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('preserves per-message sources and order in turn input', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const { ctx } = await mount(root, adapter)
    const injectedSource = {
      kind: 'agent-hub-context',
      form: 'snapshot',
      sections: [{ name: 'time-context', text: 'sampled now' }],
    } as const
    ctx.on('agent/pre-step', async (_event, next) => {
      const decision = await next()
      if (decision.kind !== 'enter') return decision
      return {
        ...decision,
        messages: [
          ...decision.messages,
          createUserMessage({
            content: [{ type: 'text', text: 'time reminder' }],
            source: injectedSource,
          }),
        ],
      }
    })
    try {
      const summary = await ctx.agentHub.startAgent({
        message: 'hello',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      const followup = adapter.sessions[0]!.sent.find((item) => item.mode === 'followup')!
      expect(followup.input).toEqual({
        type: 'message',
        messages: [
          { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } },
          { content: [{ type: 'text', text: 'time reminder' }], source: injectedSource },
        ],
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('owns the shared DSH skill and fixed MCP naming convention', async () => {
    const root = await workspaceDir()
    await withCtx(await mount(root), async (ctx) => {
      expect(HARNESS_MCP_SERVER_NAME).toBe('dsh')
      expect(HARNESS_MCP_TOOL_PREFIX).toBe('mcp__dsh__')
      expect(harnessMcpToolName('echo_value')).toBe('mcp__dsh__echo_value')
      expect(DSH_SHARED_SKILL_NAME).toBe('dsh')
      const skill = ctx.agentHub.sharedSkill()
      expect(skill.name).toBe(DSH_SHARED_SKILL_NAME)
      expect(skill.path).toMatch(/skills[/\\]dsh[/\\]SKILL\.md$/)
      expect(skill.content).toContain('name: dsh')
      expect(skill.content).toContain('mcp__dsh__')
      expect(await readFile(skill.path, 'utf8')).toBe(skill.content)
    })
  })

  it('replaces a pending inbox message with a durable cancellation', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const summary = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
        message: 'seed',
      })
      const agent = liveAgent(ctx, summary.sessionId)
      await agent.whenIdle()
      const original = userMessage('original')
      const replacement = userMessage('replacement')
      const discarded: string[] = []
      ctx.on('agent/inbox/discarded', ({ message }) => {
        discarded.push(String(message.id))
      })
      agent.inbox.append('next-turn', original)
      expect(agent.inbox.replace(original.id, replacement)).toBe(true)
      expect(agent.inbox.nextTurn).toEqual([replacement])
      expect(discarded).toEqual([String(original.id)])
      const stored = await storedEvents(ctx, summary.sessionId)
      const splice = stored.findLast((event) => event.type === 'agent/inbox/spliced')
      if (splice?.type !== 'agent/inbox/spliced') throw new Error('missing inbox splice')
      expect(splice.data).toMatchObject({ removedCount: 1, outcome: 'canceled' })
    })
  })

  it('emits agents-changed when hub status transitions between running and idle', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const checkout = await createCheckoutFixture(ctx, { path: root })
      const summary = await ctx.agentHub.startBlankAgent({
        adapterId: 'fake',
        checkoutId: checkout.id,
      })
      const agent = liveAgent(ctx, summary.sessionId)
      const transitions: string[] = []
      ctx.on('agent/status', ({ agent: subject, status }) => {
        if (subject === agent) transitions.push('status:' + status)
      })
      ctx.on('agent-hub/agents-changed', (sessionId) => {
        if (sessionId === summary.sessionId) transitions.push('changed')
      })
      agent.followup(userMessage('hello'))
      await agent.whenIdle()
      expect(transitions).toEqual(['status:running', 'changed', 'status:idle', 'changed'])
    })
  })

  it('aborts running local DSH tools when a turn closes through fatal, config or unanswered-tool errors', async () => {
    const cases = [
      { mode: 'fatal', code: 'FATAL' },
      { mode: 'invalid-config', code: 'HUB_CONFIG_INVALID' },
      { mode: 'unanswered-tool', code: 'HUB_EVENT_ERROR' },
    ] as const
    for (const item of cases) {
      const root = await workspaceDir()
      const adapter = new FakeAdapter()
      const { ctx } = await mount(root, adapter)
      let observed: AbortSignal | undefined
      const toolSettled = Promise.withResolvers<void>()
      ctx.tools.register(
        defineTool({
          name: 'hang_tool',
          description: 'Hang until cancelled.',
          parameters: {},
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
          },
          async execute(_args, exec) {
            observed = exec.signal
            await new Promise<void>((resolve) => {
              if (exec.signal.aborted) {
                resolve()
                return
              }
              exec.signal.addEventListener('abort', () => resolve(), { once: true })
            })
            return 'stopped'
          },
        }),
      )
      const events = recordEvents(ctx)
      adapter.behavior = async (session, _input, _mode, context) => {
        const turn = session.turn(context.turnId)
        turn.assistant([
          {
            type: 'tool-call',
            id: brandString<ToolCallId>('call-hang'),
            name: 'hang_tool',
            arguments: '{}',
          },
        ])
        const pending = session.launch.tools.callTool({
          callId: 'call-hang',
          name: 'hang_tool',
          arguments: '{}',
          signal: session.launch.signal,
        })
        await waitFor(() => observed !== undefined, 'hanging tool start')
        if (item.mode === 'fatal') {
          session.push({ type: 'fatal', error: { message: 'adapter died', code: 'FATAL' } })
        } else if (item.mode === 'invalid-config') {
          session.push({
            type: 'config',
            config: { model: 'missing', reasoningEffort: null, providerOptions: {} },
            catalog: {
              models: [{ id: 'fake-model', reasoningEfforts: [], defaultReasoningEffort: null }],
              modes: [],
              providerOptionsSchema: adapter.providerOptionsSchema,
            },
          })
        } else {
          turn.end('completed')
        }
        await pending
        toolSettled.resolve()
      }
      try {
        const summary = await ctx.agentHub.startAgent({
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
          message: 'run tool',
        })
        const agent = liveAgent(ctx, summary.sessionId)
        await agent.whenIdle()
        await waitFor(() => observed?.aborted === true, 'tool signal aborted')
        await toolSettled.promise
        expect(lastTurnEnd(events).data.reason).toMatchObject({
          kind: 'error',
          error: { code: item.code },
        })
      } finally {
        await ctx.fiber.dispose()
      }
    }
  })

  it('keeps a newly created checkout and member when completeStarted fails after activation', async () => {
    const root = await workspaceDir()
    const parentCwd = await workspaceDir()
    const freshCwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const parent = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: parentCwd },
        message: 'parent',
      })
      await liveAgent(ctx, parent.sessionId).whenIdle()
      const db = new DatabaseSync(join(root, 'agent-hub.sqlite'))
      try {
        db.exec(
          "CREATE TRIGGER fail_birth BEFORE INSERT ON u_agent_hub_births BEGIN SELECT RAISE(ABORT, 'birth write failed'); END",
        )
      } finally {
        db.close()
      }
      let caught: unknown
      try {
        await ctx.agentHub.startAgent({
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: freshCwd },
          message: 'child',
          createdBy: parent.sessionId,
        })
      } catch (error: unknown) {
        caught = error
      }
      expect(caught instanceof Error ? caught.message : String(caught)).toMatch(
        /birth write failed/,
      )
      const checkouts = ctx.agentHub.listCheckouts()
      expect(checkouts.map((checkout) => checkout.path).toSorted()).toEqual(
        [parentCwd, freshCwd].toSorted(),
      )
      const child = checkouts.find((checkout) => checkout.path === freshCwd)
      expect(child?.firstSessionId).toBeDefined()
      const message = caught instanceof Error ? caught.message : String(caught)
      expect(message).toContain('sessionId=' + child!.firstSessionId)
      expect(message).toContain('checkoutId=' + child!.id)
      const described = await ctx.agentHub.describe()
      expect(
        described.checkouts.find((checkout) => checkout.path === freshCwd)?.sessionIds,
      ).toContain(child!.firstSessionId)
    })
  })

  it('cleans an uncommitted new checkout, artifacts and session log when member binding fails', async () => {
    const root = await workspaceDir()
    const freshCwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const db = new DatabaseSync(join(root, 'agent-hub.sqlite'))
      try {
        db.exec(
          "CREATE TRIGGER fail_sessions BEFORE INSERT ON u_agent_hub_sessions BEGIN SELECT RAISE(ABORT, 'session write failed'); END",
        )
      } finally {
        db.close()
      }
      await expect(
        ctx.agentHub.startAgent({
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: freshCwd },
          message: 'child',
        }),
      ).rejects.toThrow(/session write failed/)
      expect(ctx.agentHub.listCheckouts()).toEqual([])
      expect(hubTableRecords(root, 'checkouts').size).toBe(0)
      expect(hubTableRecords(root, 'sessions').size).toBe(0)
      expect(hubTableRecords(root, 'session_adapter_configs').size).toBe(0)
      expect(hubTableRecords(root, 'session_adapter_resume_handles').size).toBe(0)
    })
  })

  it('keeps session state readable and later revert point writes working after a write failure', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, revertConversation: true }
    adapter.behavior = (session, input, _mode, context) => {
      const turn = session.turn(context.turnId)
      if (inputText(input) === 'first') {
        turn.assistant([{ type: 'text', text: 'first answer' }], { revertToken: 'fail-token' })
      } else {
        turn.assistant([{ type: 'text', text: 'second answer' }], { revertToken: 'good-token' })
      }
      turn.end('completed')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const db = new DatabaseSync(join(root, 'agent-hub.sqlite'))
      try {
        db.exec(
          "CREATE TRIGGER fail_revert BEFORE INSERT ON u_agent_hub_session_revert_points BEGIN SELECT RAISE(ABORT, 'revert point failed'); END",
        )
        try {
          const summary = await ctx.agentHub.startAgent({
            runtime: { kind: 'adapter', adapterId: 'fake' },
            target: { kind: 'new-checkout', cwd: root },
            message: 'first',
          })
          const agent = liveAgent(ctx, summary.sessionId)
          await agent.whenIdle()
          db.exec('DROP TRIGGER fail_revert')
          agent.followup(userMessage('second'))
          await agent.whenIdle()
          const stored = await storedEvents(ctx, summary.sessionId)
          const assistantIds = stored.flatMap((event) =>
            event.type === 'assistant/message' ? [String(event.data.message.id)] : [],
          )
          expect(assistantIds).toHaveLength(2)
          expect([...hubTableRecords(root, 'session_revert_points').values()]).toEqual(
            expect.arrayContaining([
              {
                sessionId: summary.sessionId,
                messageId: assistantIds[1],
                restoreToken: 'good-token',
              },
            ]),
          )
          const state = await ctx.agentHub.getSessionState(summary.sessionId)
          expect(state.revertableMessageIds).toContain(assistantIds[1])
          await expect(
            ctx.agentHub.revertAgent(summary.sessionId, { messageId: assistantIds[0]! }),
          ).rejects.toThrow(/no revert point/)
        } finally {
          db.exec('DROP TRIGGER IF EXISTS fail_revert')
        }
      } finally {
        db.close()
      }
    })
  })
})
