/** Codex 子进程内的 stdio MCP 桥：把 MCP 请求转发给 adapter 进程的本地 socket，边界全部用 zod 解析。 */

import net from 'node:net'
import {
  bridgeCallToolResultSchema,
  bridgeChildMessageSchema,
  bridgeEnvSchema,
  bridgeParentMessageSchema,
  bridgeToolsListResultSchema,
  bridgeJsonObjectSchema,
  mcpCancelledNotificationSchema,
  mcpIncomingMessageSchema,
  mcpInitializeParamsSchema,
  mcpToolCallParamsSchema,
  type BridgeChildMessage,
  type McpIncomingMessage,
  type McpRequestId,
} from './bridge-protocol.ts'

interface ParentPending {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
}

const parsedEnv = bridgeEnvSchema.safeParse(process.env)
if (!parsedEnv.success) {
  process.stderr.write('dsh-agent-codex MCP bridge: invalid environment: ' + parsedEnv.error.message + '\n')
  process.exit(1)
}
const env = parsedEnv.data
const host = env.DSH_CODEX_BRIDGE_HOST
const port = Number(env.DSH_CODEX_BRIDGE_PORT)
const token = env.DSH_CODEX_BRIDGE_TOKEN

const pending = new Map<string, ParentPending>()
const queued: string[] = []
let socket: net.Socket | undefined
let ready = false
let ending = false
let inputBuffer = ''
let parentBuffer = ''

function writeMcp(message: unknown): void {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function writeMcpError(id: McpRequestId | null, code: number, message: string): void {
  writeMcp({ jsonrpc: '2.0', id, error: { code, message } })
}

function sendParent(message: BridgeChildMessage): void {
  const validated = bridgeChildMessageSchema.parse(message)
  const line = JSON.stringify(validated) + '\n'
  if (socket !== undefined && ready && !socket.destroyed) socket.write(line)
  else queued.push(line)
}

function flushQueued(): void {
  if (socket === undefined || !ready || socket.destroyed) return
  for (const line of queued.splice(0)) socket.write(line)
}

function mcpRequestKey(id: McpRequestId): string {
  return typeof id === 'number' ? 'n:' + String(id) : 's:' + id
}

function failBridge(message: string): never {
  process.stderr.write('dsh-agent-codex MCP bridge: ' + message + '\n')
  for (const waiter of pending.values()) waiter.reject(new Error(message))
  pending.clear()
  process.exit(1)
}

let bridgeRequestCounter = 0

function nextBridgeRequestId(): string {
  bridgeRequestCounter += 1
  return 'bridge-' + String(bridgeRequestCounter)
}

function listToolsParent(): Promise<unknown> {
  const requestId = nextBridgeRequestId()
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject })
    sendParent({ type: 'listTools', requestId })
  })
}

function callToolParent(payload: {
  readonly mcpRequestId: string
  readonly callId: string
  readonly name: string
  readonly arguments: Readonly<Record<string, unknown>>
}): Promise<unknown> {
  const requestId = nextBridgeRequestId()
  const parsedArguments = bridgeJsonObjectSchema.parse(payload.arguments)
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject })
    sendParent({
      type: 'callTool',
      requestId,
      mcpRequestId: payload.mcpRequestId,
      callId: payload.callId,
      name: payload.name,
      arguments: parsedArguments,
    })
  })
}

async function handleMcpRequest(message: Extract<McpIncomingMessage, { readonly kind: 'request' }>): Promise<void> {
  const { id, method, params } = message
  try {
    switch (method) {
      case 'initialize': {
        const parsed = mcpInitializeParamsSchema.parse(params)
        writeMcp({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: parsed.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'dsh-agent-hub', version: '1' },
          },
        })
        return
      }
      case 'ping':
        writeMcp({ jsonrpc: '2.0', id, result: {} })
        return
      case 'tools/list': {
        const result = await listToolsParent()
        const validated = bridgeToolsListResultSchema.parse(result)
        writeMcp({ jsonrpc: '2.0', id, result: validated })
        return
      }
      case 'tools/call': {
        const parsed = mcpToolCallParamsSchema.parse(params)
        const result = await callToolParent({
          mcpRequestId: mcpRequestKey(id),
          callId: parsed.meta.callId,
          name: parsed.name,
          arguments: parsed.arguments,
        })
        const validated = bridgeCallToolResultSchema.parse(result)
        writeMcp({ jsonrpc: '2.0', id, result: validated })
        return
      }
      default:
        writeMcpError(id, -32601, 'unsupported MCP method: ' + method)
    }
  } catch (error: unknown) {
    writeMcpError(id, -32603, error instanceof Error ? error.message : String(error))
  }
}

function handleMcpNotification(method: string, params: unknown): void {
  if (method === 'notifications/initialized') return
  if (method === 'notifications/cancelled') {
    const parsed = mcpCancelledNotificationSchema.parse(params)
    sendParent({ type: 'cancelCall', mcpRequestId: mcpRequestKey(parsed.requestId) })
  }
}

function handleMcpLine(line: string): void {
  let value: unknown
  try {
    value = JSON.parse(line) as unknown
  } catch (error: unknown) {
    process.stderr.write('dsh-agent-codex MCP bridge: invalid JSON from Codex: ' + String(error) + '\n')
    writeMcpError(null, -32700, 'Parse error')
    return
  }
  const parsed = mcpIncomingMessageSchema.safeParse(value)
  if (!parsed.success) {
    process.stderr.write('dsh-agent-codex MCP bridge: invalid MCP request: ' + parsed.error.message + '\n')
    writeMcpError(null, -32600, 'Invalid Request')
    return
  }
  if (parsed.data.kind === 'request') {
    void handleMcpRequest(parsed.data)
    return
  }
  const message = parsed.data
  try {
    handleMcpNotification(message.method, message.params)
  } catch (error: unknown) {
    failBridge('invalid MCP notification ' + message.method + ': ' + (error instanceof Error ? error.message : String(error)))
  }
}

function consumeStdin(chunk: string): void {
  inputBuffer += chunk
  let index: number
  while ((index = inputBuffer.indexOf('\n')) >= 0) {
    const line = inputBuffer.slice(0, index).trim()
    inputBuffer = inputBuffer.slice(index + 1)
    if (line.length > 0) handleMcpLine(line)
  }
}

function handleParentLine(line: string): void {
  let value: unknown
  try {
    value = JSON.parse(line) as unknown
  } catch (error: unknown) {
    failBridge('invalid JSON from adapter: ' + String(error))
  }
  const parsed = bridgeParentMessageSchema.safeParse(value)
  if (!parsed.success) {
    failBridge('invalid bridge message from adapter: ' + parsed.error.message)
  }
  const message = parsed.data
  if (message.kind === 'toolsChanged') {
    writeMcp({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    return
  }
  const waiter = pending.get(message.requestId)
  if (waiter === undefined) {
    failBridge('received response for unknown bridge request ' + message.requestId)
  }
  pending.delete(message.requestId)
  if (message.kind === 'error') waiter.reject(new Error(message.message))
  else waiter.resolve(message.result)
}

function consumeSocket(chunk: string): void {
  parentBuffer += chunk
  let index: number
  while ((index = parentBuffer.indexOf('\n')) >= 0) {
    const line = parentBuffer.slice(0, index).trim()
    parentBuffer = parentBuffer.slice(index + 1)
    if (line.length > 0) handleParentLine(line)
  }
}

function connect(): void {
  socket = net.connect({ host, port }, () => {
    ready = true
    sendParent({ type: 'hello', token })
    flushQueued()
  })
  socket.setEncoding('utf8')
  socket.on('data', (chunk: string) => { consumeSocket(chunk) })
  socket.on('error', error => {
    failBridge('bridge socket error: ' + error.message)
  })
  socket.on('close', () => {
    if (ending) process.exit(0)
    failBridge('bridge socket closed unexpectedly')
  })
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk: string) => { consumeStdin(chunk) })
process.stdin.on('end', () => {
  ending = true
  process.exit(0)
})
process.on('SIGTERM', () => {
  ending = true
  process.exit(0)
})
connect()
