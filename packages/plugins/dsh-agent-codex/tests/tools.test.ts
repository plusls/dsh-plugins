import net from 'node:net'
import { describe, expect, it } from 'vitest'
import type {
  HarnessLaunch,
  HarnessToolCall,
  HarnessToolDefinition,
  HarnessToolResult,
} from '@plusls/dsh-agent-hub'
import { bridgeParentMessageSchema, type BridgeParentMessage } from '../src/bridge-protocol.ts'
import { LaunchToolBridge } from '../src/tools.ts'

function makeLaunch(
  tools: readonly HarnessToolDefinition[],
  callTool: (request: HarnessToolCall) => Promise<HarnessToolResult>,
): HarnessLaunch {
  return {
    sessionId: 'session-tools',
    cwd: '/tmp',
    config: { mode: 'default' },
    origin: { kind: 'create' },
    systemPrompt: '',
    tools: { listTools: async () => tools, callTool },
    persistence: { read: async () => null, write: async () => undefined },
    interactions: {
      request: async () => {
        throw new Error('unexpected interaction')
      },
    },
    attachments: {
      readImage: async (attachment) => ({ attachment, data: new Uint8Array() }),
      readFile: async () => new Uint8Array(),
    },
    signal: new AbortController().signal,
  }
}

interface BridgeClient {
  readonly socket: net.Socket
  send: (message: unknown) => void
  nextMessage: () => Promise<BridgeParentMessage>
}

async function connect(address: { host: string; port: number }): Promise<BridgeClient> {
  const socket = net.connect({ host: address.host, port: address.port })
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => {
      resolve()
    })
    socket.once('error', reject)
  })
  socket.setEncoding('utf8')
  let buffer = ''
  const lines: string[] = []
  const waiters: (() => void)[] = []
  socket.on('data', (chunk: string) => {
    buffer += chunk
    let index: number
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line.length === 0) continue
      lines.push(line)
      for (const waiter of waiters.splice(0)) waiter()
    }
  })
  const takeLine = (): string => {
    const line = lines.shift()
    if (line === undefined) throw new Error('bridge response queue is empty')
    return line
  }
  const nextLine = async (): Promise<string> => {
    if (lines.length > 0) return takeLine()
    return await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('timed out waiting for bridge response'))
      }, 2000)
      waiters.push(() => {
        clearTimeout(timer)
        resolve(takeLine())
      })
    })
  }
  return {
    socket,
    send: (message) => {
      socket.write(JSON.stringify(message) + '\n')
    },
    nextMessage: async () => {
      const line = await nextLine()
      const raw: unknown = JSON.parse(line)
      return bridgeParentMessageSchema.parse(raw)
    },
  }
}

describe('Codex tools MCP bridge', () => {
  it('sends response envelopes accepted by the shared parent protocol', async () => {
    const tools: HarnessToolDefinition[] = [
      {
        name: 'smoke_echo',
        description: 'Echo',
        parameters: { type: 'object', properties: { text: { type: 'string' } } },
      },
      { name: 'fail_tool', description: 'Fail', parameters: { type: 'object', properties: {} } },
    ]
    const bridge = new LaunchToolBridge(
      makeLaunch(tools, async (request) => {
        if (request.name === 'fail_tool') throw new Error('')
        return { content: [{ type: 'text', text: 'ok' }], isError: false }
      }),
      () => undefined,
    )
    bridge.setDshToolCallHandler(async () => undefined)
    const address = await bridge.start()
    const client = await connect(address)
    try {
      client.send({ type: 'hello', token: address.token })
      client.send({ type: 'listTools', requestId: 'list-1' })
      const listed = await client.nextMessage()
      expect(listed.kind).toBe('result')
      if (listed.kind !== 'result') throw new Error('missing listTools result')
      expect(listed.result).toMatchObject({
        tools: [{ name: 'smoke_echo' }, { name: 'fail_tool' }],
      })

      client.send({
        type: 'callTool',
        requestId: 'call-1',
        mcpRequestId: 'mcp-1',
        callId: 'call-id-1',
        name: 'smoke_echo',
        arguments: { text: 'ok' },
      })
      const success = await client.nextMessage()
      expect(success.kind).toBe('result')
      if (success.kind !== 'result') throw new Error('missing callTool result')
      expect(success.result).toMatchObject({
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
      })

      client.send({
        type: 'callTool',
        requestId: 'call-2',
        mcpRequestId: 'mcp-2',
        callId: 'call-id-2',
        name: 'fail_tool',
        arguments: {},
      })
      const failure = await client.nextMessage()
      expect(failure.kind).toBe('error')
      if (failure.kind !== 'error') throw new Error('missing callTool error')
      expect(failure.message.length).toBeGreaterThan(0)
    } finally {
      client.socket.destroy()
      await bridge.close()
    }
  })
})
