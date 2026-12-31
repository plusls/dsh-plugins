/** MCP bridge 两端共享的 zod 边界协议：环境变量、MCP JSON-RPC 与父子 socket 消息。 */

import { z } from 'zod'

const nonEmptyString = z.string().min(1)
const jsonValueSchema = z.json()
export const bridgeJsonObjectSchema = z.record(z.string(), jsonValueSchema)

// ---------------------------------------------------------------------------
// 环境变量

export const bridgeEnvSchema = z.object({
  DSH_CODEX_BRIDGE_HOST: nonEmptyString,
  DSH_CODEX_BRIDGE_PORT: z
    .string()
    .regex(/^\d+$/)
    .refine((value) => {
      const port = Number(value)
      return Number.isInteger(port) && port >= 1 && port <= 65535
    }, 'port must be an integer between 1 and 65535'),
  DSH_CODEX_BRIDGE_TOKEN: nonEmptyString,
})
export type BridgeEnv = z.infer<typeof bridgeEnvSchema>

// ---------------------------------------------------------------------------
// MCP JSON-RPC（Codex -> bridge 子进程）

const mcpRequestIdSchema = z.union([z.string(), z.number()])
export type McpRequestId = z.infer<typeof mcpRequestIdSchema>

const mcpEnvelopeBase = {
  jsonrpc: z.literal('2.0'),
  params: z.unknown().optional(),
}

const mcpRequestSchema = z
  .object({
    ...mcpEnvelopeBase,
    id: mcpRequestIdSchema,
    method: nonEmptyString,
  })
  .strict()
  .transform((message) => ({
    kind: 'request' as const,
    id: message.id,
    method: message.method,
    params: message.params,
  }))

const mcpNotificationSchema = z
  .object({
    ...mcpEnvelopeBase,
    method: nonEmptyString,
  })
  .strict()
  .transform((message) => ({
    kind: 'notification' as const,
    method: message.method,
    params: message.params,
  }))

export const mcpIncomingMessageSchema = z.union([mcpRequestSchema, mcpNotificationSchema])
export type McpIncomingMessage = z.infer<typeof mcpIncomingMessageSchema>

export const mcpInitializeParamsSchema = z.object({
  protocolVersion: nonEmptyString,
})
export type McpInitializeParams = z.infer<typeof mcpInitializeParamsSchema>

export const mcpToolCallParamsSchema = z
  .object({
    name: nonEmptyString,
    /** MCP tools/call 的 arguments 是可选字段；省略时按协议等价于空对象，null 仍视为非法。 */
    arguments: z
      .record(z.string(), jsonValueSchema)
      .optional()
      .transform((value) => value ?? {}),
    _meta: z.object({
      callId: nonEmptyString,
    }),
  })
  .transform(({ _meta: rawMeta, ...rest }) => ({ ...rest, meta: rawMeta }))
export type McpToolCallParams = z.infer<typeof mcpToolCallParamsSchema>

export const mcpCancelledNotificationSchema = z.object({
  requestId: mcpRequestIdSchema,
})
export type McpCancelledNotification = z.infer<typeof mcpCancelledNotificationSchema>

// ---------------------------------------------------------------------------
// 父子进程 socket 消息

const requestIdSchema = nonEmptyString

export const bridgeChildMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('hello'),
    token: nonEmptyString,
  }),
  z.strictObject({
    type: z.literal('listTools'),
    requestId: requestIdSchema,
  }),
  z.strictObject({
    type: z.literal('callTool'),
    requestId: requestIdSchema,
    mcpRequestId: requestIdSchema,
    callId: nonEmptyString,
    name: nonEmptyString,
    arguments: z.record(z.string(), jsonValueSchema),
  }),
  z.strictObject({
    type: z.literal('cancelCall'),
    mcpRequestId: requestIdSchema,
  }),
])
export type BridgeChildMessage = z.infer<typeof bridgeChildMessageSchema>

export const bridgeParentMessageSchema = z.union([
  z
    .strictObject({
      type: z.literal('toolsChanged'),
    })
    .transform(() => ({ kind: 'toolsChanged' as const })),
  z
    .strictObject({
      type: z.literal('response'),
      requestId: requestIdSchema,
      result: jsonValueSchema,
    })
    .transform((message) => ({
      kind: 'result' as const,
      requestId: message.requestId,
      result: message.result,
    })),
  z
    .strictObject({
      type: z.literal('response'),
      requestId: requestIdSchema,
      error: nonEmptyString,
    })
    .transform((message) => ({
      kind: 'error' as const,
      requestId: message.requestId,
      message: message.error,
    })),
])
export type BridgeParentMessage = z.infer<typeof bridgeParentMessageSchema>
export type BridgeParentWireMessage = z.input<typeof bridgeParentMessageSchema>

export const bridgeToolsListResultSchema = z.object({
  tools: z.array(
    z.object({
      name: nonEmptyString,
      description: z.string(),
      inputSchema: z.record(z.string(), jsonValueSchema),
    }),
  ),
})
export type BridgeToolsListResult = z.infer<typeof bridgeToolsListResultSchema>

export const bridgeContentItemSchema = z.union([
  z.strictObject({ type: z.literal('text'), text: z.string() }),
  z.strictObject({ type: z.literal('image'), data: z.string(), mimeType: z.string() }),
  z.strictObject({
    type: z.literal('resource'),
    resource: z.strictObject({
      uri: z.string(),
      mimeType: z.string(),
      blob: z.string(),
    }),
  }),
])
export type BridgeContentItem = z.infer<typeof bridgeContentItemSchema>

export const bridgeCallToolResultSchema = z.object({
  content: z.array(bridgeContentItemSchema),
  isError: z.boolean(),
})
export type BridgeCallToolResult = z.infer<typeof bridgeCallToolResultSchema>
