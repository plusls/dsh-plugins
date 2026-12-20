/** adapter 协议数据 schema：状态、能力、模型、配置、持久化、历史和命令目录。 */

import { z } from 'zod'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { isJsonValue } from '@deepseek-ai/dsh-util-values'
import { HARNESS_PROTOCOL_VERSION } from '../contract.ts'
import {
  contentBlocksSchema,
  historyContentBlocksSchema,
  isRecord,
  jsonValueSchema,
  type JsonValue,
  nonEmptyStringSchema,
  positiveIntegerSchema,
  timestampSchema,
} from './common.ts'

export const inputKindSchema = z.enum(['text', 'image', 'file'])
export type HarnessInputKind = z.infer<typeof inputKindSchema>

const capabilityFlagShape = {
  steer: z.boolean().optional(),
  modelSwitch: z.boolean().optional(),
  modes: z.boolean().optional(),
  resume: z.boolean().optional(),
  fork: z.boolean().optional(),
  revertConversation: z.boolean().optional(),
  streaming: z.boolean().optional(),
  timeline: z.boolean().optional(),
  externalTools: z.boolean().optional(),
  commands: z.boolean().optional(),
  skills: z.boolean().optional(),
  listSessions: z.boolean().optional(),
  history: z.boolean().optional(),
  configure: z.boolean().optional(),
  archive: z.boolean().optional(),
  describeCatalog: z.literal(true, {
    error: 'harness adapter must declare describeCatalog capability',
  }),
}

function uniqueList(values: readonly string[]): boolean {
  return values.every((value, index) => values.indexOf(value) === index)
}

export const capabilityRequestSchema = z
  .strictObject({
    ...capabilityFlagShape,
    inputs: z
      .array(inputKindSchema)
      .refine(uniqueList, 'capability inputs must be unique')
      .optional(),
  })
  .superRefine((request, context) => {
    if (request.skills === true && request.commands !== true) {
      context.addIssue({
        code: 'custom',
        path: ['skills'],
        message: 'skills requires commands because skills execute as command input',
      })
    }
  })
export type HarnessCapabilityRequest = z.infer<typeof capabilityRequestSchema>

export const capabilitiesSchema = z.strictObject({
  steer: z.boolean(),
  modelSwitch: z.boolean(),
  modes: z.boolean(),
  resume: z.boolean(),
  fork: z.boolean(),
  revertConversation: z.boolean(),
  streaming: z.boolean(),
  timeline: z.boolean(),
  externalTools: z.boolean(),
  commands: z.boolean(),
  skills: z.boolean(),
  listSessions: z.boolean(),
  history: z.boolean(),
  configure: z.boolean(),
  archive: z.boolean(),
  describeCatalog: z.boolean(),
  inputs: z.array(inputKindSchema),
})
export type HarnessCapabilities = z.infer<typeof capabilitiesSchema>

/** adapter 展示给管理页与工具的结构化只读事实；description 为 null 表示没有补充说明。 */
export const statusInfoItemSchema = z.strictObject({
  label: nonEmptyStringSchema,
  value: z.string(),
  description: nonEmptyStringSchema.nullable(),
})
export type HarnessStatusInfoItem = z.infer<typeof statusInfoItemSchema>

export const statusSchema = z.discriminatedUnion('available', [
  z.strictObject({
    available: z.literal(true),
    warnings: z.array(nonEmptyStringSchema),
    info: z.array(statusInfoItemSchema),
  }),
  z.strictObject({
    available: z.literal(false),
    diagnostic: nonEmptyStringSchema,
    warnings: z.array(nonEmptyStringSchema),
    info: z.array(statusInfoItemSchema),
  }),
])
export type HarnessStatus = z.infer<typeof statusSchema>

const modalitySchema = z.enum(['text', 'image'])

export const reasoningEffortSchema = z.strictObject({
  id: nonEmptyStringSchema,
  name: z.string().optional(),
  description: z.string().optional(),
})
export type HarnessReasoningEffort = z.infer<typeof reasoningEffortSchema>

export const modelSchema = z
  .strictObject({
    id: nonEmptyStringSchema,
    name: z.string().optional(),
    description: z.string().optional(),
    contextWindow: positiveIntegerSchema.optional(),
    inputModalities: z.array(modalitySchema).optional(),
    reasoningEfforts: z.array(reasoningEffortSchema),
    defaultReasoningEffort: nonEmptyStringSchema.nullable(),
  })
  .superRefine((model, context) => {
    const efforts = model.reasoningEfforts
    for (const [index, effort] of efforts.entries()) {
      if (efforts.findIndex((candidate) => candidate.id === effort.id) !== index) {
        context.addIssue({
          code: 'custom',
          path: ['reasoningEfforts', index, 'id'],
          message: 'duplicate reasoning effort ' + JSON.stringify(effort.id),
        })
      }
    }
    if (efforts.length === 0) {
      if (model.defaultReasoningEffort !== null) {
        context.addIssue({
          code: 'custom',
          path: ['defaultReasoningEffort'],
          message: 'model without reasoning efforts requires a null default reasoning effort',
        })
      }
    } else if (model.defaultReasoningEffort === null) {
      context.addIssue({
        code: 'custom',
        path: ['defaultReasoningEffort'],
        message: 'model with reasoning efforts requires a default reasoning effort',
      })
    } else if (!efforts.some((effort) => effort.id === model.defaultReasoningEffort)) {
      context.addIssue({
        code: 'custom',
        path: ['defaultReasoningEffort'],
        message: 'default reasoning effort is not advertised by the model',
      })
    }
  })
export type HarnessModel = z.infer<typeof modelSchema>

export const modelsSchema = z.array(modelSchema).superRefine((models, context) => {
  for (const [index, model] of models.entries()) {
    if (models.findIndex((candidate) => candidate.id === model.id) !== index) {
      context.addIssue({
        code: 'custom',
        path: [index, 'id'],
        message: 'duplicate model id ' + JSON.stringify(model.id),
      })
    }
  }
})

export const modeSchema = z.strictObject({
  id: nonEmptyStringSchema,
  name: nonEmptyStringSchema,
  description: z.string().optional(),
  isUnattended: z.boolean().optional(),
})
export type HarnessMode = z.infer<typeof modeSchema>

export const modesSchema = z.array(modeSchema).superRefine((modes, context) => {
  for (const [index, mode] of modes.entries()) {
    if (modes.findIndex((candidate) => candidate.id === mode.id) !== index) {
      context.addIssue({
        code: 'custom',
        path: [index, 'id'],
        message: 'duplicate mode id ' + JSON.stringify(mode.id),
      })
    }
  }
})

/** adapter 的 providerOptions 结构 schema：复用 DSH 的 JSON Schema 子集，根必须是 object。 */
export type ProviderOptionsSchema = ObjectJsonSchema
export const providerOptionsJsonSchemaSchema: z.ZodType<ProviderOptionsSchema> =
  z.custom<ProviderOptionsSchema>((value): value is ProviderOptionsSchema => isRecord(value), {
    message: 'providerOptionsSchema must be a JSON object',
  })

export type HarnessProviderOptions = Record<string, JsonValue>

/** 直接用 JSON 值谓词校验原对象，避免 Zod 重建对象时丢弃自有键 __proto__。 */
export const providerOptionsValueSchema: z.ZodType<HarnessProviderOptions> =
  z.custom<HarnessProviderOptions>(
    (value): value is HarnessProviderOptions =>
      isRecord(value) && Object.values(value).every(isJsonValue),
    { message: 'providerOptions must be a JSON object' },
  )

export const configStateSchema = z.strictObject({
  model: nonEmptyStringSchema,
  /** reasoningEffort 为 null 仅表示当前模型没有推理档位概念；模型有档位时必须是具体档位。 */
  reasoningEffort: nonEmptyStringSchema.nullable(),
  /** 有模式概念时是具体模式 id；adapter 没有模式概念时省略，不允许显式 undefined。 */
  mode: nonEmptyStringSchema.exactOptional(),
  providerOptions: providerOptionsValueSchema,
})
export type HarnessConfigState = z.infer<typeof configStateSchema>

/** Session 当前的完整可选项；只在 live HarnessSession 上存在，不写入日志。 */
export const sessionCatalogSchema = z.strictObject({
  models: modelsSchema,
  modes: modesSchema,
  providerOptionsSchema: providerOptionsJsonSchemaSchema,
})
export type HarnessCatalog = z.infer<typeof sessionCatalogSchema>

export const configChangesSchema = z.strictObject({
  mode: z.union([nonEmptyStringSchema, z.null()]).optional(),
  providerOptions: providerOptionsValueSchema.optional(),
})
export type HarnessConfigChanges = z.infer<typeof configChangesSchema>

export const launchConfigSchema = z.strictObject({
  /** mode 为 null 表示让 adapter 解析默认模式；启动配置中必填。 */
  mode: z.union([nonEmptyStringSchema, z.null()]),
  providerOptions: providerOptionsValueSchema.optional(),
})
export type HarnessLaunchConfig = z.infer<typeof launchConfigSchema>

export const sessionInfoSchema = z.strictObject({
  config: configStateSchema,
  catalog: sessionCatalogSchema,
})
export type HarnessSessionInfo = z.infer<typeof sessionInfoSchema>

export const catalogRequestSchema = z.strictObject({
  cwd: nonEmptyStringSchema,
  model: nonEmptyStringSchema.optional(),
  reasoningEffort: nonEmptyStringSchema.optional(),
  config: launchConfigSchema,
})
export type HarnessCatalogRequest = z.infer<typeof catalogRequestSchema>

export const adapterInfoSchema = z.strictObject({
  protocolVersion: z.literal(HARNESS_PROTOCOL_VERSION, {
    error: 'harness protocol is incompatible; expected ' + HARNESS_PROTOCOL_VERSION,
  }),
  displayName: nonEmptyStringSchema.optional(),
  capabilities: capabilityRequestSchema,
})
export type HarnessAdapterInfo = z.infer<typeof adapterInfoSchema>

export const persistenceSchema = z.strictObject({
  version: positiveIntegerSchema,
  data: jsonValueSchema,
})
export type HarnessPersistence = z.infer<typeof persistenceSchema>

export const sessionSummarySchema = z.strictObject({
  persistence: persistenceSchema,
  cwd: nonEmptyStringSchema,
  title: z.string().optional(),
  description: z.string().optional(),
  updatedAt: z.string().optional(),
})
export type HarnessSessionSummary = z.infer<typeof sessionSummarySchema>

export const sessionSummariesSchema = z.array(sessionSummarySchema)

export const listSessionsRequestSchema = z.strictObject({
  query: z.string().optional(),
  cwd: z.string().optional(),
  limit: positiveIntegerSchema.optional(),
})
export type HarnessListSessionsRequest = z.infer<typeof listSessionsRequestSchema>

export const historyMessageSchema = z.strictObject({
  role: z.enum(['user', 'assistant']),
  content: historyContentBlocksSchema,
  time: timestampSchema.optional(),
})
export const historyMessagesSchema = z
  .array(historyMessageSchema)
  .min(1, 'history must not be empty')
export type HarnessHistoryMessage = z.infer<typeof historyMessageSchema>

/**
 * DSH UserMessage source 在 Hub 边界保留为 JSON 对象：kind 标识来源，
 * 其余字段由 DSH 或插件按各自来源类型扩展（例如 form、sections、changes）。
 */
export interface HarnessMessageSource {
  readonly kind: string
  readonly [key: string]: unknown
}

export const messageSourceSchema: z.ZodType<HarnessMessageSource> = z
  .object({
    kind: nonEmptyStringSchema,
  })
  .catchall(jsonValueSchema)
  .transform((source): HarnessMessageSource => ({ ...source }))

export const harnessMessageSchema = z.strictObject({
  content: contentBlocksSchema().refine(
    (blocks) => blocks.length > 0,
    'message content must be a non-empty array',
  ),
  source: messageSourceSchema,
})
export type HarnessMessage = z.infer<typeof harnessMessageSchema>

export const inputMessageSchema = z.strictObject({
  type: z.literal('message'),
  /** 按进入 turn 的顺序逐条保留 DSH UserMessage 的内容与完整来源，不扁平合并。 */
  messages: z.array(harnessMessageSchema).min(1, 'message input must include at least one message'),
})
export const inputCommandSchema = z.strictObject({
  type: z.literal('command'),
  name: nonEmptyStringSchema,
  arguments: z.string(),
  attachments: contentBlocksSchema(),
  source: messageSourceSchema,
})
export const inputSchema = z.discriminatedUnion('type', [inputMessageSchema, inputCommandSchema])
/** adapter 收到的输入；message 携带逐条消息及 source，command 携带命令与 source。 */
export type HarnessInput = z.infer<typeof inputSchema>
export type HarnessInputMode = 'followup' | 'steer' | 'inject'

export const commandSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_-]*$/, 'invalid command name'),
  description: z.string().refine((value) => value.trim().length > 0, 'command needs a description'),
  inputHint: z.string().optional(),
  acceptsAttachments: z.boolean().optional(),
})
export type HarnessCommand = z.infer<typeof commandSchema>

export const skillSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_-]*$/, 'invalid command name'),
  description: z.string().refine((value) => value.trim().length > 0, 'skill needs a description'),
})
export type HarnessSkill = z.infer<typeof skillSchema>

export const catalogSnapshotSchema = z
  .strictObject({
    commands: z.array(commandSchema),
    skills: z.array(skillSchema),
  })
  .superRefine((catalog, context) => {
    const names = new Set<string>()
    for (const entry of [...catalog.commands, ...catalog.skills]) {
      if (names.has(entry.name)) {
        context.addIssue({
          code: 'custom',
          message: 'harness catalog duplicates command name ' + JSON.stringify(entry.name),
        })
      }
      names.add(entry.name)
    }
  })
export type CatalogSnapshot = z.infer<typeof catalogSnapshotSchema>

export const catalogInfoSchema = z.strictObject({
  config: configStateSchema,
  catalog: sessionCatalogSchema,
  commands: z.array(commandSchema),
  skills: z.array(skillSchema),
})
export type HarnessCatalogInfo = z.infer<typeof catalogInfoSchema>

export const activitySchema = z.strictObject({
  id: nonEmptyStringSchema,
  label: z.string().optional(),
})
export type HarnessActivity = z.infer<typeof activitySchema>
export const activitiesSchema = z.array(activitySchema)
