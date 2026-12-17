/** DSH tools pipeline 的进程内 MCP 工具面。 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js'
import type {
  ContentBlock,
  HarnessLaunch,
  HarnessToolCall,
  HarnessToolDefinition,
  HarnessToolResult,
} from '@plusls/dsh-agent-hub'
import { asRecord } from './record.ts'

export const TOOL_SERVER_NAME = 'dsh'
export const TOOL_PREFIX = 'mcp__' + TOOL_SERVER_NAME + '__'

const CALL_ID_META_KEY = 'claudecode/toolUseId'
const SAFE_TOOL_NAME = /^[A-Za-z0-9_-]+$/
const STEP_RETRY_ATTEMPTS = 50
const STEP_RETRY_DELAY_MS = 20
const TRANSIENT_STEP_ERROR_MESSAGES = new Set([
  'harness tool call arrived outside an active step',
  'harness tool call arrived outside an open step',
])

interface ToolListing {
  readonly definitions: readonly HarnessToolDefinition[]
  readonly originalByWire: ReadonlyMap<string, string>
  readonly wireByOriginal: ReadonlyMap<string, string>
  readonly fingerprint: string
}

function wireNameFor(name: string, used: Set<string>): string {
  const base = SAFE_TOOL_NAME.test(name) ? name : name.replace(/[^A-Za-z0-9_-]/g, '_')
  let candidate = base.length === 0 ? 'tool' : base
  let suffix = 1
  while (used.has(candidate)) {
    candidate = (base.length === 0 ? 'tool' : base) + '_' + suffix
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

function toolSchema(definition: HarnessToolDefinition): Tool['inputSchema'] {
  const kind = definition.parameters['type']
  if (kind !== undefined && kind !== 'object') {
    throw new TypeError('DSH tool ' + definition.name + ' parameters must be a JSON object schema')
  }
  return { ...definition.parameters, type: 'object' }
}

function metaCallId(extra: unknown, request: unknown): string {
  const requestRecord = asRecord(request)
  const params = requestRecord === undefined ? undefined : asRecord(requestRecord['params'])
  const extraRecord = asRecord(extra)
  const meta = (extraRecord === undefined ? undefined : asRecord(extraRecord['_meta']))
    ?? (params === undefined ? undefined : asRecord(params['_meta']))
  const callId = meta?.[CALL_ID_META_KEY]
  if (typeof callId !== 'string' || callId.length === 0) {
    throw new TypeError('Claude Code MCP tool call has no ' + CALL_ID_META_KEY + ' metadata')
  }
  return callId
}

function base64(data: Uint8Array): string {
  return Buffer.from(data).toString('base64')
}

function isTransientStepError(error: unknown): boolean {
  return error instanceof Error && TRANSIENT_STEP_ERROR_MESSAGES.has(error.message)
}

async function delayForRetry(ms: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      reject(signal.reason instanceof Error ? signal.reason : new Error('tool call retry aborted'))
    }
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
}

export interface CallToolRetryOptions {
  readonly attempts?: number
  readonly delayMs?: number
}

/**
 * Hub 在处理前一条 assistant 事件时会关闭旧 step、等待 prepareStep 再开新 step（实测约 70-120ms），
 * 这期间到达的 MCP 工具请求会被 Hub 以 step 未就绪拒绝。这两个错误都发生在工具执行之前，
 * 短暂重试可以等 Hub 完成 step 切换；其余错误立即返回。
 */
export async function callToolWithStepRetry(
  launch: Pick<HarnessLaunch, 'tools'>,
  request: HarnessToolCall,
  options: CallToolRetryOptions = {},
): Promise<HarnessToolResult> {
  const attempts = options.attempts ?? STEP_RETRY_ATTEMPTS
  const delayMs = options.delayMs ?? STEP_RETRY_DELAY_MS
  for (let attempt = 1; ; attempt++) {
    request.signal.throwIfAborted()
    try {
      return await launch.tools.callTool(request)
    } catch (error: unknown) {
      if (attempt >= attempts || !isTransientStepError(error)) throw error
      await delayForRetry(delayMs, request.signal)
    }
  }
}

export class LaunchToolBridge {
  private readonly mcp: McpServer
  private listing: ToolListing = buildListing([])

  constructor(
    private readonly launch: HarnessLaunch,
    private readonly warn: (message: string) => void,
  ) {
    this.mcp = new McpServer({ name: 'dsh-agent-hub', version: '1' }, { capabilities: { tools: {} } })
    this.mcp.server.setRequestHandler(ListToolsRequestSchema, async () => {
      await this.reload(false)
      return {
        tools: this.listing.definitions.map(definition => ({
          name: this.listing.wireByOriginal.get(definition.name) ?? definition.name,
          description: definition.description,
          inputSchema: toolSchema(definition),
        })),
      }
    })
    this.mcp.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => await this.handleCall(request, extra))
  }

  get server(): McpServer { return this.mcp }

  /** Claude Code 助手消息中的 MCP 工具名映射回 DSH 工具名；非本桥工具返回 undefined。 */
  resolveToolName(name: string): string | undefined {
    if (!name.startsWith(TOOL_PREFIX)) return undefined
    const wire = name.slice(TOOL_PREFIX.length)
    return this.listing.originalByWire.get(wire)
  }

  async refresh(): Promise<void> {
    await this.reload(true)
  }

  async close(): Promise<void> {
    try { await this.mcp.close() } catch (error: unknown) { this.warn('claude-code: MCP server close failed: ' + String(error)) }
  }

  private async reload(notify: boolean): Promise<void> {
    const listing = buildListing(await this.launch.tools.listTools())
    if (listing.fingerprint === this.listing.fingerprint) return
    this.listing = listing
    if (!notify || !this.mcp.isConnected()) return
    try { await this.mcp.server.sendToolListChanged() } catch (error: unknown) {
      this.warn('claude-code: MCP tool list notification failed: ' + String(error))
    }
  }

  private async handleCall(request: { readonly params: { readonly name: string; readonly arguments?: Record<string, unknown> | undefined } }, extra: unknown): Promise<CallToolResult> {
    const extraRecord = asRecord(extra)
    try {
      const signal = extraRecord?.['signal']
      if (!(signal instanceof AbortSignal)) throw new TypeError('MCP tool call has no abort signal')
      const wireName = request.params.name
      const original = this.listing.originalByWire.get(wireName)
      if (original === undefined) throw new Error('unknown DSH tool ' + JSON.stringify(wireName))
      const callId = metaCallId(extra, request)
      const result = await callToolWithStepRetry(this.launch, {
        callId,
        name: original,
        arguments: JSON.stringify(request.params.arguments ?? {}),
        signal,
      })
      return { content: await this.toMcpContent(result.content, signal), isError: result.isError }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      return { content: [{ type: 'text', text: 'Error: ' + message }], isError: true }
    }
  }

  private async toMcpContent(content: readonly ContentBlock[], signal: AbortSignal | undefined): Promise<CallToolResult['content']> {
    const converted: CallToolResult['content'] = []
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
