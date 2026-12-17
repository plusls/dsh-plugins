/** Hub 测试：外部 harness 工具调用的数据模型、事件记录与活动投影。 */

import { afterEach, describe, expect, it } from 'vitest'
import {
  EXTERNAL_TOOL_CALL_RECORD,
  EXTERNAL_TOOL_RESULT_RECORD,
  FakeAdapter,
  cleanupRoots,
  liveAgent,
  mount,
  pluginRecords,
  recordEvents,
  storedEvents,
  withCtx,
  workspaceDir,
} from './support/hub-harness.ts'
import {
  externalToolCallSchema,
  externalToolOutcomeSchema,
} from '../src/shared/schema/external-tools.ts'
import type { ExternalToolCall, ExternalToolResult } from '../src/shared/contract.ts'

afterEach(cleanupRoots)

const shellCall: ExternalToolCall = {
  callId: 'call-1',
  name: 'Bash',
  rawInput: { command: 'echo hi' },
  title: null,
  input: { kind: 'shell', command: 'echo hi', cwd: null, description: null },
}

const completedResult: ExternalToolResult = {
  callId: 'call-1',
  outcome: { status: 'completed', output: 'hi\n', error: null, truncated: false },
}

describe('agent hub: external harness tools', () => {
  it('validates strict public inputs and null semantics at the schema boundary', () => {
    expect(externalToolCallSchema.parse(shellCall)).toEqual(shellCall)
    expect(externalToolCallSchema.parse({
      callId: 'call-2',
      name: 'Edit',
      rawInput: null,
      title: 'Edit file',
      input: { kind: 'edit', form: 'replace', path: '/tmp/a.txt', oldText: 'a', newText: 'b' },
    })).toMatchObject({ input: { kind: 'edit', form: 'replace' } })
    expect(externalToolCallSchema.parse({
      callId: 'call-3',
      name: 'apply_patch',
      rawInput: null,
      title: null,
      input: { kind: 'edit', form: 'patch', patch: '*** Begin Patch', paths: [] },
    })).toMatchObject({ input: { kind: 'edit', form: 'patch', paths: [] } })
    expect(() => externalToolCallSchema.parse({
      ...shellCall,
      input: { kind: 'shell', command: 'echo hi' },
    })).toThrow()
    expect(() => externalToolCallSchema.parse({
      ...shellCall,
      input: { kind: 'other', input: null },
    })).not.toThrow()
    expect(externalToolOutcomeSchema.parse({
      status: 'failed', output: null, error: 'boom', truncated: false,
    })).toEqual({ status: 'failed', output: null, error: 'boom', truncated: false })
    expect(() => externalToolOutcomeSchema.parse({
      status: 'failed', output: null, error: null, truncated: false,
    })).toThrow()
    expect(() => externalToolOutcomeSchema.parse({
      status: 'cancelled', output: 'raw', error: null, truncated: false,
    })).toThrow()
  })

  it('persists external tool call and result records without DSH tool surface events', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    const runningCall: ExternalToolCall = {
      callId: 'call-2',
      name: 'mystery_tool',
      rawInput: { answer: 42 },
      title: null,
      input: { kind: 'other', input: { answer: 42 } },
    }
    adapter.behavior = (session, _input, _mode, context) => {
      const turn = session.turn(context.turnId)
      turn.externalToolCall(shellCall)
      turn.externalToolResult(completedResult)
      turn.externalToolCall(runningCall)
      turn.assistant([{ type: 'text', text: 'done' }])
      turn.end('completed')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({ message: 'tools', adapterId: 'fake', cwd: root })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      expect(events.some(event => event.type === 'tool/call')).toBe(false)
      expect(events.some(event => event.type === 'tool/result')).toBe(false)
      const stored = await storedEvents(ctx, summary.sessionId)
      expect(pluginRecords(stored, EXTERNAL_TOOL_CALL_RECORD).map(record => record.data)).toEqual([
        { adapterId: 'fake', call: shellCall },
        { adapterId: 'fake', call: runningCall },
      ])
      expect(pluginRecords(stored, EXTERNAL_TOOL_RESULT_RECORD).map(record => record.data)).toEqual([
        { adapterId: 'fake', result: completedResult },
        {
          adapterId: 'fake',
          result: {
            callId: 'call-2',
            outcome: { status: 'failed', output: null, error: 'external tool result was not reported', truncated: false },
          },
        },
      ])
      const activity = await ctx.agentHub.getSessionActivity(summary.sessionId)
      const toolEntries = activity.entries.filter(entry => entry.kind === 'tool')
      expect(toolEntries).toEqual([
        expect.objectContaining({ kind: 'tool', name: 'Bash', status: 'completed', summary: 'hi' }),
        expect.objectContaining({ kind: 'tool', name: 'mystery_tool', status: 'failed', summary: 'external tool result was not reported' }),
      ])
      expect(activity.entries.some(entry => entry.kind === 'assistant' && entry.text === 'done')).toBe(true)
    })
  })

  it('settles unfinished calls as cancelled when the turn is aborted', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      const turn = session.turn(context.turnId)
      turn.externalToolCall(shellCall)
      turn.end('aborted')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const summary = await ctx.agentHub.startAgent({ message: 'abort', adapterId: 'fake', cwd: root })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      const stored = await storedEvents(ctx, summary.sessionId)
      expect(pluginRecords(stored, EXTERNAL_TOOL_RESULT_RECORD).map(record => record.data)).toEqual([
        {
          adapterId: 'fake',
          result: {
            callId: 'call-1',
            outcome: { status: 'cancelled', output: null, error: null, truncated: false },
          },
        },
      ])
    })
  })

  it('rejects external tool events when the adapter lacks the capability', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, externalTools: false }
    adapter.behavior = (session, _input, _mode, context) => {
      const turn = session.turn(context.turnId)
      turn.externalToolCall(shellCall)
      turn.end('completed')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({ message: 'no capability', adapterId: 'fake', cwd: root })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      const turnEnd = events.findLast(event => event.type === 'turn/end')
      if (turnEnd?.type !== 'turn/end') throw new Error('missing turn/end')
      expect(turnEnd.data.reason).toMatchObject({
        kind: 'error',
        error: { message: expect.stringContaining('external tool events') },
      })
      const stored = await storedEvents(ctx, summary.sessionId)
      expect(pluginRecords(stored, EXTERNAL_TOOL_CALL_RECORD)).toHaveLength(0)
    })
  })

  it.each([
    ['result before call', [
      { kind: 'result' as const, result: completedResult },
    ], /external tool result has no call/],
    ['duplicate call id', [
      { kind: 'call' as const, call: shellCall },
      { kind: 'call' as const, call: shellCall },
    ], /duplicate external tool call id/],
    ['duplicate result', [
      { kind: 'call' as const, call: shellCall },
      { kind: 'result' as const, result: completedResult },
      { kind: 'result' as const, result: completedResult },
    ], /external tool already finished/],
  ])('rejects an invalid external tool lifecycle as a turn error: %s', async (_label, actions, message) => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      const turn = session.turn(context.turnId)
      for (const action of actions) {
        if (action.kind === 'call') turn.externalToolCall(action.call)
        else turn.externalToolResult(action.result)
      }
      turn.end('completed')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({ message: 'invalid', adapterId: 'fake', cwd: root })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      const turnEnd = events.findLast(event => event.type === 'turn/end')
      if (turnEnd?.type !== 'turn/end') throw new Error('missing turn/end')
      expect(turnEnd.data.reason).toMatchObject({
        kind: 'error',
        error: { message: expect.stringMatching(message) },
      })
    })
  })
})
