/** Codex app-server 协议边界：用 zod 解析外部 JSON-RPC、响应、通知与服务端请求。 */

import { z } from 'zod'

const nonEmptyString = z.string().min(1)
const jsonValueSchema = z.json()

/** 可选且可为 null 的字符串，统一归一为 string | null；null 表示 Codex 未提供该字段。 */
const optionalNullableString = z.string().nullable().optional().transform(value => value ?? null)
const optionalNullableNonEmptyString = z.string().min(1).nullable().optional().transform(value => value ?? null)
const optionalNullableBoolean = z.boolean().nullable().optional().transform(value => value ?? null)

export type JsonValue = z.infer<typeof jsonValueSchema>

// ---------------------------------------------------------------------------
// JSON-RPC 行协议

const jsonRpcIdSchema = z.union([z.number(), z.string()])
const jsonRpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
})
export type JsonRpcError = z.infer<typeof jsonRpcErrorSchema>

const jsonRpcRequestSchema = z.object({
  id: jsonRpcIdSchema,
  method: nonEmptyString,
  params: z.unknown().optional(),
}).transform(message => ({
  kind: 'request' as const,
  id: message.id,
  method: message.method,
  params: message.params,
}))

const jsonRpcNotificationSchema = z.object({
  method: nonEmptyString,
  params: z.unknown().optional(),
}).transform(message => ({
  kind: 'notification' as const,
  method: message.method,
  params: message.params,
}))

const jsonRpcSuccessResponseSchema = z.object({
  id: jsonRpcIdSchema,
  result: jsonValueSchema,
  error: z.never().optional(),
}).transform(message => ({
  kind: 'success' as const,
  id: message.id,
  result: message.result,
}))

const jsonRpcErrorResponseSchema = z.object({
  id: jsonRpcIdSchema,
  error: jsonRpcErrorSchema,
  result: z.never().optional(),
}).transform(message => ({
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

export const codexModelEntrySchema = z.object({
  id: nonEmptyString,
  displayName: nonEmptyString,
  description: z.string(),
  hidden: z.boolean(),
  isDefault: z.boolean(),
  supportedReasoningEfforts: z.array(reasoningEffortOptionSchema),
  defaultReasoningEffort: nonEmptyString,
}).superRefine((model, context) => {
  if (model.supportedReasoningEfforts.length === 0) return
  const efforts = model.supportedReasoningEfforts.map(option => option.reasoningEffort)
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
const fileUpdateChangeSchema = z.object({
  path: nonEmptyString,
  kind: z.object({ type: nonEmptyString }),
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
const mcpContentBlockSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
}).transform((block): McpContentBlock =>
  block.type === 'text' && block.text !== undefined
    ? { kind: 'text', text: block.text }
    : { kind: 'other', type: block.type })
export type McpContentBlock =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'other'; readonly type: string }

const mcpToolCallResultSchema = z.object({
  content: z.array(mcpContentBlockSchema),
}).transform(result => ({ content: result.content }))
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
  query: nonEmptyString,
  results: z.array(jsonValueSchema).nullable(),
})
export type WebSearchItem = z.infer<typeof webSearchItemSchema>

const dynamicToolCallStatusSchema = z.enum(['inProgress', 'completed', 'failed'])
const dynamicToolContentItemSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('inputText'), text: z.string() }),
  z.object({ type: z.literal('inputImage'), imageUrl: z.string() }),
  z.object({ type: z.literal('inputAudio'), audioUrl: z.string() }),
]).transform((entry): string => {
  switch (entry.type) {
    case 'inputText': return entry.text
    case 'inputImage': return '[image]'
    case 'inputAudio': return '[audio]'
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
    case 'userMessage': return userMessageItemSchema.parse(raw)
    case 'agentMessage': return agentMessageItemSchema.parse(raw)
    case 'plan': return planItemSchema.parse(raw)
    case 'reasoning': return reasoningItemSchema.parse(raw)
    case 'commandExecution': return commandExecutionItemSchema.parse(raw)
    case 'fileChange': return fileChangeItemSchema.parse(raw)
    case 'mcpToolCall': return mcpToolCallItemSchema.parse(raw)
    case 'webSearch': return webSearchItemSchema.parse(raw)
    case 'dynamicToolCall': return dynamicToolCallItemSchema.parse(raw)
    default: return null
  }
}

// ---------------------------------------------------------------------------
// Turn / 通知参数

const codexErrorCodeSchema = z.union([nonEmptyString, z.record(z.string(), jsonValueSchema)])
  .nullable()
  .transform((raw): string | null => {
    if (raw === null) return null
    if (typeof raw === 'string') return raw
    return Object.keys(raw)[0] ?? null
  })

const turnErrorSchema = z.object({
  message: z.string(),
  codexErrorInfo: codexErrorCodeSchema,
}).transform(raw => ({
  message: raw.message,
  /** null 表示 Codex 未提供错误类别。 */
  code: raw.codexErrorInfo,
}))
export type TurnError = z.infer<typeof turnErrorSchema>

const turnCompletedSchema = z.discriminatedUnion('status', [
  z.object({ id: nonEmptyString, status: z.literal('inProgress'), error: turnErrorSchema.nullable() }),
  z.object({ id: nonEmptyString, status: z.literal('completed'), error: turnErrorSchema.nullable() }),
  z.object({ id: nonEmptyString, status: z.literal('interrupted'), error: turnErrorSchema.nullable() }),
  z.object({ id: nonEmptyString, status: z.literal('failed'), error: turnErrorSchema }),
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
export type McpServerStatusUpdatedNotification = z.infer<typeof mcpServerStatusUpdatedNotificationSchema>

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
export type ReasoningSummaryDeltaNotification = z.infer<typeof reasoningSummaryDeltaNotificationSchema>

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
export type ThreadSettingsUpdatedNotification = z.infer<typeof threadSettingsUpdatedNotificationSchema>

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
  updatedAt: z.number().int().nonnegative().refine(
    seconds => Number.isFinite(new Date(seconds * 1000).getTime()),
    'updatedAt is outside the valid Date range',
  ).transform(seconds => new Date(seconds * 1000).toISOString()),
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

const networkAmendmentSchema = z.object({
  host: nonEmptyString,
  action: z.enum(['allow', 'deny']),
})
export type NetworkPolicyAmendment = z.infer<typeof networkAmendmentSchema>

const commandDecisionObjectSchema = z.union([
  z.object({
    acceptWithExecpolicyAmendment: z.object({
      execpolicy_amendment: z.array(z.string()),
    }),
  }),
  z.object({
    applyNetworkPolicyAmendment: z.object({
      network_policy_amendment: networkAmendmentSchema,
    }),
  }),
])
const commandDecisionSchema = z.union([
  z.enum(['accept', 'acceptForSession', 'decline', 'cancel']),
  commandDecisionObjectSchema,
])
export type CommandExecutionDecision = z.infer<typeof commandDecisionSchema>

const availableDecisionsSchema = z.array(commandDecisionSchema).nullable().optional().transform(
  (value): AvailableDecisions => value === undefined || value === null
    ? { kind: 'unrestricted' }
    : { kind: 'restricted', decisions: value },
)
export type AvailableDecisions =
  | { readonly kind: 'unrestricted' }
  | { readonly kind: 'restricted'; readonly decisions: readonly CommandExecutionDecision[] }

const additionalPermissionProfileSchema = z.object({
  network: jsonValueSchema.nullable(),
  fileSystem: jsonValueSchema.nullable(),
})
export type AdditionalPermissionProfile = z.infer<typeof additionalPermissionProfileSchema>

export const commandExecutionApprovalParamsSchema = z.object({
  kind: z.string(),
  threadId: nonEmptyString,
  turnId: nonEmptyString,
  itemId: nonEmptyString,
  startedAtMs: z.number().finite().nonnegative(),
  reason: optionalNullableString,
  networkApprovalContext: z.object({
    host: nonEmptyString,
    protocol: nonEmptyString,
  }).nullable().optional().transform(value => value ?? null),
  command: optionalNullableNonEmptyString,
  cwd: optionalNullableString,
  commandActions: z.array(jsonValueSchema).nullable().optional().transform(value => value ?? null),
  additionalPermissions: additionalPermissionProfileSchema.nullable().optional().transform(value => value ?? null),
  proposedExecpolicyAmendment: z.array(z.string()).nullable().optional().transform(value => value ?? null),
  proposedNetworkPolicyAmendments: z.array(networkAmendmentSchema).nullable().optional().transform(value => value ?? null),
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

const permissionProfileSchema = z.object({
  network: jsonValueSchema.nullable(),
  fileSystem: jsonValueSchema.nullable(),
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

const questionOptionSchema = z.object({
  label: nonEmptyString,
  description: z.string(),
}).transform(option => option.description.length === 0
  ? { label: option.label, description: null }
  : { label: option.label, description: option.description })
export type UserInputQuestionOption = z.infer<typeof questionOptionSchema>

const userInputQuestionSchema = z.object({
  id: nonEmptyString,
  header: z.string(),
  question: nonEmptyString,
  isOther: z.boolean(),
  isSecret: z.boolean(),
  options: z.array(questionOptionSchema).nullable(),
}).transform(question => ({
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
  questions: z.array(userInputQuestionSchema),
})
export type UserInputRequestParams = z.infer<typeof userInputRequestParamsSchema>

// MCP elicitation 表单 schema

const constOptionSchema = z.object({
  const: nonEmptyString,
  title: nonEmptyString,
})
const formOptionSchema = z.object({
  label: nonEmptyString,
  value: nonEmptyString,
})
type FormOption = z.infer<typeof formOptionSchema>

function uniqueOptions(options: readonly { readonly label: string; readonly value: string }[]): FormOption[] {
  const used = new Set<string>()
  return options.map(option => {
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

const titleField = z.string().optional().transform(value => (value === undefined || value.length === 0 ? null : value))
const descriptionField = z.string().optional().transform(value => (value === undefined || value.length === 0 ? null : value))

const mcpPrimitiveSchema = z.union([
  z.object({
    type: z.literal('array'),
    title: titleField,
    description: descriptionField,
    items: z.union([
      z.object({ anyOf: z.array(constOptionSchema).min(1) }),
      z.object({ type: z.literal('string'), enum: z.array(nonEmptyString).min(1) }),
    ]),
  }).transform((field): McpFormFieldSchema => {
    const options = 'anyOf' in field.items
      ? uniqueOptions(field.items.anyOf.map(option => ({ label: option.title, value: option.const })))
      : uniqueOptions(field.items.enum.map(value => ({ label: value, value })))
    return {
      kind: 'multi-enum',
      title: field.title,
      description: field.description,
      options,
    }
  }),
  z.object({
    type: z.literal('string'),
    title: titleField,
    description: descriptionField,
    oneOf: z.array(constOptionSchema).min(1),
  }).transform((field): McpFormFieldSchema => ({
    kind: 'single-enum',
    title: field.title,
    description: field.description,
    options: uniqueOptions(field.oneOf.map(option => ({ label: option.title, value: option.const }))),
  })),
  z.object({
    type: z.literal('string'),
    title: titleField,
    description: descriptionField,
    enum: z.array(nonEmptyString).min(1),
    enumNames: z.array(z.string()).optional(),
  }).transform((field): McpFormFieldSchema => ({
    kind: 'single-enum',
    title: field.title,
    description: field.description,
    options: uniqueOptions(field.enum.map((value, index) => {
      const name = field.enumNames?.[index]
      return { label: name === undefined || name.length === 0 ? value : name, value }
    })),
  })),
  z.object({
    type: z.literal('string'),
    title: titleField,
    description: descriptionField,
  }).transform((field): McpFormFieldSchema => ({
    kind: 'string',
    title: field.title,
    description: field.description,
  })),
  z.object({
    type: z.enum(['number', 'integer']),
    title: titleField,
    description: descriptionField,
  }).transform((field): McpFormFieldSchema => ({
    kind: field.type,
    title: field.title,
    description: field.description,
  })),
  z.object({
    type: z.literal('boolean'),
    title: titleField,
    description: descriptionField,
  }).transform((field): McpFormFieldSchema => ({
    kind: 'boolean',
    title: field.title,
    description: field.description,
  })),
]) as z.ZodType<McpFormFieldSchema>

export type McpFormFieldSchema =
  | {
    readonly kind: 'string'
    readonly title: string | null
    readonly description: string | null
  }
  | {
    readonly kind: 'number' | 'integer'
    readonly title: string | null
    readonly description: string | null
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
  }

export const mcpFormSchemaSchema = z.object({
  type: z.literal('object'),
  properties: z.record(z.string(), mcpPrimitiveSchema),
  required: z.array(z.string()).optional().transform(value => value ?? []),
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
export const mcpServerElicitationParamsSchema = mcpServerElicitationWireSchema.transform(({ _meta: rawMeta, ...rest }) => ({
  ...rest,
  meta: rawMeta,
}))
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
