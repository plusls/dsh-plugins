import { describe, expect, it } from 'vitest'
import {
  bridgeCallToolResultSchema,
  bridgeChildMessageSchema,
  bridgeEnvSchema,
  bridgeParentMessageSchema,
  mcpIncomingMessageSchema,
  mcpToolCallParamsSchema,
} from '../src/bridge-protocol.ts'

describe('MCP bridge protocol boundary', () => {
  it('validates bridge environment variables strictly', () => {
    expect(
      bridgeEnvSchema.parse({
        DSH_CODEX_BRIDGE_HOST: '127.0.0.1',
        DSH_CODEX_BRIDGE_PORT: '4321',
        DSH_CODEX_BRIDGE_TOKEN: 'secret',
      }),
    ).toEqual({
      DSH_CODEX_BRIDGE_HOST: '127.0.0.1',
      DSH_CODEX_BRIDGE_PORT: '4321',
      DSH_CODEX_BRIDGE_TOKEN: 'secret',
    })
    expect(() => bridgeEnvSchema.parse({})).toThrow()
    expect(() =>
      bridgeEnvSchema.parse({
        DSH_CODEX_BRIDGE_HOST: '127.0.0.1',
        DSH_CODEX_BRIDGE_PORT: '0',
        DSH_CODEX_BRIDGE_TOKEN: 'secret',
      }),
    ).toThrow()
    expect(() =>
      bridgeEnvSchema.parse({
        DSH_CODEX_BRIDGE_HOST: '',
        DSH_CODEX_BRIDGE_PORT: '4321',
        DSH_CODEX_BRIDGE_TOKEN: 'secret',
      }),
    ).toThrow()
  })

  it('validates child and parent bridge messages as discriminated unions', () => {
    expect(bridgeChildMessageSchema.parse({ type: 'hello', token: 't' })).toEqual({
      type: 'hello',
      token: 't',
    })
    expect(bridgeChildMessageSchema.parse({ type: 'listTools', requestId: 'r1' })).toEqual({
      type: 'listTools',
      requestId: 'r1',
    })
    expect(() => bridgeChildMessageSchema.parse({ type: 'listTools' })).toThrow()
    expect(() =>
      bridgeChildMessageSchema.parse({
        type: 'callTool',
        requestId: 'r1',
        mcpRequestId: 'm',
        callId: '',
        name: 'x',
        arguments: {},
      }),
    ).toThrow()
    expect(bridgeParentMessageSchema.parse({ type: 'toolsChanged' })).toEqual({
      kind: 'toolsChanged',
    })
    expect(
      bridgeParentMessageSchema.parse({ type: 'response', requestId: 'r1', result: { ok: true } }),
    ).toEqual({ kind: 'result', requestId: 'r1', result: { ok: true } })
    expect(
      bridgeParentMessageSchema.parse({ type: 'response', requestId: 'r1', error: 'bad' }),
    ).toEqual({ kind: 'error', requestId: 'r1', message: 'bad' })
    expect(() =>
      bridgeParentMessageSchema.parse({
        type: 'response',
        requestId: 'r1',
        error: { message: 'bad' },
      }),
    ).toThrow()
    expect(() =>
      bridgeParentMessageSchema.parse({
        type: 'response',
        requestId: 'r1',
        result: {},
        error: 'bad',
      }),
    ).toThrow()
  })

  it('validates MCP messages and tool call arguments', () => {
    expect(
      mcpIncomingMessageSchema.parse({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    ).toMatchObject({ kind: 'request', id: 1, method: 'tools/list' })
    expect(() => mcpIncomingMessageSchema.parse({ id: 1 })).toThrow()
    expect(() => mcpIncomingMessageSchema.parse({ id: 1, method: 'tools/list' })).toThrow(/jsonrpc/)
    expect(() => mcpIncomingMessageSchema.parse({ id: {}, method: 'tools/list' })).toThrow()
    expect(
      mcpToolCallParamsSchema.parse({
        name: 'smoke_echo',
        arguments: { text: 'ok' },
        _meta: { callId: 'call_1' },
      }),
    ).toMatchObject({ name: 'smoke_echo', meta: { callId: 'call_1' } })
    expect(() =>
      mcpToolCallParamsSchema.parse({ name: 'x', arguments: null, _meta: { callId: 'c' } }),
    ).toThrow()
    expect(() => mcpToolCallParamsSchema.parse({ name: 'x', arguments: {}, _meta: {} })).toThrow()
    expect(
      bridgeCallToolResultSchema.parse({
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
      }),
    ).toMatchObject({ isError: false })
    expect(() =>
      bridgeCallToolResultSchema.parse({
        content: [{ type: 'image' }],
        isError: false,
      }),
    ).toThrow()
  })
})
