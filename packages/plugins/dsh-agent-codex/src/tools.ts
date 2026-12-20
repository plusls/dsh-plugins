/** DSH tools pipeline 的本地 stdio MCP 桥接：adapter 侧 socket 服务与工具目录映射。 */

import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { fileURLToPath } from 'node:url'
import {
  HARNESS_MCP_SERVER_NAME,
  HARNESS_MCP_TOOL_PREFIX,
  type ContentBlock,
  type HarnessLaunch,
  type HarnessToolDefinition,
} from '@plusls/dsh-agent-hub'
import { asRecord } from './record.ts'

export const TOOL_SERVER_NAME = HARNESS_MCP_SERVER_NAME
export const TOOL_PREFIX = HARNESS_MCP_TOOL_PREFIX

const SAFE_TOOL_NAME = /^[A-Za-z0-9_-]+$/
const MAX_UNAUTH_BUFFER_BYTES = 16 * 1024
const MAX_MESSAGE_BUFFER_BYTES = 1024 * 1024

interface ToolListing {
  readonly definitions: readonly HarnessToolDefinition[]
  readonly originalByWire: ReadonlyMap<string, string>
  readonly wireByOriginal: ReadonlyMap<string, string>
  readonly fingerprint: string
}

export interface CodexMcpContent {
  readonly type: 'text' | 'image' | 'resource' | 'audio'
  readonly text?: string
  readonly data?: string
  readonly mimeType?: string
  readonly resource?: {
    readonly uri: string
    readonly mimeType?: string
    readonly blob?: string
    readonly text?: string
  }
}

export interface DshToolCall {
  readonly callId: string
  readonly name: string
  readonly arguments: string
  readonly signal: AbortSignal
}

export type DshToolCallHandler = (call: DshToolCall) => Promise<void> | void

export interface ToolBridgeAddress {
  readonly host: string
  readonly port: number
  readonly token: string
  readonly scriptPath: string
}

function wireNameFor(name: string, used: Set<string>): string {
  const base = SAFE_TOOL_NAME.test(name) ? name : name.replace(/[^A-Za-z0-9_-]/g, '_')
  let candidate = base.length === 0 ? 'tool' : base
  let suffix = 1
  while (used.has(candidate)) {
    candidate = (base.length === 0 ? 'tool' : base) + '_' + String(suffix)
    suffix++
  }
  used.add(candidate)
  return candidate
}

function buildListing(definitions: readonly HarnessToolDefinition[]): ToolListing {
  const used = new Set<string>()
  const originalByWire = new Map<string, string>()
  const wireByOriginal = new Map<string, string>()
  for (const definition of definitions) {
    const wire = wireNameFor(definition.name, used)
    originalByWire.set(wire, definition.name)
    wireByOriginal.set(definition.name, wire)
  }
  return {
    definitions,
    originalByWire,
    wireByOriginal,
    fingerprint: JSON.stringify(definitions.map(definition => [definition.name, definition.description, definition.parameters])),
  }
}

function toolSchema(definition: HarnessToolDefinition): Record<string, unknown> {
  const kind = definition.parameters['type']
  if (kind !== undefined && kind !== 'object') {
    throw new TypeError('DSH tool ' + definition.name + ' parameters must be a JSON object schema')
  }
  return { ...definition.parameters, type: 'object' }
}

function metaCallId(meta: unknown): string {
  const record = asRecord(meta)
  const callId = record === undefined ? undefined : record['callId']
  if (typeof callId !== 'string' || callId.length === 0) {
    throw new TypeError('Codex MCP tool call has no callId metadata')
  }
  return callId
}

function base64(data: Uint8Array): string {
  return Buffer.from(data).toString('base64')
}

/** 定位构建后或源码运行时可用的 MCP 桥脚本路径。 */
export function resolveBridgeScriptPath(): string {
  for (const name of ['mcp-bridge.js', 'mcp-bridge.ts']) {
    const candidate = fileURLToPath(new URL('./' + name, import.meta.url))
    if (existsSync(candidate)) return candidate
  }
  throw new Error('Codex MCP bridge script is missing next to the plugin entry')
}

export class LaunchToolBridge {
  private readonly server: Server
  private readonly host = '127.0.0.1'
  private readonly token = randomBytes(24).toString('hex')
  private listing: ToolListing = buildListing([])
  private readonly allSockets = new Set<Socket>()
  private readonly connections = new Set<Socket>()
  private readonly pendingCalls = new Map<string, AbortController>()
  private callTail: Promise<void> = Promise.resolve()
  private readonly lifetime = new AbortController()
  private handler: DshToolCallHandler | undefined
  private port: number | undefined
  private closed = false

  constructor(
    private readonly launch: HarnessLaunch,
    private readonly warn: (message: string) => void,
  ) {
    this.server = createServer(socket => { this.accept(socket) })
    this.server.on('error', error => {
      this.warn('codex: MCP bridge socket error: ' + error.message)
    })
  }

  setDshToolCallHandler(handler: DshToolCallHandler): void {
    this.handler = handler
  }

  async start(): Promise<ToolBridgeAddress> {
    if (this.port !== undefined) throw new Error('Codex MCP bridge is already started')
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => { this.server.off('listening', onListening); reject(error) }
      const onListening = (): void => { this.server.off('error', onError); resolve() }
      this.server.once('error', onError)
      this.server.once('listening', onListening)
      this.server.listen(0, this.host)
    })
    const address = this.server.address()
    if (address === null || typeof address === 'string') {
      await this.close()
      throw new Error('Codex MCP bridge did not obtain a TCP port')
    }
    this.port = address.port
    return {
      host: this.host,
      port: this.port,
      token: this.token,
      scriptPath: resolveBridgeScriptPath(),
    }
  }

  async refresh(): Promise<void> {
    await this.reload(true)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.lifetime.abort(new Error('Codex MCP bridge closed'))
    for (const controller of this.pendingCalls.values()) controller.abort(new Error('Codex MCP bridge closed'))
    this.pendingCalls.clear()
    for (const socket of this.allSockets) socket.destroy()
    this.allSockets.clear()
    this.connections.clear()
    await new Promise<void>(resolve => {
      if (!this.server.listening) { resolve(); return }
      this.server.close(() => { resolve() })
    })
  }

  mcpServerConfig(): Record<string, unknown> {
    if (this.port === undefined) throw new Error('Codex MCP bridge is not started')
    return {
      command: process.execPath,
      args: [resolveBridgeScriptPath()],
      env: {
        DSH_CODEX_BRIDGE_HOST: this.host,
        DSH_CODEX_BRIDGE_PORT: String(this.port),
        DSH_CODEX_BRIDGE_TOKEN: this.token,
      },
      default_tools_approval_mode: 'approve',
    }
  }

  private async reload(notify: boolean): Promise<void> {
    const listing = buildListing(await this.launch.tools.listTools())
    if (listing.fingerprint === this.listing.fingerprint) return
    this.listing = listing
    if (notify) this.broadcast({ type: 'toolsChanged' })
  }

  private broadcast(message: unknown): void {
    const line = JSON.stringify(message) + '\n'
    for (const socket of this.connections) {
      if (!socket.destroyed) socket.write(line)
    }
  }

  private accept(socket: Socket): void {
    if (this.closed) { socket.destroy(); return }
    this.allSockets.add(socket)
    let authenticated = false
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      if (socket.destroyed) return
      buffer += chunk
      const limit = authenticated ? MAX_MESSAGE_BUFFER_BYTES : MAX_UNAUTH_BUFFER_BYTES
      if (buffer.length > limit) {
        this.warn('codex: MCP bridge connection exceeded the input buffer limit')
        socket.destroy()
        return
      }
      let index: number
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line.length === 0) continue
        let parsed: unknown
        try { parsed = JSON.parse(line) } catch { continue }
        const message = asRecord(parsed)
        if (message === undefined) continue
        if (!authenticated) {
          if (message['type'] === 'hello' && message['token'] === this.token) {
            authenticated = true
            this.connections.add(socket)
          } else {
            socket.destroy()
            return
          }
          continue
        }
        this.handleBridgeMessage(socket, message)
      }
    })
    const cleanup = (): void => {
      this.connections.delete(socket)
      this.allSockets.delete(socket)
    }
    socket.on('close', cleanup)
    socket.on('error', cleanup)
  }

  private handleBridgeMessage(socket: Socket, message: Readonly<Record<string, unknown>>): void {
    const type = message['type']
    if (type === 'cancelCall') {
      const mcpRequestId = typeof message['mcpRequestId'] === 'string' ? message['mcpRequestId'] : undefined
      if (mcpRequestId !== undefined) this.pendingCalls.get(mcpRequestId)?.abort(new Error('Codex cancelled the tool call'))
      return
    }
    const requestId = typeof message['requestId'] === 'string' ? message['requestId'] : undefined
    if (requestId === undefined) return
    if (type === 'listTools') {
      void (async () => {
        try {
          await this.reload(false)
          const tools = this.listing.definitions.map(definition => ({
            name: this.listing.wireByOriginal.get(definition.name) ?? definition.name,
            description: definition.description,
            inputSchema: toolSchema(definition),
          }))
          socket.write(JSON.stringify({ type: 'response', requestId, result: { tools } }) + '\n')
        } catch (error: unknown) {
          socket.write(JSON.stringify({ type: 'response', requestId, error: error instanceof Error ? error.message : String(error) }) + '\n')
        }
      })()
      return
    }
    if (type === 'callTool') {
      const mcpRequestId = typeof message['mcpRequestId'] === 'string' ? message['mcpRequestId'] : undefined
      const controller = new AbortController()
      if (mcpRequestId !== undefined) this.pendingCalls.set(mcpRequestId, controller)
      const run = this.callTail.then(async () => {
        try {
          await this.handleCall(socket, requestId, message, controller)
        } finally {
          if (mcpRequestId !== undefined) this.pendingCalls.delete(mcpRequestId)
        }
      })
      this.callTail = run.then(() => undefined, () => undefined)
    }
  }

  private async handleCall(
    socket: Socket,
    requestId: string,
    message: Readonly<Record<string, unknown>>,
    controller: AbortController,
  ): Promise<void> {
    const respond = (payload: Record<string, unknown>): void => {
      if (!socket.destroyed) socket.write(JSON.stringify({ type: 'response', requestId, ...payload }) + '\n')
    }
    const signal = AbortSignal.any([this.lifetime.signal, controller.signal])
    try {
      if (typeof message['name'] !== 'string' || message['name'].length === 0) {
        throw new TypeError('Codex MCP tool call has no tool name')
      }
      const wireName = message['name']
      const callId = metaCallId(message['meta'])
      const args = asRecord(message['arguments'])
      if (args === undefined) throw new TypeError('Codex MCP tool call arguments must be an object')
      const original = await this.resolveToolName(wireName)
      if (signal.aborted) throw new Error('Codex MCP tool call aborted')
      const argsJson = JSON.stringify(args)
      if (this.handler === undefined) throw new Error('Codex session is not ready for DSH tool calls')
      await this.handler({ callId, name: original, arguments: argsJson, signal })
      const result = await this.launch.tools.callTool({
        callId,
        name: original,
        arguments: argsJson,
        signal,
      })
      const content = await this.toMcpContent(result.content, signal)
      respond({ result: { content, isError: result.isError } })
    } catch (error: unknown) {
      respond({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  private async resolveToolName(wireName: string): Promise<string> {
    const found = this.listing.originalByWire.get(wireName)
    if (found !== undefined) return found
    await this.reload(false)
    const resolved = this.listing.originalByWire.get(wireName)
    if (resolved === undefined) throw new Error('unknown DSH tool ' + JSON.stringify(wireName))
    return resolved
  }

  private async toMcpContent(content: readonly ContentBlock[], signal: AbortSignal): Promise<CodexMcpContent[]> {
    const converted: CodexMcpContent[] = []
    for (const block of content) {
      switch (block.type) {
        case 'text':
          converted.push({ type: 'text', text: block.text })
          break
        case 'image': {
          const image = await this.launch.attachments.readImage(block.attachment, signal)
          converted.push({ type: 'image', data: base64(image.data), mimeType: image.attachment.mediaType })
          break
        }
        case 'file': {
          const data = await this.launch.attachments.readFile(block.attachment, signal)
          converted.push({
            type: 'resource',
            resource: {
              uri: 'attachment:' + encodeURIComponent(block.attachment.attachmentId),
              mimeType: 'application/octet-stream',
              blob: base64(data),
            },
          })
          break
        }
        case 'reasoning':
        case 'tool-call':
        case 'tool-addition':
        case 'tool-removal':
          break
        default: {
          const exhaustive: never = block
          throw new Error('unsupported tool result block ' + String(exhaustive))
        }
      }
    }
    return converted
  }
}