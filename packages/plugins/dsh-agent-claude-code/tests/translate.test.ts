import { describe, expect, it } from 'vitest'
import {
  containsToolCall,
  externalToolResultFor,
  translateAssistant,
  translateResult,
  translateStreamDelta,
  translateStreamMessageStart,
  translateToolResults,
} from '../src/translate.ts'
import {
  buildHubCatalog,
  isEffortLevel,
  isModeId,
  parseModelCatalog,
  prepareModelCatalog,
  resolveClaudeModelId,
} from '../src/catalog.ts'

function externalToolsOf(name: string, input: unknown) {
  return translateAssistant(
    {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_map', name, input }] },
    },
    () => undefined,
  ).externalToolCalls
}

describe('Claude Code translation', () => {
  it('maps assistant blocks, usage, model and tool names', () => {
    const result = translateAssistant(
      {
        type: 'assistant',
        uuid: 'assistant-uuid',
        message: {
          role: 'assistant',
          model: 'claude-sonnet',
          usage: {
            input_tokens: 12,
            output_tokens: 3,
            cache_read_input_tokens: 4,
            cache_creation_input_tokens: 5,
          },
          content: [
            { type: 'text', text: 'hello' },
            { type: 'thinking', thinking: 'reason' },
            { type: 'tool_use', id: 'toolu_1', name: 'mcp__dsh__run_code', input: { code: '1' } },
            { type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: { command: 'ls' } },
          ],
        },
      },
      (name) => (name === 'mcp__dsh__run_code' ? 'run_code' : undefined),
    )
    expect(result.content).toEqual([
      { type: 'text', text: 'hello' },
      { type: 'reasoning', text: 'reason' },
      {
        type: 'tool-call',
        id: 'toolu_1',
        name: 'run_code',
        arguments: JSON.stringify({ code: '1' }),
      },
    ])
    expect(containsToolCall(result.content)).toBe(true)
    expect(result.model).toBe('claude-sonnet')
    expect(result.uuid).toBe('assistant-uuid')
    expect(result.externalToolCalls).toEqual([
      {
        id: 'toolu_bash',
        kind: 'shell',
        kindVersion: 1,
        name: 'Bash',
        data: { command: 'ls', cwd: null, description: null },
      },
    ])
    expect(result.usage).toMatchObject({
      inputTokens: 12,
      outputTokens: 3,
      cacheReadTokens: 4,
      cacheWriteTokens: 5,
    })
  })

  it('drops synthetic assistant text', () => {
    const result = translateAssistant(
      {
        type: 'assistant',
        uuid: 'u',
        message: {
          role: 'assistant',
          model: '<synthetic>',
          content: [{ type: 'text', text: 'Not logged in' }],
        },
      },
      () => undefined,
    )
    expect(result.synthetic).toBe(true)
    expect(result.model).toBeUndefined()
    expect(result.content).toEqual([{ type: 'text', text: 'Not logged in' }])
  })

  it('maps stream deltas and results', () => {
    expect(
      translateStreamDelta({
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'he' } },
      }),
    ).toEqual({ block: 'text', index: 2, text: 'he' })
    expect(
      translateStreamDelta({
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '' } },
      }),
    ).toBeUndefined()
    expect(
      translateStreamDelta({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: '' },
        },
      }),
    ).toBeUndefined()
    expect(
      translateStreamDelta({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'hm' },
        },
      }),
    ).toEqual({ block: 'reasoning', index: 0, text: 'hm' })
    expect(
      translateStreamDelta({ type: 'stream_event', event: { type: 'content_block_start' } }),
    ).toBeUndefined()
    expect(
      translateStreamMessageStart({
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg-1' } },
      }),
    ).toBe('msg-1')
    expect(
      translateStreamMessageStart({ type: 'stream_event', event: { type: 'content_block_delta' } }),
    ).toBeUndefined()
    expect(
      translateResult({ subtype: 'success', is_error: false, stop_reason: 'end_turn' }),
    ).toEqual({ reason: 'completed' })
    expect(
      translateResult({ subtype: 'success', is_error: false, stop_reason: 'refusal' }),
    ).toEqual({ reason: 'refusal' })
    const error = translateResult({
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['boom'],
    })
    expect(error.reason).toBe('error')
    if (error.reason !== 'error') throw new Error('expected error turn end')
    expect(error.error.message).toContain('boom')
    expect(error.error.code).toBe('CLAUDE_CODE_ERROR_DURING_EXECUTION')
    const loginError = translateResult({
      subtype: 'success',
      is_error: true,
      result: 'Not logged in',
      stop_reason: 'stop_sequence',
    })
    expect(loginError).toEqual({
      reason: 'error',
      error: { message: 'Not logged in', code: 'CLAUDE_CODE_ERROR_RESULT' },
    })
  })

  it('exposes the Claude message id and drops empty blocks', () => {
    const result = translateAssistant(
      {
        type: 'assistant',
        uuid: 'u',
        message: {
          id: 'msg-1',
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '' },
            { type: 'text', text: '' },
            { type: 'text', text: 'hi' },
          ],
        },
      },
      (name) => name,
    )
    expect(result.messageId).toBe('msg-1')
    expect(result.content).toEqual([{ type: 'text', text: 'hi' }])
  })

  it('normalizes the model catalog and validates effort/mode ids', () => {
    const parsed = parseModelCatalog([
      {
        value: 'default',
        displayName: 'Default',
        description: 'default model',
        resolvedModel: 'claude-sonnet-5-5',
      },
      {
        value: 'sonnet',
        displayName: 'Sonnet',
        description: 'fast',
        resolvedModel: 'claude-sonnet-5-5',
        supportedEffortLevels: ['low', 'high', 'low', 'bogus'],
      },
      {
        value: 'haiku',
        displayName: 'Haiku',
        description: 'plain',
        resolvedModel: 'claude-haiku-5-5',
      },
    ])
    expect(parsed.models).toEqual([
      {
        id: 'sonnet',
        name: 'Sonnet',
        description: 'fast',
        reasoningEfforts: ['low', 'high'],
        resolvedModel: 'claude-sonnet-5-5',
      },
      {
        id: 'haiku',
        name: 'Haiku',
        description: 'plain',
        reasoningEfforts: [],
        resolvedModel: 'claude-haiku-5-5',
      },
    ])
    expect(parsed.defaultModelId).toBe('sonnet')
    expect(resolveClaudeModelId(parsed, 'default')).toBe('sonnet')
    const prepared = prepareModelCatalog(parsed, {
      defaultModel: 'sonnet',
      defaultReasoningEfforts: { sonnet: 'low' },
    })
    expect(prepared.defaults).toEqual({
      defaultModel: 'sonnet',
      defaultReasoningEfforts: { sonnet: 'low' },
    })
    expect(buildHubCatalog(prepared.catalog, prepared.defaults).models).toEqual([
      {
        id: 'sonnet',
        name: 'Sonnet',
        description: 'fast',
        reasoningEfforts: [{ id: 'low' }, { id: 'high' }],
        defaultReasoningEffort: 'low',
      },
      {
        id: 'haiku',
        name: 'Haiku',
        description: 'plain',
        reasoningEfforts: [],
        defaultReasoningEffort: null,
      },
    ])
    const missingDefault = prepareModelCatalog(parsed, {
      defaultModel: 'sonnet',
      defaultReasoningEfforts: {},
    })
    expect(() => buildHubCatalog(missingDefault.catalog, missingDefault.defaults)).toThrow(
      /requires a default reasoning effort/,
    )
    const invalidDefault = prepareModelCatalog(parsed, {
      defaultModel: 'sonnet',
      defaultReasoningEfforts: { sonnet: 'max' },
    })
    expect(() => buildHubCatalog(invalidDefault.catalog, invalidDefault.defaults)).toThrow(
      /does not support default reasoning effort/,
    )
    expect(() => parseModelCatalog([])).toThrow(/any models/)
    expect(() => parseModelCatalog([{ value: 'x' }, { value: 'x' }])).toThrow(/duplicate model/)
    expect(isEffortLevel('high')).toBe(true)
    expect(isEffortLevel('bogus')).toBe(false)
    expect(isModeId('plan')).toBe(true)
    expect(isModeId('bypassPermissions')).toBe(false)
  })

  it('maps native tool inputs to Hub external tool public semantics', () => {
    expect(externalToolsOf('Bash', { command: 'ls', cwd: '/tmp', description: 'list' })[0]).toEqual(
      {
        id: 'toolu_map',
        kind: 'shell',
        kindVersion: 1,
        name: 'Bash',
        data: { command: 'ls', cwd: '/tmp', description: 'list' },
      },
    )
    expect(
      externalToolsOf('Read', { file_path: '/a.txt', offset: 10, limit: 20 })[0],
    ).toMatchObject({
      kind: 'read',
      kindVersion: 1,
      name: 'Read',
      data: { path: '/a.txt', offset: 10, limit: 20 },
    })
    expect(externalToolsOf('Write', { file_path: '/b.txt', content: '' })[0]).toMatchObject({
      kind: 'write',
      data: { path: '/b.txt', content: '' },
    })
    expect(
      externalToolsOf('Edit', { file_path: '/c.txt', old_string: 'a', new_string: 'b' })[0],
    ).toMatchObject({
      kind: 'edit_replace',
      data: { path: '/c.txt', oldText: 'a', newText: 'b' },
    })
    expect(externalToolsOf('Grep', { pattern: 'foo', path: 'src', glob: '*.ts' })[0]).toMatchObject(
      {
        kind: 'content_search',
        data: { query: 'foo', path: 'src', glob: '*.ts' },
      },
    )
    expect(externalToolsOf('Glob', { pattern: '*.md', path: '/x' })[0]).toMatchObject({
      kind: 'file_search',
      data: { pattern: '*.md', path: '/x' },
    })
    expect(externalToolsOf('WebSearch', { query: 'dsh' })[0]).toMatchObject({
      kind: 'web_search',
      data: { query: 'dsh' },
    })
    expect(
      externalToolsOf('WebFetch', { url: 'https://example.com', prompt: 'p' })[0],
    ).toMatchObject({
      kind: 'fetch',
      data: { url: 'https://example.com', prompt: 'p' },
    })
    expect(
      externalToolsOf('TodoWrite', {
        todos: [{ content: 'one', status: 'pending' }],
      })[0],
    ).toEqual({
      id: 'toolu_map',
      kind: 'adapter_custom',
      adapterCustomKindVersion: 1,
      name: 'TodoWrite',
      data: { todos: [{ content: 'one', status: 'pending' }] },
    })
    expect(externalToolsOf('Agent', { description: 'explore', prompt: 'look' })[0]).toEqual({
      id: 'toolu_map',
      kind: 'adapter_custom',
      adapterCustomKindVersion: 1,
      name: 'Agent',
      data: { description: 'explore', prompt: 'look' },
    })
    expect(externalToolsOf('mcp__other__tool', { x: 1 })[0]).toEqual({
      id: 'toolu_map',
      kind: 'adapter_custom',
      adapterCustomKindVersion: 1,
      name: 'mcp__other__tool',
      data: { x: 1 },
    })
    expect(externalToolsOf('Bash', { description: 'missing command' })[0]).toMatchObject({
      kind: 'adapter_custom',
      data: { description: 'missing command' },
    })
    expect(externalToolsOf('Bash', undefined)[0]).toMatchObject({
      kind: 'adapter_custom',
      data: null,
    })
    expect(externalToolsOf('Bash', { command: 'ls' })).toHaveLength(1)
    expect(externalToolsOf('', { command: 'ls' })).toEqual([])
  })

  it('translates native tool results into external tool outcomes', () => {
    expect(
      translateToolResults({
        type: 'user',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: 'line one\n  line two' },
            {
              type: 'tool_result',
              tool_use_id: 'toolu_2',
              is_error: true,
              content: [{ type: 'text', text: 'boom' }],
            },
            { type: 'tool_result', tool_use_id: 'toolu_3', content: 'x'.repeat(200) },
            { type: 'text', text: 'ignored' },
          ],
        },
      }),
    ).toEqual([
      {
        callId: 'toolu_1',
        outcome: {
          status: 'completed',
          output: 'line one\n  line two',
          error: null,
          truncated: false,
        },
      },
      {
        callId: 'toolu_2',
        outcome: { status: 'failed', output: null, error: 'boom', truncated: false },
      },
      {
        callId: 'toolu_3',
        outcome: { status: 'completed', output: 'x'.repeat(200), error: null, truncated: false },
      },
    ])
    expect(
      translateToolResults({
        type: 'user',
        isReplay: true,
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'old' }],
        },
      }),
    ).toEqual([])
    expect(
      translateToolResults({
        type: 'user',
        parent_tool_use_id: 'parent',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'child' }],
        },
      }),
    ).toEqual([])
  })

  it('builds result envelopes matching the call kind and version', () => {
    const outcome = { status: 'completed' as const, output: 'ok', error: null, truncated: false }
    const shell = externalToolsOf('Bash', { command: 'ls' })[0]!
    expect(externalToolResultFor(shell, outcome)).toEqual({
      id: 'toolu_map',
      kind: 'shell',
      kindVersion: 1,
      outcome,
      data: { exitCode: 0 },
    })
    expect(
      externalToolResultFor(shell, {
        status: 'failed',
        output: null,
        error: 'Exit code 2\nboom',
        truncated: false,
      }),
    ).toMatchObject({ data: { exitCode: 2 } })
    expect(
      externalToolResultFor(shell, {
        status: 'failed',
        output: null,
        error: 'Tool denied',
        truncated: false,
      }),
    ).toMatchObject({ data: { exitCode: null } })
    expect(
      externalToolResultFor(shell, {
        status: 'cancelled',
        output: null,
        error: null,
        truncated: false,
      }),
    ).toMatchObject({ data: { exitCode: null } })
    const read = externalToolsOf('Read', { file_path: '/a' })[0]!
    expect(externalToolResultFor(read, outcome)).toEqual({
      id: 'toolu_map',
      kind: 'read',
      kindVersion: 1,
      outcome,
      data: null,
    })
    const custom = externalToolsOf('mcp__other__tool', { x: 1 })[0]!
    expect(externalToolResultFor(custom, outcome)).toEqual({
      id: 'toolu_map',
      kind: 'adapter_custom',
      adapterCustomKindVersion: 1,
      outcome,
      data: null,
    })
  })
})
