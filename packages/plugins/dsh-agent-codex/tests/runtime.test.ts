import { describe, expect, it } from 'vitest'
import { jsonRpcMessageSchema } from '../src/protocol.ts'

describe('Codex JSON-RPC boundary', () => {
  it('parses requests, notifications, success and error responses', () => {
    expect(jsonRpcMessageSchema.parse({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }))
      .toMatchObject({ kind: 'request', id: 1, method: 'initialize' })
    expect(jsonRpcMessageSchema.parse({ method: 'initialized', params: {} }))
      .toMatchObject({ kind: 'notification', method: 'initialized' })
    expect(jsonRpcMessageSchema.parse({ id: 2, result: null })).toEqual({ kind: 'success', id: 2, result: null })
    expect(jsonRpcMessageSchema.parse({ id: 3, error: { code: -1, message: 'bad' } }))
      .toEqual({ kind: 'error', id: 3, error: { code: -1, message: 'bad' } })
  })

  it('rejects invalid response shapes', () => {
    expect(() => jsonRpcMessageSchema.parse({ id: 1, error: null })).toThrow()
    expect(() => jsonRpcMessageSchema.parse({ id: 1, result: {}, error: { code: 1, message: 'x' } })).toThrow()
    expect(() => jsonRpcMessageSchema.parse({ id: 1, error: { code: 'bad', message: 'x' } })).toThrow()
    expect(() => jsonRpcMessageSchema.parse({ method: '' })).toThrow()
    expect(() => jsonRpcMessageSchema.parse([])).toThrow()
  })
})
