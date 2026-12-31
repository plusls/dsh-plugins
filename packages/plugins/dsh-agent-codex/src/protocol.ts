/** Codex app-server 协议边界：用 zod 解析外部 JSON-RPC、响应、通知与服务端请求。 */

import { z } from 'zod'

const nonEmptyString = z.string().min(1)
const jsonValueSchema = z.json()

/** 可选且可为 null 的字符串，统一归一为 string | null；null 表示 Codex 未提供该字段。 */
const optionalNullableString = z
  .string()
  .nullable()
  .optional()
  .transform((value) => value ?? null)
const optionalNullableNonEmptyString = z
  .string()
  .min(1)
  .nullable()
  .optional()
  .transform((value) => value ?? null)
const optionalNullableBoolean = z
  .boolean()
  .nullable()
  .optional()
  .transform((value) => value ?? null)

export type JsonValue = z.infer<typeof jsonValueSchema>

// ---------------------------------------------------------------------------
// JSON-RPC 行协议

const jsonRpcIdSchema = z.union([z.number(), z.string()])
const jsonRpcVersionSchema = z.literal('2.0')
const jsonRpcErrorSchema = z.strictObject({
  code: z.number().int(),
  message: z.string(),
  data: z.json().optional(),
})
export type JsonRpcError = z.infer<typeof jsonRpcErrorSchema>

const jsonRpcRequestSchema = z
  .strictObject({
    jsonrpc: jsonRpcVersionSchema.optional(),
    id: jsonRpcIdSchema,
    method: nonEmptyString,
    params: z.unknown().optional(),
    trace: z.unknown().optional(),
  })
  .transform((message) => ({
    kind: 'request' as const,
    id: message.id,
    method: message.method,
    params: message.params,
  }))

const jsonRpcNotificationSchema = z
  .strictObject({
    jsonrpc: jsonRpcVersionSchema.optional(),
    method: nonEmptyString,
    params: z.unknown().optional(),
    /** Codex 0.170 的 ServerNotificationEnvelope 会附带发出时间（毫秒时间戳）。 */
    emittedAtMs: z.number().int().nonnegative().optional(),
  })
  .transform((message) => ({
    kind: 'notification' as const,
    method: message.method,
    params: message.params,
  }))

const jsonRpcSuccessResponseSchema = z
  .strictObject({
    jsonrpc: jsonRpcVersionSchema.optional(),
    id: jsonRpcIdSchema,
    result: jsonValueSchema,
  })
  .transform((message) => ({
    kind: 'success' as const,
    id: message.id,
    result: message.result,
  }))

const jsonRpcErrorResponseSchema = z
  .strictObject({
    jsonrpc: jsonRpcVersionSchema.optional(),
    id: jsonRpcIdSchema,
    error: jsonRpcErrorSchema,
  })
  .transform((message) => ({
    kind: 'error' as const,
    id: message.id,
    error: message.error,
  }))

export const jsonRpcMessageSchema = z.union([
  jsonRpcRequestSchema,
  jsonRpcNotificationSchema,
  jsonRpcSuccessResponseSchema,
  jsonRpcErrorResponseSchema,
])
export type JsonRpcMessage = z.infer<typeof jsonRpcMessageSchema>

// ---------------------------------------------------------------------------
// 通用模型与用量

export const reasoningEffortOptionSchema = z.object({
  reasoningEffort: nonEmptyString,
  description: z.string(),
})
export type ReasoningEffortOption = z.infer<typeof reasoningEffortOptionSchema>

export const codexModelEntrySchema = z
  .object({
    id: nonEmptyString,
    displayName: nonEmptyString,
    description: z.string(),
    hidden: z.boolean(),
    isDefault: z.boolean(),
    supportedReasoningEfforts: z.array(reasoningEffortOptionSchema),
    defaultReasoningEffort: nonEmptyString,
  })
  .superRefine((model, context) => {
    const efforts = model.supportedReasoningEfforts.map((option) => option.reasoningEffort)
    const seenEfforts = new Set<string>()
    for (const [index, effort] of efforts.entries()) {
      if (seenEfforts.has(effort)) {
        context.addIssue({
          code: 'custom',
          path: ['supportedReasoningEfforts', index, 'reasoningEffort'],
          message: 'supportedReasoningEfforts must not contain duplicates',
        })
      }
      seenEfforts.add(effort)
    }
    if (model.supportedReasoningEfforts.length === 0) return
    if (!efforts.includes(model.defaultReasoningEffort)) {
      context.addIssue({
        code: 'custom',
        path: ['defaultReasoningEffort'],
        message: 'defaultReasoningEffort must be one of supportedReasoningEfforts',
      })
    }
  })
export type CodexModelEntry = z.infer<typeof codexModelEntrySchema>

export const modelListResponseSchema = z.object({
  data: z.array(codexModelEntrySchema),
  nextCursor: z.string().min(1).nullable(),
})
export type ModelListResponse = z.infer<typeof modelListResponseSchema>

export const configReadResponseSchema = z.object({
  config: z.object({
    model: z.string().min(1).nullable(),
    model_reasoning_effort: z.string().min(1).nullable(),
  }),
})
export type ConfigReadResponse = z.infer<typeof configReadResponseSchema>

export const tokenUsageBreakdownSchema = z.object({
  totalTokens: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  cacheWriteInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  reasoningOutputTokens: z.number().int().nonnegative(),
})
export type TokenUsageBreakdown = z.infer<typeof tokenUsageBreakdownSchema>

// ---------------------------------------------------------------------------
// 协议 item：在边界按 type 解析为判别联合，未知类型返回 null 由调用方忽略

const userInputEntrySchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('image') }),
  z.object({ type: z.literal('localImage') }),
  z.object({ type: z.literal('audio') }),
  z.object({ type: z.literal('localAudio') }),
  z.object({ type: z.literal('skill') }),
  z.object({ type: z.literal('mention') }),
])

const userMessageItemSchema = z.object({
  type: z.literal('userMessage'),
  id: nonEmptyString,
  content: z.array(userInputEntrySchema),
})
export type UserMessageItem = z.infer<typeof userMessageItemSchema>

const agentMessagePhaseSchema = z.enum(['commentary', 'partial_answer', 'final_answer']).nullable()
export type AgentMessagePhase = z.infer<typeof agentMessagePhaseSchema>
const agentMessageItemSchema = z.object({
  type: z.literal('agentMessage'),
  id: nonEmptyString,
  text: z.string(),
  phase: agentMessagePhaseSchema,
})
export type AgentMessageItem = z.infer<typeof agentMessageItemSchema>

const planItemSchema = z.object({
  type: z.literal('plan'),
  id: nonEmptyString,
  text: z.string(),
})
export type PlanItem = z.infer<typeof planItemSchema>

const reasoningItemSchema = z.object({
  type: z.literal('reasoning'),
  id: nonEmptyString,
  summary: z.array(z.string()),
  content: z.array(z.string()),
})
export type ReasoningItem = z.infer<typeof reasoningItemSchema>

const commandExecutionStatusSchema = z.enum(['inProgress', 'completed', 'failed', 'declined'])
const commandExecutionItemSchema = z.object({
  type: z.literal('commandExecution'),
  id: nonEmptyString,
  command: nonEmptyString,
  cwd: z.string(),
  status: commandExecutionStatusSchema,
  aggregatedOutput: z.string().nullable(),
  exitCode: z.number().int().nullable(),
})
export type CommandExecutionItem = z.infer<typeof commandExecutionItemSchema>

const fileChangeStatusSchema = z.enum(['inProgress', 'completed', 'failed', 'declined'])
const patchChangeKindSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('add') }),
  z.strictObject({ type: z.literal('delete') }),
  z.strictObject({ type: z.literal('update'), move_path: z.string().nullable() }),
])
const fileUpdateChangeSchema = z.strictObject({
  path: nonEmptyString,
  kind: patchChangeKindSchema,
  diff: z.string(),
})
export type FileUpdateChange = z.infer<typeof fileUpdateChangeSchema>
const fileChangeItemSchema = z.object({
  type: z.literal('fileChange'),
  id: nonEmptyString,
  changes: z.array(fileUpdateChangeSchema),
  status: fileChangeStatusSchema,
})
export type FileChangeItem = z.infer<typeof fileChangeItemSchema>

const mcpToolCallStatusSchema = z.enum(['inProgress', 'completed', 'failed'])
const mcpContentBlockSchema = z
  .object({
    type: z.string(),
    text: z.string().optional(),
  })
  .transform((block): McpContentBlock =>
    block.type === 'text' && block.text !== undefined
      ? { kind: 'text', text: block.text }
      : { kind: 'other', type: block.type },
  )
export type McpContentBlock =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'other'; readonly type: string }

const mcpToolCallResultSchema = z
  .object({
    content: z.array(mcpContentBlockSchema),
  })
  .transform((result) => ({ content: result.content }))
export type McpToolCallResult = z.infer<typeof mcpToolCallResultSchema>

const mcpToolCallItemSchema = z.object({
  type: z.literal('mcpToolCall'),
  id: nonEmptyString,
  server: nonEmptyString,
  tool: nonEmptyString,
  status: mcpToolCallStatusSchema,
  arguments: jsonValueSchema,
  result: mcpToolCallResultSchema.nullable(),
  error: z.object({ message: nonEmptyString }).nullable(),
})
export type McpToolCallItem = z.infer<typeof mcpToolCallItemSchema>

const webSearchItemSchema = z.object({
  type: z.literal('webSearch'),
  id: nonEmptyString,
  /** Codex 允许搜索开始时 query 为空字符串，展示层等待具体查询。 */
  query: z.string(),
  results: z.array(jsonValueSchema).nullable(),
})
export type WebSearchItem = z.infer<typeof webSearchItemSchema>

const dynamicToolCallStatusSchema = z.enum(['inProgress', 'completed', 'failed'])
const dynamicToolContentItemSchema = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('inputText'), text: z.string() }),
    z.object({ type: z.literal('inputImage'), imageUrl: z.string() }),
    z.object({ type: z.literal('inputAudio'), audioUrl: z.string() }),
  ])
  .transform((entry): string => {
    switch (entry.type) {
      case 'inputText':
        return entry.text
      case 'inputImage':
        return '[image]'
      case 'inputAudio':
        return '[audio]'
      default: {
        const exhaustive: never = entry
        throw new TypeError('unexpected dynamic tool content item ' + JSON.stringify(exhaustive))
      }
    }
  })

const dynamicToolCallItemSchema = z.object({
  type: z.literal('dynamicToolCall'),
  id: nonEmptyString,
  namespace: z.string().nullable(),
  tool: nonEmptyString,
  arguments: jsonValueSchema,
  status: dynamicToolCallStatusSchema,
  contentItems: z.array(dynamicToolContentItemSchema).nullable(),
  success: optionalNullableBoolean,
})
export type DynamicToolCallItem = z.infer<typeof dynamicToolCallItemSchema>

export type CodexThreadItem =
  | UserMessageItem
  | AgentMessageItem
  | PlanItem
  | ReasoningItem
  | CommandExecutionItem
  | FileChangeItem
  | McpToolCallItem
  | WebSearchItem
  | DynamicToolCallItem

/**
 * 解析协议 item；null 表示 item 类型不在当前 adapter 关注的集合内，按协议忽略。
 * 已知类型缺失或字段非法时抛错，不做静默跳过。
 */
export function parseKnownItem(raw: unknown): CodexThreadItem | null {
  const envelope = z.object({ type: z.string() }).parse(raw)
  switch (envelope.type) {
    case 'userMessage':
      return userMessageItemSchema.parse(raw)
    case 'agentMessage':
      return agentMessageItemSchema.parse(raw)
    case 'plan':
      return planItemSchema.parse(raw)
    case 'reasoning':
      return reasoningItemSchema.parse(raw)
    case 'commandExecution':
      return commandExecutionItemSchema.parse(raw)
    case 'fileChange':
      return fileChangeItemSchema.parse(raw)
    case 'mcpToolCall':
      return mcpToolCallItemSchema.parse(raw)
    case 'webSearch':
      return webSearchItemSchema.parse(raw)
    case 'dynamicToolCall':
      return dynamicToolCallItemSchema.parse(raw)
    default:
      return null
  }
}

// ---------------------------------------------------------------------------
// Turn / 通知参数

const codexErrorCodeSchema = z
  .union([nonEmptyString, z.record(z.string(), jsonValueSchema)])
  .nullable()
  .transform((raw): string | null => {
    if (raw === null) return null
    if (typeof raw === 'string') return raw
    return Object.keys(raw)[0] ?? null
  })

const turnErrorSchema = z
  .object({
    message: z.string(),
    codexErrorInfo: codexErrorCodeSchema,
  })
  .transform((raw) => ({
    message: raw.message,
    /** null 表示 Codex 未提供错误类别。 */
    code: raw.codexErrorInfo,
  }))
export type TurnError = z.infer<typeof turnErrorSchema>

const turnCompletedSchema = z.discriminatedUnion('status', [
  z.object({
    id: nonEmptyString,
    status: z.literal('inProgress'),
    error: turnErrorSchema.nullable(),
  }),
  z.object({
    id: nonEmptyString,
    status: z.literal('completed'),
    error: turnErrorSchema.nullable(),
  }),
  z.object({
    id: nonEmptyString,
    status: z.literal('interrupted'),
    error: turnErrorSchema.nullable(),
  }),
  z.object({ id: nonEmptyString, status: z.literal('failed'), error: turnErrorSchema.nullable() }),
])
export type TurnCompleted = z.infer<typeof turnCompletedSchema>

export const warningNotificationSchema = z.object({
  message: nonEmptyString,
})
export type WarningNotification = z.infer<typeof warningNotificationSchema>

export const mcpServerStatusUpdatedNotificationSchema = z.object({
  name: nonEmptyString,
  status: z.enum(['starting', 'ready', 'failed', 'cancelled']),
  error: z.string().nullable(),
  failureReason: z.enum(['reauthenticationRequired']).nullable(),
})
export type McpServerStatusUpdatedNotification = z.infer<
  typeof mcpServerStatusUpdatedNotificationSchema
>

export const turnStartedNotificationSchema = z.object({
  threadId: nonEmptyString,
  turn: z.object({ id: nonEmptyString }),
})
export type TurnStartedNotification = z.infer<typeof turnStartedNotificationSchema>

export const turnCompletedNotificationSchema = z.object({
  threadId: nonEmptyString,
  turn: turnCompletedSchema,
})
export type TurnCompletedNotification = z.infer<typeof turnCompletedNotificationSchema>

export const itemNotificationSchema = z.object({
  threadId: nonEmptyString,
  turnId: nonEmptyString,
  item: z.unknown(),
})
export type ItemNotification = z.infer<typeof itemNotificationSchema>

export const agentMessageDeltaNotificationSchema = z.object({
  threadId: nonEmptyString,
  turnId: nonEmptyString,
  itemId: nonEmptyString,
  delta: z.string(),
})
export type AgentMessageDeltaNotification = z.infer<typeof agentMessageDeltaNotificationSchema>

export const reasoningSummaryDeltaNotificationSchema = z.object({
  threadId: nonEmptyString,
  turnId: nonEmptyString,
  itemId: nonEmptyString,
  delta: z.string(),
  summaryIndex: z.number().int().nonnegative(),
})
export type ReasoningSummaryDeltaNotification = z.infer<
  typeof reasoningSummaryDeltaNotificationSchema
>

export const reasoningTextDeltaNotificationSchema = z.object({
  threadId: nonEmptyString,
  turnId: nonEmptyString,
  itemId: nonEmptyString,
  delta: z.string(),
  contentIndex: z.number().int().nonnegative(),
})
export type ReasoningTextDeltaNotification = z.infer<typeof reasoningTextDeltaNotificationSchema>

export const tokenUsageUpdatedNotificationSchema = z.object({
  threadId: nonEmptyString,
  turnId: nonEmptyString,
  tokenUsage: z.object({ last: tokenUsageBreakdownSchema }),
})
export type TokenUsageUpdatedNotification = z.infer<typeof tokenUsageUpdatedNotificationSchema>

export const threadSettingsUpdatedNotificationSchema = z.object({
  threadId: nonEmptyString,
  threadSettings: z.object({
    cwd: nonEmptyString,
  }),
})
export type ThreadSettingsUpdatedNotification = z.infer<
  typeof threadSettingsUpdatedNotificationSchema
>

// ---------------------------------------------------------------------------
// 请求响应与分页查询

export const threadStartResponseSchema = z.object({
  thread: z.object({ id: nonEmptyString }),
  model: nonEmptyString,
})
export type ThreadStartResponse = z.infer<typeof threadStartResponseSchema>

export const threadResumeResponseSchema = z.object({
  thread: z.object({ id: nonEmptyString }),
  model: nonEmptyString,
})
export type ThreadResumeResponse = z.infer<typeof threadResumeResponseSchema>

export const threadForkResponseSchema = z.object({
  thread: z.object({ id: nonEmptyString }),
  model: nonEmptyString,
})
export type ThreadForkResponse = z.infer<typeof threadForkResponseSchema>

export const turnStartResponseSchema = z.object({
  turn: z.object({ id: nonEmptyString }),
})
export type TurnStartResponse = z.infer<typeof turnStartResponseSchema>

export const turnSteerResponseSchema = z.object({
  turnId: nonEmptyString,
})
export type TurnSteerResponse = z.infer<typeof turnSteerResponseSchema>

const threadSummarySchema = z.object({
  id: nonEmptyString,
  cwd: nonEmptyString,
  name: z.string().nullable(),
  preview: z.string(),
  updatedAt: z
    .number()
    .int()
    .nonnegative()
    .refine(
      (seconds) => Number.isFinite(new Date(seconds * 1000).getTime()),
      'updatedAt is outside the valid Date range',
    )
    .transform((seconds) => new Date(seconds * 1000).toISOString()),
})
export const threadListResponseSchema = z.object({
  data: z.array(threadSummarySchema),
  nextCursor: z.string().min(1).nullable(),
})
export type ThreadListResponse = z.infer<typeof threadListResponseSchema>

export const threadReadMetadataResponseSchema = z.object({
  thread: z.object({
    id: nonEmptyString,
    historyMode: z.enum(['legacy', 'paginated']),
  }),
})
export type ThreadReadMetadataResponse = z.infer<typeof threadReadMetadataResponseSchema>

export const threadReadTurnsResponseSchema = z.object({
  thread: z.object({
    id: nonEmptyString,
    turns: z.array(z.object({ items: z.array(z.unknown()) })),
  }),
})
export type ThreadReadTurnsResponse = z.infer<typeof threadReadTurnsResponseSchema>

export const threadItemsListResponseSchema = z.object({
  data: z.array(z.object({ item: z.unknown() })),
  nextCursor: z.string().min(1).nullable(),
})
export type ThreadItemsListResponse = z.infer<typeof threadItemsListResponseSchema>

// ---------------------------------------------------------------------------
// 服务端请求参数

const networkAmendmentSchema = z.strictObject({
  host: nonEmptyString,
  action: z.enum(['allow', 'deny']),
})
export type NetworkPolicyAmendment = z.infer<typeof networkAmendmentSchema>

const commandDecisionObjectSchema = z.union([
  z.strictObject({
    acceptWithExecpolicyAmendment: z.strictObject({
      execpolicy_amendment: z.array(z.string()),
    }),
  }),
  z.strictObject({
    applyNetworkPolicyAmendment: z.strictObject({
      network_policy_amendment: networkAmendmentSchema,
    }),
  }),
])
const commandDecisionSchema = z.union([
  z.enum(['accept', 'acceptForSession', 'decline', 'cancel']),
  commandDecisionObjectSchema,
])
export type CommandExecutionDecision = z.infer<typeof commandDecisionSchema>
export type CommandExecutionApprovalDecision = CommandExecutionDecision

const availableDecisionsSchema = z
  .array(commandDecisionSchema)
  .nullable()
  .optional()
  .transform((value): AvailableDecisions =>
    value === undefined || value === null
      ? { kind: 'unrestricted' }
      : { kind: 'restricted', decisions: value },
  )
export type AvailableDecisions =
  | { readonly kind: 'unrestricted' }
  | { readonly kind: 'restricted'; readonly decisions: readonly CommandExecutionDecision[] }

const additionalNetworkPermissionsSchema = z.strictObject({
  enabled: z.boolean().nullable(),
})
export type AdditionalNetworkPermissions = z.infer<typeof additionalNetworkPermissionsSchema>

const fileSystemSpecialPathSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('root') }),
  z.strictObject({ kind: z.literal('minimal') }),
  z.strictObject({ kind: z.literal('project_roots'), subpath: z.string().nullable() }),
  z.strictObject({ kind: z.literal('tmpdir') }),
  z.strictObject({ kind: z.literal('slash_tmp') }),
  z.strictObject({ kind: z.literal('unknown'), path: z.string(), subpath: z.string().nullable() }),
])
const fileSystemPathSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('path'), path: z.string() }),
  z.strictObject({ type: z.literal('glob_pattern'), pattern: z.string() }),
  z.strictObject({ type: z.literal('special'), value: fileSystemSpecialPathSchema }),
])
const fileSystemSandboxEntrySchema = z.strictObject({
  path: fileSystemPathSchema,
  access: z.enum(['read', 'write', 'deny']),
})
const additionalFileSystemPermissionsSchema = z.strictObject({
  read: z.array(z.string()).nullable(),
  write: z.array(z.string()).nullable(),
  globScanMaxDepth: z
    .number()
    .int()
    .positive()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  entries: z
    .array(fileSystemSandboxEntrySchema)
    .nullable()
    .optional()
    .transform((value) => value ?? null),
})
export type AdditionalFileSystemPermissions = z.infer<typeof additionalFileSystemPermissionsSchema>

const additionalPermissionProfileSchema = z.strictObject({
  network: additionalNetworkPermissionsSchema.nullable(),
  fileSystem: additionalFileSystemPermissionsSchema.nullable(),
})
export type AdditionalPermissionProfile = z.infer<typeof additionalPermissionProfileSchema>

const networkApprovalProtocolSchema = z.enum(['http', 'https', 'socks5Tcp', 'socks5Udp'])

export const commandExecutionApprovalParamsSchema = z.object({
  kind: z.enum(['command', 'humanCommand', 'writeStdin']),
  threadId: nonEmptyString,
  turnId: nonEmptyString,
  itemId: nonEmptyString,
  startedAtMs: z.number().finite().nonnegative(),
  reason: optionalNullableString,
  networkApprovalContext: z
    .strictObject({
      host: nonEmptyString,
      protocol: networkApprovalProtocolSchema,
    })
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  command: optionalNullableNonEmptyString,
  cwd: optionalNullableString,
  commandActions: z
    .array(jsonValueSchema)
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  additionalPermissions: additionalPermissionProfileSchema
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  proposedExecpolicyAmendment: z
    .array(z.string())
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  proposedNetworkPolicyAmendments: z
    .array(networkAmendmentSchema)
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  availableDecisions: availableDecisionsSchema,
})
export type CommandExecutionApprovalParams = z.infer<typeof commandExecutionApprovalParamsSchema>

export const fileChangeApprovalParamsSchema = z.object({
  threadId: nonEmptyString,
  turnId: nonEmptyString,
  itemId: nonEmptyString,
  startedAtMs: z.number().finite().nonnegative(),
  reason: optionalNullableString,
  grantRoot: optionalNullableString,
})
export type FileChangeApprovalParams = z.infer<typeof fileChangeApprovalParamsSchema>

const permissionProfileSchema = z.strictObject({
  network: additionalNetworkPermissionsSchema.nullable(),
  fileSystem: additionalFileSystemPermissionsSchema.nullable(),
})
export type RequestPermissionProfile = z.infer<typeof permissionProfileSchema>

export const permissionsApprovalParamsSchema = z.object({
  threadId: nonEmptyString,
  turnId: nonEmptyString,
  itemId: nonEmptyString,
  environmentId: z.string().nullable(),
  startedAtMs: z.number().finite().nonnegative(),
  cwd: z.string(),
  reason: z.string().nullable(),
  permissions: permissionProfileSchema,
})
export type PermissionsApprovalParams = z.infer<typeof permissionsApprovalParamsSchema>

const questionOptionSchema = z
  .object({
    label: nonEmptyString,
    description: z.string(),
  })
  .transform((option) =>
    option.description.length === 0
      ? { label: option.label, description: null }
      : { label: option.label, description: option.description },
  )
export type UserInputQuestionOption = z.infer<typeof questionOptionSchema>

const userInputQuestionSchema = z
  .object({
    id: nonEmptyString,
    header: z.string(),
    question: nonEmptyString,
    isOther: z.boolean(),
    isSecret: z.boolean(),
    options: z.array(questionOptionSchema).nullable(),
  })
  .transform((question) => ({
    id: question.id,
    header: question.header.length === 0 ? null : question.header,
    question: question.question,
    isOther: question.isOther,
    isSecret: question.isSecret,
    options: question.options,
  }))
export type UserInputQuestion = z.infer<typeof userInputQuestionSchema>

export const userInputRequestParamsSchema = z.object({
  threadId: nonEmptyString,
  turnId: nonEmptyString,
  itemId: nonEmptyString,
  isBlocking: z.boolean(),
  autoResolutionMs: z.number().nullable(),
  questions: z
    .array(userInputQuestionSchema)
    .min(1)
    .superRefine((questions, context) => {
      const seen = new Set<string>()
      for (const [index, question] of questions.entries()) {
        if (seen.has(question.id)) {
          context.addIssue({
            code: 'custom',
            path: [index, 'id'],
            message: 'question ids must be unique',
          })
        }
        seen.add(question.id)
      }
    }),
})
export type UserInputRequestParams = z.infer<typeof userInputRequestParamsSchema>

// MCP elicitation 表单 schema

const constOptionSchema = z.strictObject({
  const: nonEmptyString,
  title: nonEmptyString,
})
type FormOption = {
  readonly label: string
  readonly value: string
}

function uniqueOptions(
  options: readonly { readonly label: string; readonly value: string }[],
): FormOption[] {
  const used = new Set<string>()
  return options.map((option) => {
    let label = option.label
    let suffix = 2
    while (used.has(label)) {
      label = option.label + ' (' + String(suffix) + ')'
      suffix += 1
    }
    used.add(label)
    return { label, value: option.value }
  })
}

const titleField = z
  .string()
  .optional()
  .transform((value) => (value === undefined || value.length === 0 ? null : value))
const descriptionField = z
  .string()
  .optional()
  .transform((value) => (value === undefined || value.length === 0 ? null : value))
const mcpStringFormatSchema = z.enum(['email', 'uri', 'date', 'date-time'])
export type McpStringFormat = z.infer<typeof mcpStringFormatSchema>

const titledEnumItemsSchema = z.strictObject({
  anyOf: z.array(constOptionSchema).min(1),
})
const untitledEnumItemsSchema = z.strictObject({
  type: z.literal('string'),
  enum: z.array(nonEmptyString).min(1),
})
const arrayEnumItemsSchema = z.union([titledEnumItemsSchema, untitledEnumItemsSchema])

const multiSelectEnumSchema = z
  .strictObject({
    type: z.literal('array'),
    title: titleField,
    description: descriptionField,
    minItems: z.number().int().nonnegative().optional(),
    maxItems: z.number().int().nonnegative().optional(),
    items: arrayEnumItemsSchema,
    default: z.array(z.string()).optional(),
  })
  .refine(
    (field) =>
      field.minItems === undefined ||
      field.maxItems === undefined ||
      field.minItems <= field.maxItems,
    { message: 'minItems must not exceed maxItems', path: ['minItems'] },
  )
  .transform((field): McpFormFieldSchema => {
    const options =
      'anyOf' in field.items
        ? uniqueOptions(
            field.items.anyOf.map((option) => ({ label: option.title, value: option.const })),
          )
        : uniqueOptions(field.items.enum.map((value) => ({ label: value, value })))
    return {
      kind: 'multi-enum',
      title: field.title,
      description: field.description,
      options,
      minItems: field.minItems ?? null,
      maxItems: field.maxItems ?? null,
    }
  })

const singleSelectOneOfSchema = z
  .strictObject({
    type: z.literal('string'),
    title: titleField,
    description: descriptionField,
    oneOf: z.array(constOptionSchema).min(1),
    default: z.string().optional(),
  })
  .transform((field): McpFormFieldSchema => ({
    kind: 'single-enum',
    title: field.title,
    description: field.description,
    options: uniqueOptions(
      field.oneOf.map((option) => ({ label: option.title, value: option.const })),
    ),
  }))

const singleSelectEnumSchema = z
  .strictObject({
    type: z.literal('string'),
    title: titleField,
    description: descriptionField,
    enum: z.array(nonEmptyString).min(1),
    enumNames: z.array(z.string()).optional(),
    default: z.string().optional(),
  })
  .transform((field): McpFormFieldSchema => ({
    kind: 'single-enum',
    title: field.title,
    description: field.description,
    options: uniqueOptions(
      field.enum.map((value, index) => {
        const name = field.enumNames?.[index]
        return { label: name === undefined || name.length === 0 ? value : name, value }
      }),
    ),
  }))

const plainStringSchema = z
  .strictObject({
    type: z.literal('string'),
    title: titleField,
    description: descriptionField,
    minLength: z.number().int().nonnegative().optional(),
    maxLength: z.number().int().nonnegative().optional(),
    format: mcpStringFormatSchema.optional(),
    default: z.string().optional(),
  })
  .refine(
    (field) =>
      field.minLength === undefined ||
      field.maxLength === undefined ||
      field.minLength <= field.maxLength,
    { message: 'minLength must not exceed maxLength', path: ['minLength'] },
  )
  .transform((field): McpFormFieldSchema => ({
    kind: 'string',
    title: field.title,
    description: field.description,
    minLength: field.minLength ?? null,
    maxLength: field.maxLength ?? null,
    format: field.format ?? null,
  }))

const numberSchema = z
  .strictObject({
    type: z.enum(['number', 'integer']),
    title: titleField,
    description: descriptionField,
    minimum: z.number().finite().optional(),
    maximum: z.number().finite().optional(),
    default: z.number().finite().optional(),
  })
  .refine(
    (field) =>
      field.minimum === undefined || field.maximum === undefined || field.minimum <= field.maximum,
    { message: 'minimum must not exceed maximum', path: ['minimum'] },
  )
  .transform((field): McpFormFieldSchema => ({
    kind: field.type,
    title: field.title,
    description: field.description,
    minimum: field.minimum ?? null,
    maximum: field.maximum ?? null,
  }))

const booleanSchema = z
  .strictObject({
    type: z.literal('boolean'),
    title: titleField,
    description: descriptionField,
    default: z.boolean().optional(),
  })
  .transform((field): McpFormFieldSchema => ({
    kind: 'boolean',
    title: field.title,
    description: field.description,
  }))

const mcpPrimitiveSchema = z.union([
  multiSelectEnumSchema,
  singleSelectOneOfSchema,
  singleSelectEnumSchema,
  plainStringSchema,
  numberSchema,
  booleanSchema,
])

export type McpFormFieldSchema =
  | {
      readonly kind: 'string'
      readonly title: string | null
      readonly description: string | null
      readonly minLength: number | null
      readonly maxLength: number | null
      readonly format: McpStringFormat | null
    }
  | {
      readonly kind: 'number' | 'integer'
      readonly title: string | null
      readonly description: string | null
      readonly minimum: number | null
      readonly maximum: number | null
    }
  | {
      readonly kind: 'boolean'
      readonly title: string | null
      readonly description: string | null
    }
  | {
      readonly kind: 'single-enum'
      readonly title: string | null
      readonly description: string | null
      readonly options: readonly FormOption[]
    }
  | {
      readonly kind: 'multi-enum'
      readonly title: string | null
      readonly description: string | null
      readonly options: readonly FormOption[]
      readonly minItems: number | null
      readonly maxItems: number | null
    }

const formPropertiesSchema = z
  .record(z.string(), mcpPrimitiveSchema)
  .superRefine((properties, context) => {
    for (const key of Object.keys(properties)) {
      if (key.trim().length === 0) {
        context.addIssue({
          code: 'custom',
          path: [key],
          message: 'form property name must not be empty',
        })
      }
    }
  })

export const mcpFormSchemaSchema = z
  .strictObject({
    $schema: z.string().optional(),
    type: z.literal('object'),
    properties: formPropertiesSchema,
    required: z
      .array(z.string())
      .optional()
      .transform((value) => value ?? []),
  })
  .superRefine((schema, context) => {
    const seen = new Set<string>()
    for (const [index, name] of schema.required.entries()) {
      if (seen.has(name)) {
        context.addIssue({
          code: 'custom',
          path: ['required', index],
          message: 'required field names must be unique',
        })
      }
      seen.add(name)
      if (!Object.hasOwn(schema.properties, name)) {
        context.addIssue({
          code: 'custom',
          path: ['required', index],
          message: 'required field is not declared in properties',
        })
      }
    }
  })
export type McpFormSchema = z.infer<typeof mcpFormSchemaSchema>

const mcpToolCallApprovalMetaSchema = z.object({
  codex_approval_kind: z.literal('mcp_tool_call'),
  tool_name: nonEmptyString,
  tool_params: jsonValueSchema,
})
export type McpToolCallApprovalMeta = z.infer<typeof mcpToolCallApprovalMetaSchema>

export type ElicitationMeta =
  | { readonly kind: 'mcp-tool-call'; readonly meta: McpToolCallApprovalMeta }
  | { readonly kind: 'other' }

const elicitationMetaSchema = jsonValueSchema.nullable().transform((raw): ElicitationMeta => {
  const parsed = z.record(z.string(), jsonValueSchema).safeParse(raw)
  if (!parsed.success) return { kind: 'other' }
  if (parsed.data['codex_approval_kind'] !== 'mcp_tool_call') return { kind: 'other' }
  return { kind: 'mcp-tool-call', meta: mcpToolCallApprovalMetaSchema.parse(parsed.data) }
})

const elicitationBase = {
  threadId: nonEmptyString,
  turnId: z.string().nullable(),
  serverName: nonEmptyString,
  _meta: elicitationMetaSchema,
}

const mcpServerElicitationWireSchema = z.discriminatedUnion('mode', [
  z.object({
    ...elicitationBase,
    mode: z.literal('form'),
    message: z.string(),
    requestedSchema: mcpFormSchemaSchema,
  }),
  z.object({
    ...elicitationBase,
    mode: z.literal('url'),
    message: z.string(),
    url: z.string(),
    elicitationId: z.string(),
  }),
  z.object({
    ...elicitationBase,
    mode: z.literal('openai/form'),
    message: z.string(),
    requestedSchema: jsonValueSchema,
  }),
  z.object({
    ...elicitationBase,
    mode: z.literal('openaiForm'),
    message: z.string(),
    requestedSchema: jsonValueSchema,
  }),
  z.object({
    ...elicitationBase,
    mode: z.literal('openai/userVerification'),
    title: z.string(),
    description: z.string(),
    challenge: z.string(),
  }),
])
export const mcpServerElicitationParamsSchema = mcpServerElicitationWireSchema.transform(
  ({ _meta: rawMeta, ...rest }) => ({
    ...rest,
    meta: rawMeta,
  }),
)
export type McpServerElicitationParams = z.infer<typeof mcpServerElicitationParamsSchema>

export const legacyExecApprovalParamsSchema = z.object({
  conversationId: z.string(),
  callId: z.string(),
  approvalId: z.string().nullable(),
  command: z.array(z.string()),
  cwd: z.string(),
  reason: z.string().nullable(),
  parsedCmd: z.array(jsonValueSchema),
})
export type LegacyExecApprovalParams = z.infer<typeof legacyExecApprovalParamsSchema>

export const legacyPatchApprovalParamsSchema = z.object({
  conversationId: z.string(),
  callId: z.string(),
  fileChanges: z.record(z.string(), jsonValueSchema),
  reason: z.string().nullable(),
  grantRoot: z.string().nullable(),
})
export type LegacyPatchApprovalParams = z.infer<typeof legacyPatchApprovalParamsSchema>
