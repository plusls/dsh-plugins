import { describe, expect, it } from 'vitest'
import {
  addUsage,
  agentMessageText,
  externalToolResultFor,
  parseTokenUsage,
  reasoningText,
  toolCallBlockOf,
  toolCallFromItem,
  toolResultFromItem,
  translateTurnEnd,
  userMessageText,
} from '../src/translate.ts'

describe('Codex translation', () => {
  it('maps commandExecution items to shell calls and results', () => {
    const start = {
      id: 'call_1',
      type: 'commandExecution',
      command: 'ls -la',
      cwd: '/tmp',
      status: 'inProgress',
      aggregatedOutput: null,
      exitCode: null,
    }
    const call = toolCallFromItem(start)
    expect(call).toEqual({
      id: 'call_1',
      kind: 'shell',
      kindVersion: 1,
      name: 'shell',
      data: { command: 'ls -la', cwd: '/tmp', description: null },
    })
    if (call === undefined) throw new Error('missing call')
    expect(toolResultFromItem(call, start)).toBeUndefined()
    expect(toolResultFromItem(call, { ...start, status: 'completed', aggregatedOutput: 'ok', exitCode: 0 })).toMatchObject({
      id: 'call_1',
      kind: 'shell',
      kindVersion: 1,
      outcome: { status: 'completed', output: 'ok', error: null, truncated: false },
      data: { exitCode: 0 },
    })
    expect(toolResultFromItem(call, { ...start, status: 'failed', aggregatedOutput: '', exitCode: 2 })).toMatchObject({
      outcome: { status: 'failed', output: null, error: 'Command exited with code 2', truncated: false },
      data: { exitCode: 2 },
    })
    expect(toolResultFromItem(call, { ...start, status: 'declined' })).toMatchObject({
      outcome: { status: 'failed', error: 'Command was declined' },
      data: { exitCode: null },
    })
  })

  it('maps fileChange, MCP, webSearch and dynamic tool items', () => {
    const diff = '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new'
    const fileCall = toolCallFromItem({
      id: 'call_file',
      type: 'fileChange',
      changes: [{ path: 'a.txt', kind: { type: 'update' }, diff }],
      status: 'inProgress',
    })
    expect(fileCall).toEqual({
      id: 'call_file',
      kind: 'edit_patch',
      kindVersion: 1,
      name: 'fileChange',
      data: { patch: diff, paths: ['a.txt'] },
    })
    if (fileCall === undefined) throw new Error('missing file call')
    expect(toolResultFromItem(fileCall, {
      id: 'call_file',
      type: 'fileChange',
      changes: [{ path: 'a.txt', kind: { type: 'update' }, diff }],
      status: 'completed',
    })).toMatchObject({
      kind: 'edit_patch',
      outcome: { status: 'completed', output: 'update a.txt' },
      data: null,
    })
    expect(toolCallFromItem({
      id: 'call_patch',
      type: 'fileChange',
      changes: [{ path: 'b.txt', kind: { type: 'add' }, diff: '' }],
      status: 'inProgress',
    })).toEqual({
      id: 'call_patch',
      kind: 'adapter_custom',
      adapterCustomKindVersion: 1,
      name: 'fileChange',
      data: [{ path: 'b.txt', kind: { type: 'add' }, diff: '' }],
    })

    expect(toolCallFromItem({ id: 'call_dsh', type: 'mcpToolCall', server: 'dsh', tool: 'smoke_echo' })).toBeUndefined()
    const mcpCall = toolCallFromItem({
      id: 'call_mcp',
      type: 'mcpToolCall',
      server: 'other',
      tool: 'lookup',
      arguments: { q: 'x' },
      status: 'inProgress',
    })
    expect(mcpCall).toEqual({
      id: 'call_mcp',
      kind: 'adapter_custom',
      adapterCustomKindVersion: 1,
      name: 'mcp__other__lookup',
      data: { server: 'other', tool: 'lookup', arguments: { q: 'x' } },
    })
    if (mcpCall === undefined) throw new Error('missing mcp call')
    expect(toolResultFromItem(mcpCall, {
      id: 'call_mcp',
      type: 'mcpToolCall',
      server: 'other',
      tool: 'lookup',
      status: 'completed',
      result: { content: [{ type: 'text', text: 'found' }, { type: 'image' }] },
      error: null,
    })).toMatchObject({ outcome: { status: 'completed', output: 'found\n[image]' } })
    expect(toolResultFromItem(mcpCall, {
      id: 'call_mcp',
      type: 'mcpToolCall',
      server: 'other',
      tool: 'lookup',
      status: 'failed',
      result: null,
      error: { message: 'boom' },
    })).toMatchObject({ outcome: { status: 'failed', output: null, error: 'boom' } })

    const searchCall = toolCallFromItem({ id: 'call_search', type: 'webSearch', query: 'codex', results: null })
    expect(searchCall).toEqual({ id: 'call_search', kind: 'web_search', kindVersion: 1, name: 'webSearch', data: { query: 'codex' } })
    if (searchCall === undefined) throw new Error('missing search call')
    expect(toolResultFromItem(searchCall, {
      id: 'call_search',
      type: 'webSearch',
      query: 'codex',
      results: [{ title: 'x' }],
    })).toMatchObject({ outcome: { status: 'completed', output: '[{"title":"x"}]' } })
    expect(toolCallFromItem({
      id: 'call_dyn',
      type: 'dynamicToolCall',
      namespace: 'ns',
      tool: 'run',
      arguments: { a: 1 },
      status: 'inProgress',
    })).toMatchObject({ kind: 'adapter_custom', name: 'ns__run', data: { namespace: 'ns', tool: 'run', arguments: { a: 1 } } })
  })

  it('translates turn completion and usage', () => {
    expect(translateTurnEnd({ id: 't', status: 'inProgress' })).toBeUndefined()
    expect(translateTurnEnd({ id: 't', status: 'completed' })).toEqual({ reason: 'completed' })
    expect(translateTurnEnd({ id: 't', status: 'interrupted' })).toEqual({ reason: 'aborted' })
    expect(translateTurnEnd({
      id: 't',
      status: 'failed',
      error: { message: 'rate limited', codexErrorInfo: 'rateLimitExceeded' },
    })).toEqual({ reason: 'error', error: { message: 'rate limited', code: 'rateLimitExceeded' } })
    expect(translateTurnEnd({
      id: 't',
      status: 'failed',
      error: { message: '', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 500 } } },
    })).toEqual({ reason: 'error', error: { message: 'Codex turn failed', code: 'httpConnectionFailed' } })

    const usage = parseTokenUsage({
      totalTokens: 100,
      inputTokens: 60,
      cachedInputTokens: 10,
      cacheWriteInputTokens: 2,
      outputTokens: 40,
      reasoningOutputTokens: 5,
    })
    expect(usage).toEqual({
      inputTokens: 60,
      outputTokens: 40,
      totalTokens: 100,
      cacheReadTokens: 10,
      cacheWriteTokens: 2,
      reasoningTokens: 5,
    })
    expect(parseTokenUsage({ inputTokens: -1, outputTokens: 2 })).toBeUndefined()
    expect(addUsage(usage, {
      inputTokens: 1,
      outputTokens: 2,
      totalTokens: 3,
      cacheReadTokens: 4,
      reasoningTokens: 5,
    })).toEqual({
      inputTokens: 61,
      outputTokens: 42,
      totalTokens: 103,
      cacheReadTokens: 14,
      cacheWriteTokens: 2,
      reasoningTokens: 10,
    })
    expect(addUsage(undefined, { inputTokens: 1, outputTokens: 2 })).toEqual({ inputTokens: 1, outputTokens: 2 })
  })

  it('extracts message and reasoning text and builds tool-call blocks', () => {
    expect(agentMessageText({ type: 'agentMessage', text: 'hi', phase: 'final_answer' })).toBe('hi')
    expect(agentMessageText({ type: 'commandExecution' })).toBeUndefined()
    expect(reasoningText({ type: 'reasoning', summary: ['s1', 's2'], content: ['raw'] })).toBe('s1\ns2')
    expect(reasoningText({ type: 'reasoning', summary: [], content: ['raw'] })).toBe('raw')
    expect(userMessageText({
      type: 'userMessage',
      content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }, { type: 'image', url: 'x' }],
    })).toBe('a\nb')
    expect(toolCallBlockOf('call_1', 'smoke_echo', '{}')).toEqual({
      type: 'tool-call',
      id: 'call_1',
      name: 'smoke_echo',
      arguments: '{}',
    })
    const call = toolCallFromItem({ id: 'call_1', type: 'commandExecution', command: 'ls', cwd: '/tmp' })!
    expect(externalToolResultFor(call, { status: 'completed', output: '', error: null, truncated: false }, 3))
      .toMatchObject({ data: { exitCode: 3 } })
    expect(() => toolCallFromItem({ id: 'call_1', type: 'commandExecution', command: 'ls' })).toThrow(/cwd/)
    expect(() => toolResultFromItem(call, {
      id: 'call_1',
      type: 'commandExecution',
      status: 'completed',
      aggregatedOutput: 'x',
      exitCode: 'bad',
    })).toThrow(/exitCode/)
  })
})