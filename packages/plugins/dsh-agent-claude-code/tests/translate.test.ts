import { describe, expect, it } from 'vitest'
import {
  containsToolCall,
  translateAssistant,
  translateResult,
  translateStreamDelta,
  translateStreamMessageStart,
} from '../src/translate.ts'
import { buildModelCatalog, isEffortLevel, isModeId } from '../src/catalog.ts'

describe('Claude Code translation', () => {
  it('maps assistant blocks, usage, model and tool names', () => {
    const result = translateAssistant({
      type: 'assistant',
      uuid: 'assistant-uuid',
      message: {
        role: 'assistant',
        model: 'claude-sonnet',
        usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 5 },
        content: [
          { type: 'text', text: 'hello' },
          { type: 'thinking', thinking: 'reason' },
          { type: 'tool_use', id: 'toolu_1', name: 'mcp__dsh__run_code', input: { code: '1' } },
        ],
      },
    }, name => name === 'mcp__dsh__run_code' ? 'run_code' : undefined)
    expect(result.content).toEqual([
      { type: 'text', text: 'hello' },
      { type: 'reasoning', text: 'reason' },
      { type: 'tool-call', id: 'toolu_1', name: 'run_code', arguments: JSON.stringify({ code: '1' }) },
    ])
    expect(containsToolCall(result.content)).toBe(true)
    expect(result.model).toBe('claude-sonnet')
    expect(result.uuid).toBe('assistant-uuid')
    expect(result.usage).toMatchObject({ inputTokens: 12, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 5 })
  })

  it('drops synthetic assistant text', () => {
    const result = translateAssistant({
      type: 'assistant',
      uuid: 'u',
      message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'Not logged in' }] },
    }, () => undefined)
    expect(result.synthetic).toBe(true)
    expect(result.model).toBeUndefined()
    expect(result.content).toEqual([{ type: 'text', text: 'Not logged in' }])
  })

  it('maps stream deltas and results', () => {
    expect(translateStreamDelta({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'he' } },
    })).toEqual({ block: 'text', index: 2, text: 'he' })
    expect(translateStreamDelta({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '' } },
    })).toBeUndefined()
    expect(translateStreamDelta({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } },
    })).toBeUndefined()
    expect(translateStreamDelta({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } },
    })).toEqual({ block: 'reasoning', index: 0, text: 'hm' })
    expect(translateStreamDelta({ type: 'stream_event', event: { type: 'content_block_start' } })).toBeUndefined()
    expect(translateStreamMessageStart({
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'msg-1' } },
    })).toBe('msg-1')
    expect(translateStreamMessageStart({ type: 'stream_event', event: { type: 'content_block_delta' } })).toBeUndefined()
    expect(translateResult({ subtype: 'success', is_error: false, stop_reason: 'end_turn' })).toEqual({ reason: 'completed' })
    expect(translateResult({ subtype: 'success', is_error: false, stop_reason: 'refusal' })).toEqual({ reason: 'refusal' })
    const error = translateResult({ subtype: 'error_during_execution', is_error: true, errors: ['boom'] })
    expect(error.reason).toBe('error')
    if (error.reason !== 'error') throw new Error('expected error turn end')
    expect(error.error.message).toContain('boom')
    expect(error.error.code).toBe('CLAUDE_CODE_ERROR_DURING_EXECUTION')
    const loginError = translateResult({ subtype: 'success', is_error: true, result: 'Not logged in', stop_reason: 'stop_sequence' })
    expect(loginError).toEqual({ reason: 'error', error: { message: 'Not logged in', code: 'CLAUDE_CODE_ERROR_RESULT' } })
  })

  it('exposes the Claude message id and drops empty blocks', () => {
    const result = translateAssistant({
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
    }, name => name)
    expect(result.messageId).toBe('msg-1')
    expect(result.content).toEqual([{ type: 'text', text: 'hi' }])
  })

  it('normalizes the model catalog and validates effort/mode ids', () => {
    const models = buildModelCatalog([{ value: 'default', displayName: 'Default', description: 'default model' }, { value: 'sonnet', displayName: 'Sonnet', description: 'fast', supportedEffortLevels: ['low', 'high', 'low', 'bogus'] }])
    expect(models).toEqual([
      { id: 'default', name: 'Default', description: 'default model', reasoningEfforts: [], defaultReasoningEffort: null },
      { id: 'sonnet', name: 'Sonnet', description: 'fast', reasoningEfforts: [{ id: 'low' }, { id: 'high' }], defaultReasoningEffort: 'low' },
    ])
    expect(() => buildModelCatalog([])).toThrow(/any models/)
    expect(() => buildModelCatalog([{ value: 'x' }, { value: 'x' }])).toThrow(/duplicate model/)
    expect(isEffortLevel('high')).toBe(true)
    expect(isEffortLevel('bogus')).toBe(false)
    expect(isModeId('plan')).toBe(true)
    expect(isModeId('bypassPermissions')).toBe(false)
  })
})