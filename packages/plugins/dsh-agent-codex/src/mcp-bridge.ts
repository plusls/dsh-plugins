/** Codex 子进程内的 stdio MCP 桥：把 MCP 请求转发给 adapter 进程的本地 socket。 */

import net from 'node:net'

interface ParentPending {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const host = process.env['DSH_CODEX_BRIDGE_HOST'] ?? '127.0.0.1'
const port = Number(process.env['DSH_CODEX_BRIDGE_PORT'])
const token = process.env['DSH_CODEX_BRIDGE_TOKEN'] ?? ''

if (!Number.isInteger(port) || port <= 0 || port > 65535 || token.length === 0) {
  process.stderr.write('dsh-agent-codex MCP bridge: missing DSH_CODEX_BRIDGE_PORT or DSH_CODEX_BRIDGE_TOKEN\n')
  process.exit(1)
}

const pending = new Map<string, ParentPending>()
const queued: string[] = []
let socket: net.Socket | undefined
let ready = false
let inputBuffer = ''
let parentBuffer = ''
let requestCounter = 0

function writeMcp(message: unknown): void {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function sendParent(message: unknown): void {
  const line = JSON.stringify(message) + '\n'
  if (socket !== undefined && ready && !socket.destroyed) socket.write(line)
  else queued.push(line)
}

function flushQueued(): void {
  if (socket === undefined || !ready || socket.destroyed) return
  for (const line of queued.splice(0)) socket.write(line)
}

function requestParent(type: string, payload: Record<string, unknown>): Promise<unknown> {
  const requestId = 'bridge-' + String(++requestCounter)
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject })
    sendParent({ type, requestId, ...payload })
  })
}

function respondError(id: unknown, message: string): void {
  if (id === undefined) return
  writeMcp({ jsonrpc: '2.0', id, error: { code: -32603, message } })
}

async function handleMcpRequest(message: Record<string, unknown>): Promise<void> {
  const id = message['id']
  const method = message['method']
  const params = isRecord(message['params']) ? message['params'] : {}
  try {
    if (method === 'initialize') {
      writeMcp({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'dsh-agent-hub', version: '1' },
        },
      })
      return
    }
    if (method === 'ping') {
      writeMcp({ jsonrpc: '2.0', id, result: {} })
      return
    }
    if (method === 'tools/list') {
      const result = await requestParent('listTools', {})
      writeMcp({ jsonrpc: '2.0', id, result })
      return
    }
    if (method === 'tools/call') {
      const result = await requestParent('callTool', {
        mcpRequestId: String(id),
        name: typeof params['name'] === 'string' ? params['name'] : '',
        arguments: params['arguments'] ?? {},
        meta: params['_meta'] ?? null,
      })
      if (isRecord(result)) {
        const error = typeof result['error'] === 'string' ? result['error'] : undefined
        if (error !== undefined) respondError(id, error)
        else writeMcp({ jsonrpc: '2.0', id, result })
      } else {
        respondError(id, 'Codex MCP bridge received an invalid response')
      }
      return
    }
    respondError(id, 'unsupported MCP method: ' + String(method))
  } catch (error: unknown) {
    respondError(id, error instanceof Error ? error.message : String(error))
  }
}

function handleMcpMessage(message: Record<string, unknown>): void {
  const method = message['method']
  if (method === 'notifications/initialized') return
  if (method === 'notifications/cancelled') {
    const params = isRecord(message['params']) ? message['params'] : {}
    sendParent({ type: 'cancelCall', mcpRequestId: String(params['requestId']) })
    return
  }
  if (message['id'] === undefined) return
  void handleMcpRequest(message)
}

function consumeStdin(chunk: string): void {
  inputBuffer += chunk
  let index: number
  while ((index = inputBuffer.indexOf('\n')) >= 0) {
    const line = inputBuffer.slice(0, index).trim()
    inputBuffer = inputBuffer.slice(index + 1)
    if (line.length === 0) continue
    let parsed: unknown
    try { parsed = JSON.parse(line) } catch { continue }
    if (!isRecord(parsed)) continue
    handleMcpMessage(parsed)
  }
}

function handleParentLine(line: string): void {
  let parsed: unknown
  try { parsed = JSON.parse(line) } catch { return }
  if (!isRecord(parsed)) return
  if (parsed['type'] === 'toolsChanged') {
    writeMcp({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    return
  }
  if (parsed['type'] === 'response') {
    const requestId = parsed['requestId']
    if (typeof requestId !== 'string') return
    const waiter = pending.get(requestId)
    if (waiter === undefined) return
    pending.delete(requestId)
    const error = parsed['error']
    if (typeof error === 'string') waiter.reject(new Error(error))
    else waiter.resolve(parsed['result'])
  }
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
  socket.on('error', () => { process.exit(0) })
  socket.on('close', () => { process.exit(0) })
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk: string) => { consumeStdin(chunk) })
process.stdin.on('end', () => { process.exit(0) })
process.on('SIGTERM', () => { process.exit(0) })
connect()