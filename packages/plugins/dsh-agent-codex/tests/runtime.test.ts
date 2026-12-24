import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { jsonRpcMessageSchema } from '../src/protocol.ts'
import { createCodexRuntime, type CodexExitInfo } from '../src/runtime.ts'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fakeServer(script: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-runtime-'))
  roots.push(root)
  const file = join(root, 'fake-codex')
  await writeFile(file, '#!/bin/sh\n' + script)
  await chmod(file, 0o755)
  return file
}

describe('Codex runtime protocol', () => {
  it('rejects malformed JSON-RPC lines and closes pending requests with a fatal exit', async () => {
    const executable = await fakeServer(`IFS= read -r line
printf 'not-json\n'
while IFS= read -r rest; do :; done
`)
    const warnings: string[] = []
    const server = await createCodexRuntime().start({
      executable,
      env: process.env,
      cwd: tmpdir(),
      warn: (message) => {
        warnings.push(message)
      },
    })
    const exits: CodexExitInfo[] = []
    server.onExit((info) => {
      exits.push(info)
    })
    await expect(server.request('initialize', {})).rejects.toThrow(/invalid JSON/)
    expect(exits).toHaveLength(1)
    expect(exits[0]).toMatchObject({ kind: 'error' })
    expect(warnings.some((message) => message.includes('invalid JSON'))).toBe(true)
    await server.close()
  })

  it('ignores a throwing notification handler without rejecting active RPC requests', async () => {
    const executable = await fakeServer(`IFS= read -r line
printf '{"method":"test/notification","params":{}}\n'
printf '{"id":1,"result":{"ok":true}}\n'
while IFS= read -r rest; do :; done
`)
    const warnings: string[] = []
    const server = await createCodexRuntime().start({
      executable,
      env: process.env,
      cwd: tmpdir(),
      warn: (message) => {
        warnings.push(message)
      },
    })
    server.onNotification(() => {
      throw new Error('handler boom')
    })
    await expect(server.request('initialize', {})).resolves.toEqual({ ok: true })
    expect(warnings.some((message) => message.includes('notification handler failed'))).toBe(true)
    await server.close()
  })
})

describe('Codex JSON-RPC boundary', () => {
  it('parses requests, notifications, success and error responses', () => {
    expect(
      jsonRpcMessageSchema.parse({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    ).toMatchObject({ kind: 'request', id: 1, method: 'initialize' })
    expect(jsonRpcMessageSchema.parse({ method: 'initialized', params: {} })).toMatchObject({
      kind: 'notification',
      method: 'initialized',
    })
    expect(jsonRpcMessageSchema.parse({ id: 2, result: null })).toEqual({
      kind: 'success',
      id: 2,
      result: null,
    })
    expect(jsonRpcMessageSchema.parse({ id: 3, error: { code: -1, message: 'bad' } })).toEqual({
      kind: 'error',
      id: 3,
      error: { code: -1, message: 'bad' },
    })
  })

  it('rejects invalid response shapes', () => {
    expect(() => jsonRpcMessageSchema.parse({ id: 1, error: null })).toThrow()
    expect(() =>
      jsonRpcMessageSchema.parse({ id: 1, result: {}, error: { code: 1, message: 'x' } }),
    ).toThrow()
    expect(() =>
      jsonRpcMessageSchema.parse({ id: 1, error: { code: 'bad', message: 'x' } }),
    ).toThrow()
    expect(() => jsonRpcMessageSchema.parse({ method: '' })).toThrow()
    expect(() => jsonRpcMessageSchema.parse([])).toThrow()
    expect(() => jsonRpcMessageSchema.parse({ id: 1, method: 'a', result: 1 })).toThrow()
    expect(() =>
      jsonRpcMessageSchema.parse({ id: {}, method: 'turn/completed', params: {} }),
    ).toThrow()
    expect(() => jsonRpcMessageSchema.parse({ jsonrpc: '1.0', id: 1, result: null })).toThrow()
    expect(jsonRpcMessageSchema.parse({ jsonrpc: '2.0', method: 'x' })).toMatchObject({
      kind: 'notification',
    })
    expect(jsonRpcMessageSchema.parse({ method: 'x' })).toMatchObject({ kind: 'notification' })
    expect(jsonRpcMessageSchema.parse({ method: 'x', emittedAtMs: 123 })).toMatchObject({
      kind: 'notification',
    })
  })
})
