/** Hub 测试：外部 harness 工具公共协议、统一 timeline 记录与活动投影。 */

import { afterEach, describe, expect, it } from 'vitest'
import {
  FakeAdapter,
  TIMELINE_RECORD,
  cleanupRoots,
  liveAgent,
  mount,
  pluginRecords,
  recordEvents,
  storedEvents,
  timelineRecordEvents,
  withCtx,
  workspaceDir,
} from './support/hub-harness.ts'
import {
  externalToolCallSchema,
  externalToolOutcomeSchema,
  externalToolResultSchema,
} from '../src/shared/schema/external-tools.ts'
import { timelineRecordSchema } from '../src/shared/schema/timeline.ts'
import type { ExternalToolCall, ExternalToolResult } from '../src/shared/contract.ts'

afterEach(cleanupRoots)

const shellCall: ExternalToolCall = {
  id: 'call-1',
  kind: 'shell',
  kindVersion: 1,
  name: 'Bash',
  data: { command: 'echo hi', cwd: null, description: null },
}

const completedResult: ExternalToolResult = {
  id: 'call-1',
  kind: 'shell',
  kindVersion: 1,
  outcome: { status: 'completed', output: 'hi\n', error: null, truncated: false },
  data: { exitCode: 0 },
}

describe('agent hub: external harness tools', () => {
  it('validates strict public inputs, fixed data and explicit null semantics', () => {
    expect(externalToolCallSchema.parse(shellCall)).toEqual(shellCall)
    expect(externalToolCallSchema.parse({
      id: 'call-2',
      kind: 'edit_replace',
      kindVersion: 1,
      name: 'Edit',
      data: { path: '/tmp/a.txt', oldText: 'a', newText: '' },
    })).toMatchObject({ kind: 'edit_replace', data: { newText: '' } })
    expect(externalToolCallSchema.parse({
      id: 'call-3',
      kind: 'edit_patch',
      kindVersion: 1,
      name: 'apply_patch',
      data: { patch: '*** Begin Patch', paths: null },
    })).toMatchObject({ kind: 'edit_patch', data: { paths: null } })
    expect(externalToolCallSchema.parse({
      id: 'call-4',
      kind: 'write',
      kindVersion: 1,
      name: 'Write',
      data: { path: '/tmp/empty.txt', content: '' },
    })).toMatchObject({ data: { content: '' } })
    expect(externalToolResultSchema.parse({
      id: 'call-4',
      kind: 'write',
      kindVersion: 1,
      outcome: { status: 'completed', output: '', error: null, truncated: false },
      data: null,
    })).toMatchObject({ data: null })
    expect(() => externalToolCallSchema.parse({
      ...shellCall,
      data: { command: 'echo hi' },
    })).toThrow()
    expect(() => externalToolCallSchema.parse({
      ...shellCall,
      title: 'injected',
    })).toThrow()
    expect(() => externalToolCallSchema.parse({
      ...shellCall,
      rawInput: { command: 'echo hi' },
    })).toThrow()
    expect(externalToolCallSchema.parse({
      id: 'custom-1',
      kind: 'adapter_custom',
      adapterCustomKindVersion: 1,
      name: 'generate_image',
      data: { prompt: 'a cat', nested: [1, null] },
    })).toMatchObject({ kind: 'adapter_custom' })
    expect(externalToolOutcomeSchema.parse({
      status: 'completed', output: '', error: null, truncated: false,
    })).toEqual({ status: 'completed', output: '', error: null, truncated: false })
    expect(externalToolOutcomeSchema.parse({
      status: 'failed', output: null, error: 'boom', truncated: false,
    })).toEqual({ status: 'failed', output: null, error: 'boom', truncated: false })
    expect(() => externalToolOutcomeSchema.parse({
      status: 'failed', output: null, error: null, truncated: false,
    })).toThrow()
    expect(externalToolOutcomeSchema.parse({
      status: 'cancelled', output: 'raw', error: null, truncated: false,
    })).toEqual({ status: 'cancelled', output: 'raw', error: null, truncated: false })
    expect(() => timelineRecordSchema.parse({
      timelineVersion: 1,
      type: 'external-tool-result',
      id: 'call-1',
      kind: 'shell',
      kindVersion: 1,
      outcome: { status: 'completed', output: 'hi', error: null, truncated: false },
    })).toThrow()
  })

  it('persists external tool call and result as unified timeline records without DSH tool surface events', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    const runningCall: ExternalToolCall = {
      id: 'call-2',
      kind: 'adapter_custom',
      adapterCustomKindVersion: 1,
      name: 'mystery_tool',
      data: { answer: 42 },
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
      expect(timelineRecordEvents(stored).map(entry => entry.record)).toEqual([
        { timelineVersion: 1, type: 'external-tool-call', ...shellCall },
        { timelineVersion: 1, type: 'external-tool-result', ...completedResult },
        { timelineVersion: 1, type: 'external-tool-call', ...runningCall },
        {
          timelineVersion: 1,
          type: 'external-tool-result',
          id: 'call-2',
          kind: 'adapter_custom',
          adapterCustomKindVersion: 1,
          outcome: { status: 'failed', output: null, error: 'external tool result was not reported', truncated: false },
          data: null,
        },
      ])
      expect(pluginRecords(stored, 'plugin:agent-hub/external-tool-call')).toHaveLength(0)
      expect(pluginRecords(stored, 'plugin:agent-hub/external-tool-result')).toHaveLength(0)
      const activity = await ctx.agentHub.getSessionActivity(summary.sessionId)
      const toolEntries = activity.entries.filter(entry => entry.kind === 'tool')
      expect(toolEntries).toEqual([
        expect.objectContaining({ kind: 'tool', name: 'Bash', status: 'completed', summary: 'hi' }),
        expect.objectContaining({ kind: 'tool', name: 'mystery_tool', status: 'failed', summary: 'external tool result was not reported' }),
      ])
      expect(activity.entries.some(entry => entry.kind === 'assistant' && entry.text === 'done')).toBe(true)
    })
  })

  it('settles unfinished shell calls with null exitCode when the turn is aborted', async () => {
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
      expect(timelineRecordEvents(stored).map(entry => entry.record)).toEqual([
        { timelineVersion: 1, type: 'external-tool-call', ...shellCall },
        {
          timelineVersion: 1,
          type: 'external-tool-result',
          id: 'call-1',
          kind: 'shell',
          kindVersion: 1,
          outcome: { status: 'cancelled', output: null, error: null, truncated: false },
          data: { exitCode: null },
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
      expect(pluginRecords(stored, TIMELINE_RECORD)).toHaveLength(0)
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
