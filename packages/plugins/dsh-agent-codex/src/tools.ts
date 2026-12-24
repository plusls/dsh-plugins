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
import {
  bridgeChildMessageSchema,
  bridgeEnvSchema,
  bridgeJsonObjectSchema,
  type BridgeCallToolResult,
  type BridgeChildMessage,
  type BridgeEnv,
  type BridgeContentItem,
  type BridgeParentWireMessage,
  type BridgeToolsListResult,
} from './bridge-protocol.ts'
import { jsonText } from './json.ts'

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

interface CodexMcpServerConfig {
  readonly command: string
  readonly args: readonly string[]
  readonly env: BridgeEnv
  readonly default_tools_approval_mode: 'approve'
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
    fingerprint: JSON.stringify(
      definitions.map((definition) => [
        definition.name,
        definition.description,
        definition.parameters,
      ]),
    ),
  }
}

type BridgeToolSchema = BridgeToolsListResult['tools'][number]['inputSchema']

function toolSchema(definition: HarnessToolDefinition): BridgeToolSchema {
  const rootType = definition.parameters['type']
  if (rootType !== undefined && rootType !== 'object') {
    throw new TypeError(
      'DSH tool ' + JSON.stringify(definition.name) + ' parameters.type must be object',
    )
  }
  const parsed = bridgeJsonObjectSchema.safeParse({ ...definition.parameters, type: 'object' })
  if (!parsed.success) {
    throw new TypeError(
      'DSH tool ' +
        JSON.stringify(definition.name) +
        ' has invalid parameters: ' +
        parsed.error.message,
      { cause: parsed.error },
    )
  }
  return parsed.data
}

function errorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.length === 0 ? fallback : message
}

type BridgeResponsePayload =
  { readonly result: BridgeCallToolResult | BridgeToolsListResult } | { readonly error: string }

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

function parseJsonLine(line: string): unknown {
  try {
    return JSON.parse(line) as unknown
  } catch (error: unknown) {
    throw new SyntaxError('invalid bridge JSON line', { cause: error })
  }
}

export class LaunchToolBridge {
  private readonly server: Server
  private readonly host = '127.0.0.1'
  private readonly token: string
  private listing: ToolListing = buildListing([])
  private readonly allSockets = new Set<Socket>()
  private readonly connections = new Set<Socket>()
  private readonly pendingCalls = new Map<string, AbortController>()
  private callTail: Promise<void> = Promise.resolve()
  private handler: DshToolCallHandler | undefined
  private port: number | undefined
  private closed = false

  constructor(
    private readonly launch: HarnessLaunch,
    private readonly warn: (message: string) => void,
    token: string = randomBytes(24).toString('hex'),
  ) {
    this.token = token
    this.server = createServer((socket) => {
      this.accept(socket)
    })
    this.server.on('error', (error) => {
      this.warn('codex: MCP bridge socket error: ' + error.message)
    })
  }

  setDshToolCallHandler(handler: DshToolCallHandler): void {
    this.handler = handler
  }

  async start(): Promise<ToolBridgeAddress> {
    if (this.closed) throw new Error('Codex MCP bridge is closed')
    if (this.port !== undefined) throw new Error('Codex MCP bridge is already started')
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.server.off('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        this.server.off('error', onError)
        resolve()
      }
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
    this.port = undefined
    this.lifetimeAbort()
    for (const controller of this.pendingCalls.values())
      controller.abort(new Error('Codex MCP bridge closed'))
    this.pendingCalls.clear()
    for (const socket of this.allSockets) socket.destroy()
    this.allSockets.clear()
    this.connections.clear()
    await new Promise<void>((resolve) => {
      if (!this.server.listening) {
        resolve()
        return
      }
      this.server.close(() => {
        resolve()
      })
    })
  }

  private readonly lifetimeAbortController = new AbortController()
  private get lifetime(): AbortSignal {
    return this.lifetimeAbortController.signal
  }

  private lifetimeAbort(): void {
    this.lifetimeAbortController.abort(new Error('Codex MCP bridge closed'))
  }

  mcpServerConfig(): CodexMcpServerConfig {
    if (this.port === undefined) throw new Error('Codex MCP bridge is not started')
    const env = bridgeEnvSchema.parse({
      DSH_CODEX_BRIDGE_HOST: this.host,
      DSH_CODEX_BRIDGE_PORT: String(this.port),
      DSH_CODEX_BRIDGE_TOKEN: this.token,
    })
    return {
      command: process.execPath,
      args: [resolveBridgeScriptPath()],
      env,
      default_tools_approval_mode: 'approve',
    }
  }

  private async reload(notify: boolean): Promise<void> {
    const listing = buildListing(await this.launch.tools.listTools())
    if (listing.fingerprint === this.listing.fingerprint) return
    this.listing = listing
    if (notify) this.broadcast({ type: 'toolsChanged' })
  }

  private broadcast(message: BridgeParentWireMessage): void {
    const line = JSON.stringify(message) + '\n'
    for (const socket of this.connections) {
      if (!socket.destroyed) socket.write(line)
    }
  }

  private accept(socket: Socket): void {
    if (this.closed) {
      socket.destroy()
      return
    }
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
        let message: BridgeChildMessage
        try {
          message = bridgeChildMessageSchema.parse(parseJsonLine(line))
        } catch (error: unknown) {
          this.warn(
            'codex: MCP bridge protocol error: ' +
              (error instanceof Error ? error.message : String(error)),
          )
          socket.destroy()
          return
        }
        if (!authenticated) {
          if (message.type === 'hello' && message.token === this.token) {
            authenticated = true
            this.connections.add(socket)
          } else {
            socket.destroy()
            return
          }
          continue
        }
        if (message.type === 'hello') {
          socket.destroy()
          return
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

  private handleBridgeMessage(
    socket: Socket,
    message: Exclude<BridgeChildMessage, { type: 'hello' }>,
  ): void {
    switch (message.type) {
      case 'listTools':
        void this.handleListTools(socket, message.requestId)
        return
      case 'cancelCall':
        this.pendingCalls
          .get(message.mcpRequestId)
          ?.abort(new Error('Codex cancelled the tool call'))
        return
      case 'callTool': {
        const controller = new AbortController()
        this.pendingCalls.set(message.mcpRequestId, controller)
        const run = this.callTail.then(async () => {
          try {
            await this.handleCall(socket, message, controller)
          } finally {
            this.pendingCalls.delete(message.mcpRequestId)
          }
        })
        this.callTail = run.then(
          () => undefined,
          () => undefined,
        )
        return
      }
      default:
        return this.assertNeverBridge(message)
    }
  }

  private assertNeverBridge(value: never): never {
    throw new TypeError('unexpected bridge message ' + JSON.stringify(value))
  }

  private sendResponse(socket: Socket, requestId: string, payload: BridgeResponsePayload): void {
    if (socket.destroyed) return
    const message: BridgeParentWireMessage =
      'result' in payload
        ? { type: 'response', requestId, result: payload.result }
        : { type: 'response', requestId, error: payload.error }
    socket.write(JSON.stringify(message) + '\n')
  }

  private async handleListTools(socket: Socket, requestId: string): Promise<void> {
    try {
      await this.reload(false)
      const tools: BridgeToolsListResult['tools'] = this.listing.definitions.map((definition) => {
        const wireName = this.listing.wireByOriginal.get(definition.name)
        if (wireName === undefined) {
          throw new Error(
            'Codex MCP bridge is missing a wire name for DSH tool ' +
              JSON.stringify(definition.name),
          )
        }
        return {
          name: wireName,
          description: definition.description,
          inputSchema: toolSchema(definition),
        }
      })
      const result: BridgeToolsListResult = { tools }
      this.sendResponse(socket, requestId, { result })
    } catch (error: unknown) {
      this.sendResponse(socket, requestId, { error: errorMessage(error, 'listTools failed') })
    }
  }

  private async handleCall(
    socket: Socket,
    message: Extract<BridgeChildMessage, { type: 'callTool' }>,
    controller: AbortController,
  ): Promise<void> {
    const respond = (payload: BridgeResponsePayload): void => {
      this.sendResponse(socket, message.requestId, payload)
    }
    const signal = AbortSignal.any([this.lifetime, controller.signal])
    try {
      const original = await this.resolveToolName(message.name)
      if (signal.aborted) throw new Error('Codex MCP tool call aborted')
      const argsJson = jsonText(message.arguments)
      if (this.handler === undefined)
        throw new Error('Codex session is not ready for DSH tool calls')
      await this.handler({ callId: message.callId, name: original, arguments: argsJson, signal })
      const result = await this.launch.tools.callTool({
        callId: message.callId,
        name: original,
        arguments: argsJson,
        signal,
      })
      const content = await this.toMcpContent(result.content, signal)
      const toolResult: BridgeCallToolResult = { content, isError: result.isError }
      respond({ result: toolResult })
    } catch (error: unknown) {
      respond({ error: errorMessage(error, 'DSH tool ' + message.name + ' failed') })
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

  private async toMcpContent(
    content: readonly ContentBlock[],
    signal: AbortSignal,
  ): Promise<BridgeContentItem[]> {
    const converted: BridgeContentItem[] = []
    for (const block of content) {
      switch (block.type) {
        case 'text':
          converted.push({ type: 'text', text: block.text })
          break
        case 'image': {
          const image = await this.launch.attachments.readImage(block.attachment, signal)
          converted.push({
            type: 'image',
            data: base64(image.data),
            mimeType: image.attachment.mediaType,
          })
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
          throw new Error('unsupported tool result block ' + JSON.stringify(exhaustive))
        }
      }
    }
    return converted
  }
}
