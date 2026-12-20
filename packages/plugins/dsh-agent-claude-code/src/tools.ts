/** DSH tools pipeline 的进程内 MCP 工具面。 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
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

const CALL_ID_META_KEY = 'claudecode/toolUseId'
const SAFE_TOOL_NAME = /^[A-Za-z0-9_-]+$/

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
    fingerprint: JSON.stringify(
      definitions.map((definition) => [
        definition.name,
        definition.description,
        definition.parameters,
      ]),
    ),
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
  const meta =
    (extraRecord === undefined ? undefined : asRecord(extraRecord['_meta'])) ??
    (params === undefined ? undefined : asRecord(params['_meta']))
  const callId = meta?.[CALL_ID_META_KEY]
  if (typeof callId !== 'string' || callId.length === 0) {
    throw new TypeError('Claude Code MCP tool call has no ' + CALL_ID_META_KEY + ' metadata')
  }
  return callId
}

function base64(data: Uint8Array): string {
  return Buffer.from(data).toString('base64')
}

export class LaunchToolBridge {
  private readonly mcp: McpServer
  private listing: ToolListing = buildListing([])

  constructor(
    private readonly launch: HarnessLaunch,
    private readonly warn: (message: string) => void,
  ) {
    this.mcp = new McpServer(
      { name: 'dsh-agent-hub', version: '1' },
      { capabilities: { tools: {} } },
    )
    this.mcp.server.setRequestHandler(ListToolsRequestSchema, async () => {
      await this.reload(false)
      return {
        tools: this.listing.definitions.map((definition) => ({
          name: this.listing.wireByOriginal.get(definition.name) ?? definition.name,
          description: definition.description,
          inputSchema: toolSchema(definition),
        })),
      }
    })
    this.mcp.server.setRequestHandler(
      CallToolRequestSchema,
      async (request, extra) => await this.handleCall(request, extra),
    )
  }

  get server(): McpServer {
    return this.mcp
  }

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
    try {
      await this.mcp.close()
    } catch (error: unknown) {
      this.warn('claude-code: MCP server close failed: ' + String(error))
    }
  }

  private async reload(notify: boolean): Promise<void> {
    const listing = buildListing(await this.launch.tools.listTools())
    if (listing.fingerprint === this.listing.fingerprint) return
    this.listing = listing
    if (!notify || !this.mcp.isConnected()) return
    try {
      await this.mcp.server.sendToolListChanged()
    } catch (error: unknown) {
      this.warn('claude-code: MCP tool list notification failed: ' + String(error))
    }
  }

  private async handleCall(
    request: {
      readonly params: {
        readonly name: string
        readonly arguments?: Record<string, unknown> | undefined
      }
    },
    extra: unknown,
  ): Promise<CallToolResult> {
    const extraRecord = asRecord(extra)
    try {
      const signal = extraRecord?.['signal']
      if (!(signal instanceof AbortSignal)) throw new TypeError('MCP tool call has no abort signal')
      const wireName = request.params.name
      const original = this.listing.originalByWire.get(wireName)
      if (original === undefined) throw new Error('unknown DSH tool ' + JSON.stringify(wireName))
      const callId = metaCallId(extra, request)
      signal.throwIfAborted()
      const result = await this.launch.tools.callTool({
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

  private async toMcpContent(
    content: readonly ContentBlock[],
    signal: AbortSignal | undefined,
  ): Promise<CallToolResult['content']> {
    const converted: CallToolResult['content'] = []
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
          throw new Error('unsupported tool result block ' + String(exhaustive))
        }
      }
    }
    return converted
  }
}
