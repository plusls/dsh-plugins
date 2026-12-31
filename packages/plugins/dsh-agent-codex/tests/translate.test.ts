import { describe, expect, it } from 'vitest'
import { parseKnownItem, turnCompletedNotificationSchema } from '../src/protocol.ts'
import {
  addUsage,
  agentMessageText,
  externalToolResultFor,
  hubUsage,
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
    const start = parseKnownItem({
      id: 'call_1',
      type: 'commandExecution',
      command: 'ls -la',
      cwd: '/tmp',
      status: 'inProgress',
      aggregatedOutput: null,
      exitCode: null,
    })
    if (start === null) throw new Error('missing parsed start item')
    const call = toolCallFromItem(start)
    if (call === null) throw new Error('missing call')
    expect(call).toEqual({
      id: 'call_1',
      kind: 'shell',
      kindVersion: 1,
      name: 'shell',
      data: { command: 'ls -la', cwd: '/tmp', description: null },
    })
    expect(toolResultFromItem(call, start)).toBeNull()
    const completed = parseKnownItem({
      ...start,
      status: 'completed',
      aggregatedOutput: 'ok',
      exitCode: 0,
    })
    if (completed === null) throw new Error('missing completed item')
    expect(toolResultFromItem(call, completed)).toMatchObject({
      id: 'call_1',
      kind: 'shell',
      kindVersion: 1,
      outcome: { status: 'completed', output: 'ok', error: null, truncated: false },
      data: { exitCode: 0 },
    })
    const failed = parseKnownItem({ ...start, status: 'failed', aggregatedOutput: '', exitCode: 2 })
    if (failed === null) throw new Error('missing failed item')
    expect(toolResultFromItem(call, failed)).toMatchObject({
      outcome: {
        status: 'failed',
        output: null,
        error: 'Command exited with code 2',
        truncated: false,
      },
      data: { exitCode: 2 },
    })
    const declined = parseKnownItem({ ...start, status: 'declined' })
    if (declined === null) throw new Error('missing declined item')
    expect(toolResultFromItem(call, declined)).toMatchObject({
      outcome: { status: 'failed', error: 'Command was declined' },
      data: { exitCode: null },
    })
  })

  it('maps fileChange, MCP, webSearch and dynamic tool items', () => {
    const diff = '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new'
    const fileStart = parseKnownItem({
      id: 'call_file',
      type: 'fileChange',
      changes: [{ path: 'a.txt', kind: { type: 'update', move_path: null }, diff }],
      status: 'inProgress',
    })
    if (fileStart === null) throw new Error('missing file item')
    const fileCall = toolCallFromItem(fileStart)
    if (fileCall === null) throw new Error('missing file call')
    expect(fileCall).toEqual({
      id: 'call_file',
      kind: 'edit_patch',
      kindVersion: 1,
      name: 'fileChange',
      data: { patch: diff, paths: ['a.txt'] },
    })
    const fileDone = parseKnownItem({
      id: 'call_file',
      type: 'fileChange',
      changes: [{ path: 'a.txt', kind: { type: 'update', move_path: null }, diff }],
      status: 'completed',
    })
    if (fileDone === null) throw new Error('missing completed file item')
    expect(toolResultFromItem(fileCall, fileDone)).toMatchObject({
      kind: 'edit_patch',
      outcome: { status: 'completed', output: 'update a.txt' },
      data: null,
    })
    const noDiff = parseKnownItem({
      id: 'call_patch',
      type: 'fileChange',
      changes: [{ path: 'b.txt', kind: { type: 'add' }, diff: '' }],
      status: 'inProgress',
    })
    if (noDiff === null) throw new Error('missing no-diff item')
    expect(toolCallFromItem(noDiff)).toEqual({
      id: 'call_patch',
      kind: 'adapter_custom',
      adapterCustomKindVersion: 1,
      name: 'fileChange',
      data: [{ path: 'b.txt', kind: { type: 'add' }, diff: '' }],
    })

    const dshItem = parseKnownItem({
      id: 'call_dsh',
      type: 'mcpToolCall',
      server: 'dsh',
      tool: 'smoke_echo',
      status: 'inProgress',
      arguments: {},
      result: null,
      error: null,
    })
    if (dshItem === null) throw new Error('missing dsh item')
    expect(toolCallFromItem(dshItem)).toBeNull()
    const mcpStart = parseKnownItem({
      id: 'call_mcp',
      type: 'mcpToolCall',
      server: 'other',
      tool: 'lookup',
      arguments: { q: 'x' },
      status: 'inProgress',
      result: null,
      error: null,
    })
    if (mcpStart === null) throw new Error('missing mcp item')
    const mcpCall = toolCallFromItem(mcpStart)
    if (mcpCall === null) throw new Error('missing mcp call')
    expect(mcpCall).toEqual({
      id: 'call_mcp',
      kind: 'adapter_custom',
      adapterCustomKindVersion: 1,
      name: 'mcp__other__lookup',
      data: { server: 'other', tool: 'lookup', arguments: { q: 'x' } },
    })
    const mcpDone = parseKnownItem({
      id: 'call_mcp',
      type: 'mcpToolCall',
      server: 'other',
      tool: 'lookup',
      status: 'completed',
      arguments: { q: 'x' },
      result: { content: [{ type: 'text', text: 'found' }, { type: 'image' }] },
      error: null,
    })
    if (mcpDone === null) throw new Error('missing mcp done item')
    expect(toolResultFromItem(mcpCall, mcpDone)).toMatchObject({
      outcome: { status: 'completed', output: 'found\n[image]' },
    })
    const mcpFailed = parseKnownItem({
      id: 'call_mcp',
      type: 'mcpToolCall',
      server: 'other',
      tool: 'lookup',
      status: 'failed',
      arguments: { q: 'x' },
      result: null,
      error: { message: 'boom' },
    })
    if (mcpFailed === null) throw new Error('missing mcp failed item')
    expect(toolResultFromItem(mcpCall, mcpFailed)).toMatchObject({
      outcome: { status: 'failed', output: null, error: 'boom' },
    })

    const searchItem = parseKnownItem({
      id: 'call_search',
      type: 'webSearch',
      query: 'codex',
      results: null,
    })
    if (searchItem === null) throw new Error('missing search item')
    const searchCall = toolCallFromItem(searchItem)
    if (searchCall === null) throw new Error('missing search call')
    expect(searchCall).toEqual({
      id: 'call_search',
      kind: 'web_search',
      kindVersion: 1,
      name: 'webSearch',
      data: { query: 'codex' },
    })
    const searchDone = parseKnownItem({
      id: 'call_search',
      type: 'webSearch',
      query: 'codex',
      results: [{ title: 'x' }],
    })
    if (searchDone === null) throw new Error('missing search done item')
    expect(toolResultFromItem(searchCall, searchDone)).toMatchObject({
      outcome: { status: 'completed', output: '[{"title":"x"}]' },
    })
    const emptySearch = parseKnownItem({
      id: 'call_empty_search',
      type: 'webSearch',
      query: '',
      results: null,
    })
    if (emptySearch === null) throw new Error('missing empty search item')
    expect(toolCallFromItem(emptySearch)).toBeNull()
    const moved = parseKnownItem({
      id: 'call_move',
      type: 'fileChange',
      changes: [{ path: 'a.txt', kind: { type: 'update', move_path: 'b.txt' }, diff: '' }],
      status: 'inProgress',
    })
    if (moved === null) throw new Error('missing moved file item')
    expect(toolCallFromItem(moved)).toEqual({
      id: 'call_move',
      kind: 'adapter_custom',
      adapterCustomKindVersion: 1,
      name: 'fileChange',
      data: [{ path: 'a.txt', kind: { type: 'update', move_path: 'b.txt' }, diff: '' }],
    })

    const dynamicStart = parseKnownItem({
      id: 'call_dyn',
      type: 'dynamicToolCall',
      namespace: 'ns',
      tool: 'run',
      arguments: { a: 1 },
      status: 'inProgress',
      contentItems: null,
      success: null,
    })
    if (dynamicStart === null) throw new Error('missing dynamic item')
    expect(toolCallFromItem(dynamicStart)).toMatchObject({
      kind: 'adapter_custom',
      name: 'ns__run',
      data: { namespace: 'ns', tool: 'run', arguments: { a: 1 } },
    })
  })

  it('translates completed turn states and usage', () => {
    expect(translateTurnEnd(parseTurnFromCompleted('inProgress'))).toBeNull()
    expect(translateTurnEnd(parseTurnFromCompleted('completed'))).toEqual({ reason: 'completed' })
    expect(translateTurnEnd(parseTurnFromCompleted('interrupted'))).toEqual({ reason: 'aborted' })
    expect(
      translateTurnEnd(
        parseTurnFromCompleted('failed', {
          message: 'rate limited',
          codexErrorInfo: 'rateLimitExceeded',
        }),
      ),
    ).toEqual({ reason: 'error', error: { message: 'rate limited', code: 'rateLimitExceeded' } })
    expect(
      translateTurnEnd(
        parseTurnFromCompleted('failed', {
          message: '',
          codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 500 } },
        }),
      ),
    ).toEqual({
      reason: 'error',
      error: { message: 'Codex turn failed', code: 'httpConnectionFailed' },
    })
    expect(translateTurnEnd(parseTurnFromCompleted('failed', null))).toEqual({
      reason: 'error',
      error: { message: 'Codex turn failed', code: null },
    })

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
    expect(hubUsage(usage)).toEqual(usage)
    expect(
      addUsage(usage, {
        inputTokens: 1,
        outputTokens: 2,
        totalTokens: 3,
        cacheReadTokens: 4,
        cacheWriteTokens: 6,
        reasoningTokens: 5,
      }),
    ).toEqual({
      inputTokens: 61,
      outputTokens: 42,
      totalTokens: 103,
      cacheReadTokens: 14,
      cacheWriteTokens: 8,
      reasoningTokens: 10,
    })
    expect(
      addUsage(null, {
        inputTokens: 1,
        outputTokens: 2,
        totalTokens: 3,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      }),
    ).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      totalTokens: 3,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    })
  })

  it('extracts message and reasoning text and builds tool-call blocks', () => {
    expect(
      agentMessageText({ type: 'agentMessage', id: 'm1', text: 'hi', phase: 'final_answer' }),
    ).toBe('hi')
    expect(
      reasoningText({ type: 'reasoning', id: 'r1', summary: ['s1', 's2'], content: ['raw'] }),
    ).toBe('s1\ns2')
    expect(reasoningText({ type: 'reasoning', id: 'r2', summary: [], content: ['raw'] })).toBe(
      'raw',
    )
    expect(
      userMessageText({
        type: 'userMessage',
        id: 'u1',
        content: [
          { type: 'text', text: 'a' },
          { type: 'text', text: 'b' },
        ],
      }),
    ).toBe('a\nb')
    expect(toolCallBlockOf('call_1', 'smoke_echo', '{}')).toEqual({
      type: 'tool-call',
      id: 'call_1',
      name: 'smoke_echo',
      arguments: '{}',
    })
    const call = toolCallFromItem(
      parseKnownItem({
        id: 'call_1',
        type: 'commandExecution',
        command: 'ls',
        cwd: '',
        status: 'inProgress',
        aggregatedOutput: null,
        exitCode: null,
      })!,
    )
    expect(
      call === null
        ? null
        : externalToolResultFor(
            call,
            { status: 'completed', output: '', error: null, truncated: false },
            3,
          ),
    ).toMatchObject({ data: { exitCode: 3 } })
  })
})

function parseTurnFromCompleted(status: string, error: unknown = null) {
  return turnCompletedNotificationSchema.parse({
    threadId: 't',
    turn: { id: 'turn', status, error },
  }).turn
}
