/** adapter 协议数据 schema：状态、能力、模型、配置、持久化、历史和命令目录。 */

import { z } from 'zod'
import { HARNESS_PROTOCOL_VERSION } from '../contract.ts'
import {
  contentBlocksSchema,
  historyContentBlocksSchema,
  jsonValueSchema,
  nonEmptyStringSchema,
  positiveIntegerSchema,
  timestampSchema,
} from './common.ts'

export const inputKindSchema = z.enum(['text', 'image', 'file'])
export type HarnessInputKind = z.infer<typeof inputKindSchema>

const capabilityFlagShape = {
  steer: z.boolean().optional(),
  modelSwitch: z.boolean().optional(),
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
  outputSchema: z.boolean().optional(),
  describeCatalog: z.boolean().optional(),
}

function uniqueList(values: readonly string[]): boolean {
  return values.every((value, index) => values.indexOf(value) === index)
}

export const capabilityRequestSchema = z.strictObject({
  ...capabilityFlagShape,
  inputs: z.array(inputKindSchema).refine(uniqueList, 'capability inputs must be unique').optional(),
}).superRefine((request, context) => {
  if (request.skills === true && request.commands !== true) {
    context.addIssue({ code: 'custom', path: ['skills'], message: 'skills requires commands because skills execute as command input' })
  }
})
export type HarnessCapabilityRequest = z.infer<typeof capabilityRequestSchema>

export const capabilitiesSchema = z.strictObject({
  steer: z.boolean(),
  modelSwitch: z.boolean(),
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
  outputSchema: z.boolean(),
  describeCatalog: z.boolean(),
  inputs: z.array(inputKindSchema),
})
export type HarnessCapabilities = z.infer<typeof capabilitiesSchema>

export const statusSchema = z.discriminatedUnion('available', [
  z.strictObject({
    available: z.literal(true),
    warnings: z.array(nonEmptyStringSchema).optional(),
  }),
  z.strictObject({
    available: z.literal(false),
    diagnostic: nonEmptyStringSchema,
    warnings: z.array(nonEmptyStringSchema).optional(),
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

export const modelSchema = z.strictObject({
  id: nonEmptyStringSchema,
  name: z.string().optional(),
  description: z.string().optional(),
  contextWindow: positiveIntegerSchema.optional(),
  inputModalities: z.array(modalitySchema).optional(),
  reasoningEfforts: z.array(reasoningEffortSchema).optional(),
  defaultReasoningEffort: nonEmptyStringSchema.optional(),
}).superRefine((model, context) => {
  const efforts = model.reasoningEfforts ?? []
  for (const [index, effort] of efforts.entries()) {
    if (efforts.findIndex(candidate => candidate.id === effort.id) !== index) {
      context.addIssue({ code: 'custom', path: ['reasoningEfforts', index, 'id'], message: 'duplicate reasoning effort ' + JSON.stringify(effort.id) })
    }
  }
  if (model.defaultReasoningEffort !== undefined
    && !efforts.some(effort => effort.id === model.defaultReasoningEffort)) {
    context.addIssue({ code: 'custom', path: ['defaultReasoningEffort'], message: 'default reasoning effort is not advertised by the model' })
  }
})
export type HarnessModel = z.infer<typeof modelSchema>

export const modelsSchema = z.array(modelSchema)
  .superRefine((models, context) => {
    for (const [index, model] of models.entries()) {
      if (models.findIndex(candidate => candidate.id === model.id) !== index) {
        context.addIssue({ code: 'custom', path: [index, 'id'], message: 'duplicate model id ' + JSON.stringify(model.id) })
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
    if (modes.findIndex(candidate => candidate.id === mode.id) !== index) {
      context.addIssue({ code: 'custom', path: [index, 'id'], message: 'duplicate mode id ' + JSON.stringify(mode.id) })
    }
  }
})

const choiceSchema = z.strictObject({
  value: nonEmptyStringSchema,
  label: nonEmptyStringSchema,
  description: z.string().optional(),
})

export const toggleControlSchema = z.strictObject({
  type: z.literal('toggle'),
  key: z.string().regex(/^[A-Za-z][A-Za-z0-9._-]*$/),
  label: nonEmptyStringSchema,
  description: z.string().optional(),
  defaultValue: z.boolean().optional(),
})

export const selectControlSchema = z.strictObject({
  type: z.literal('select'),
  key: z.string().regex(/^[A-Za-z][A-Za-z0-9._-]*$/),
  label: nonEmptyStringSchema,
  description: z.string().optional(),
  defaultValue: z.string().optional(),
  choices: z.array(choiceSchema).min(1, 'select control needs choices'),
})

export const controlSchema = z.discriminatedUnion('type', [toggleControlSchema, selectControlSchema])
export type HarnessConfigControl = z.infer<typeof controlSchema>

export const controlsSchema = z.array(controlSchema).superRefine((controls, context) => {
  const keys = new Set<string>()
  for (const [index, control] of controls.entries()) {
    if (keys.has(control.key)) {
      context.addIssue({ code: 'custom', path: [index, 'key'], message: 'invalid or duplicate config control key ' + JSON.stringify(control.key) })
    }
    keys.add(control.key)
    if (control.type === 'select') {
      const values = control.choices.map(choice => choice.value)
      const duplicate = values.find((value, choiceIndex) => values.indexOf(value) !== choiceIndex)
      if (duplicate !== undefined) {
        context.addIssue({ code: 'custom', path: [index, 'choices'], message: 'duplicate choice ' + JSON.stringify(duplicate) })
      }
      if (control.defaultValue !== undefined && !values.includes(control.defaultValue)) {
        context.addIssue({ code: 'custom', path: [index, 'defaultValue'], message: 'select control default must be a choice' })
      }
    }
  }
})

export const providerOptionsSchema = z.record(z.string(), z.union([z.string(), z.boolean()]))
export type HarnessProviderOptions = z.infer<typeof providerOptionsSchema>

export interface ProviderOptionProblem {
  readonly key: string
  readonly kind: 'unknown' | 'type' | 'choice'
}

/** 校验 providerOptions 是否匹配控件目录；schema 与配置变更校验共用同一规则。 */
export function providerOptionProblems(
  options: HarnessProviderOptions,
  controls: readonly HarnessConfigControl[],
): ProviderOptionProblem[] {
  const byKey = new Map(controls.map(control => [control.key, control]))
  const problems: ProviderOptionProblem[] = []
  for (const [key, value] of Object.entries(options)) {
    const control = byKey.get(key)
    if (control === undefined) {
      problems.push({ key, kind: 'unknown' })
      continue
    }
    if (control.type === 'toggle') {
      if (typeof value !== 'boolean') problems.push({ key, kind: 'type' })
    } else if (typeof value !== 'string' || !control.choices.some(choice => choice.value === value)) {
      problems.push({ key, kind: 'choice' })
    }
  }
  return problems
}

export const configStateSchema = z.strictObject({
  model: nonEmptyStringSchema,
  reasoningEffort: nonEmptyStringSchema.optional(),
  mode: nonEmptyStringSchema.optional(),
  providerOptions: providerOptionsSchema,
})
export type HarnessConfigState = z.infer<typeof configStateSchema>

/** Session 当前的完整可选项；只在 live HarnessSession 上存在，不写入日志。 */
export const sessionCatalogSchema = z.strictObject({
  models: modelsSchema,
  modes: modesSchema,
  controls: controlsSchema,
})
export type HarnessCatalog = z.infer<typeof sessionCatalogSchema>

export const configChangesSchema = z.strictObject({
  mode: z.union([nonEmptyStringSchema, z.null()]).optional(),
  providerOptions: providerOptionsSchema.optional(),
})
export type HarnessConfigChanges = z.infer<typeof configChangesSchema>

export const launchConfigSchema = z.strictObject({
  mode: nonEmptyStringSchema.optional(),
  providerOptions: providerOptionsSchema.optional(),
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
  protocolVersion: z.literal(HARNESS_PROTOCOL_VERSION, { error: 'harness protocol is incompatible; expected ' + HARNESS_PROTOCOL_VERSION }),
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
export const historyMessagesSchema = z.array(historyMessageSchema).min(1, 'history must not be empty')
export type HarnessHistoryMessage = z.infer<typeof historyMessageSchema>

/**
 * DSH UserMessage source 在 Hub 边界保留为 JSON 对象：kind 标识来源，
 * 其余字段由 DSH 或插件按各自来源类型扩展（例如 form、sections、changes）。
 */
function isJsonValue(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isJsonValue)
  if (typeof value !== 'object') return false
  return Object.values(value).every(isJsonValue)
}

export const messageSourceSchema = z.object({
  kind: nonEmptyStringSchema,
}).catchall(z.unknown()).superRefine((source, context) => {
  for (const [key, value] of Object.entries(source)) {
    if (key === 'kind' || isJsonValue(value)) continue
    context.addIssue({ code: 'custom', path: [key], message: 'message source fields must be JSON values' })
  }
})
export type HarnessMessageSource = z.infer<typeof messageSourceSchema>

export const harnessMessageSchema = z.strictObject({
  content: contentBlocksSchema().refine(blocks => blocks.length > 0, 'message content must be a non-empty array'),
  source: messageSourceSchema,
})
export type HarnessMessage = z.infer<typeof harnessMessageSchema>

export const inputMessageSchema = z.strictObject({
  type: z.literal('message'),
  /** 按进入 turn 的顺序逐条保留 DSH UserMessage 的内容与完整来源，不扁平合并。 */
  messages: z.array(harnessMessageSchema).min(1, 'message input must include at least one message'),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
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
  description: z.string().refine(value => value.trim().length > 0, 'command needs a description'),
  inputHint: z.string().optional(),
  acceptsAttachments: z.boolean().optional(),
})
export type HarnessCommand = z.infer<typeof commandSchema>

export const skillSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_-]*$/, 'invalid command name'),
  description: z.string().refine(value => value.trim().length > 0, 'skill needs a description'),
})
export type HarnessSkill = z.infer<typeof skillSchema>

export const catalogSnapshotSchema = z.strictObject({
  commands: z.array(commandSchema),
  skills: z.array(skillSchema),
}).superRefine((catalog, context) => {
  const names = new Set<string>()
  for (const entry of [...catalog.commands, ...catalog.skills]) {
    if (names.has(entry.name)) {
      context.addIssue({ code: 'custom', message: 'harness catalog duplicates command name ' + JSON.stringify(entry.name) })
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
