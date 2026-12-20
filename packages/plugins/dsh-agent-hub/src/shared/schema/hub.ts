/** Hub 同源 HTTP 接口与浏览器响应的共享 schema。 */

import { z } from 'zod'
import {
  capabilitiesSchema,
  configChangesSchema,
  configStateSchema,
  launchConfigSchema,
  providerOptionsValueSchema,
  sessionCatalogSchema,
  persistenceSchema,
  sessionSummarySchema,
  statusSchema,
  type HarnessCapabilities,
  type HarnessCatalog,
  type HarnessConfigState,
  type HarnessModel,
  type HarnessMode,
  type HarnessPersistence,
  type HarnessSessionSummary,
} from './adapter.ts'
import { nonEmptyStringSchema, positiveIntegerSchema } from './common.ts'
import { checkoutRecordSchema, dependencyRecordSchema, type CheckoutRecord } from './storage.ts'
import type { TimelineRecord, TimelineViewEntry } from './timeline.ts'
import type { SessionRuntimeTarget } from './session-runtime.ts'

export const hubAdapterViewSchema = z.strictObject({
  id: nonEmptyStringSchema,
  /** adapter 实现类型，用于按 adapterType 匹配客户端扩展插槽。 */
  type: nonEmptyStringSchema,
  displayName: z.string().optional(),
  status: statusSchema,
  capabilities: capabilitiesSchema,
})
export type HubAdapterView = z.infer<typeof hubAdapterViewSchema>

export const hubCheckoutViewSchema = checkoutRecordSchema.extend({
  sessionIds: z.array(nonEmptyStringSchema),
})
export type HubCheckoutView = z.infer<typeof hubCheckoutViewSchema>

export const hubCheckoutSessionCreatedSchema = z.strictObject({
  sessionId: nonEmptyStringSchema,
})
export type HubCheckoutSessionCreated = z.infer<typeof hubCheckoutSessionCreatedSchema>

/** 新建会话前选择的运行时目标；创建后运行时固定。 */
export const sessionRuntimeTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('dsh') }),
  z.strictObject({ kind: z.literal('adapter'), adapterId: nonEmptyStringSchema }),
]) satisfies z.ZodType<SessionRuntimeTarget>

/** 草稿会话的目标：新建 Checkout 或绑定已有 Checkout。 */
export const hubDraftSessionTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('new-checkout'),
    workspaceId: nonEmptyStringSchema,
    /** checkoutTitle 为 null 表示未自定义标题，自动跟随首会话标题。 */
    checkoutTitle: nonEmptyStringSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal('existing-checkout'),
    checkoutId: nonEmptyStringSchema,
  }),
])
export type HubDraftSessionTarget = z.infer<typeof hubDraftSessionTargetSchema>

export const hubDraftSessionViewSchema = z.strictObject({
  sessionId: nonEmptyStringSchema,
  runtime: sessionRuntimeTargetSchema,
  target: hubDraftSessionTargetSchema,
  /** adapter 草稿已解析的配置；原生 dsh 草稿为 null。 */
  config: configStateSchema.nullable(),
})
export type HubDraftSessionView = z.infer<typeof hubDraftSessionViewSchema>

export const hubActionOkSchema = z.strictObject({ ok: z.literal(true) })
export type HubActionOk = z.infer<typeof hubActionOkSchema>

/** 创建或查询会话时对目标 Checkout / 目录的互斥定位；省略表示调用方当前 Checkout。 */
export const hubTargetLocationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('checkout'), checkoutId: nonEmptyStringSchema }),
  z.strictObject({ kind: z.literal('new-checkout'), cwd: nonEmptyStringSchema }),
])
export type HubTargetLocation = z.infer<typeof hubTargetLocationSchema>

export const hubCheckoutActivitySchema = z.strictObject({
  kind: nonEmptyStringSchema,
  items: z.array(
    z.strictObject({
      id: nonEmptyStringSchema,
      label: z.string().optional(),
    }),
  ),
})
export type HubCheckoutActivity = z.infer<typeof hubCheckoutActivitySchema>

export const hubCheckoutArchivePreviewSchema = z.strictObject({
  checkoutId: nonEmptyStringSchema,
  sessionIds: z.array(nonEmptyStringSchema),
  active: z.array(
    z.strictObject({
      sessionId: nonEmptyStringSchema,
      activities: z.array(hubCheckoutActivitySchema),
    }),
  ),
})
export type HubCheckoutArchivePreview = z.infer<typeof hubCheckoutArchivePreviewSchema>

/** 在线已入组 HubAgent 的摘要；HubState.agents 只包含这一种外部 adapter 会话。 */
export const hubLiveAgentSummarySchema = z.strictObject({
  sessionId: nonEmptyStringSchema,
  /** 在线 HubAgent 的 adapter id，恒非空。 */
  adapterId: nonEmptyStringSchema,
  checkoutId: nonEmptyStringSchema,
  status: z.enum(['idle', 'running']),
  /** title 为 null 表示会话尚无标题。 */
  title: nonEmptyStringSchema.nullable(),
  /** model 为 null 表示尚未确定模型。 */
  model: nonEmptyStringSchema.nullable(),
  cwd: nonEmptyStringSchema,
  /** createdBy 为 null 表示非其他会话派生创建。 */
  createdBy: nonEmptyStringSchema.nullable(),
})
export type HubLiveAgentSummary = z.infer<typeof hubLiveAgentSummarySchema>

const hubAgentSummaryBaseFields = {
  sessionId: nonEmptyStringSchema,
  checkoutId: nonEmptyStringSchema,
  status: z.enum(['idle', 'running']),
  /** title 为 null 表示会话尚无标题。 */
  title: nonEmptyStringSchema.nullable(),
  /** model 为 null 表示尚未确定模型。 */
  model: nonEmptyStringSchema.nullable(),
  cwd: nonEmptyStringSchema,
  /** createdBy 为 null 表示非其他会话派生创建。 */
  createdBy: nonEmptyStringSchema.nullable(),
} as const

/** 创建、导入或回退返回的会话摘要；adapter 与原生 dsh 分支按 runtime 判别。 */
export const hubAgentSummarySchema = z.discriminatedUnion('runtime', [
  z.strictObject({
    runtime: z.literal('adapter'),
    ...hubAgentSummaryBaseFields,
    /** adapter 会话的 adapter id，恒非空。 */
    adapterId: nonEmptyStringSchema,
  }),
  z.strictObject({
    runtime: z.literal('dsh'),
    ...hubAgentSummaryBaseFields,
    /** 原生 DSH 会话没有 adapter id。 */
    adapterId: z.null(),
  }),
])
export type HubAgentSummary = z.infer<typeof hubAgentSummarySchema>

/** 从 Hub SQLite sessions 行读取的 adapter 身份，供客户端按 sessionId 定位渲染器。 */
export const hubSessionAdapterSchema = z.strictObject({
  sessionId: nonEmptyStringSchema,
  adapterType: nonEmptyStringSchema,
  adapterId: nonEmptyStringSchema,
})
export type HubSessionAdapter = z.infer<typeof hubSessionAdapterSchema>

export const hubBirthViewSchema = z.strictObject({
  childSessionId: z.string(),
  creatorSessionId: z.string(),
  createdAt: z.number(),
})
export type HubBirthView = z.infer<typeof hubBirthViewSchema>

export const hubWorkspaceViewSchema = z.strictObject({
  id: z.string(),
  path: z.string(),
  title: z.string(),
  sessionIds: z.array(z.string()),
})
export type HubWorkspaceView = z.infer<typeof hubWorkspaceViewSchema>

export const hubStateSchema = z.strictObject({
  adapters: z.array(hubAdapterViewSchema),
  agents: z.array(hubLiveAgentSummarySchema),
  sessionAdapters: z.array(hubSessionAdapterSchema),
  relations: z.strictObject({
    births: z.array(hubBirthViewSchema),
    dependencies: z.array(dependencyRecordSchema),
  }),
  checkouts: z.array(hubCheckoutViewSchema),
  workspaces: z.array(hubWorkspaceViewSchema),
  drafts: z.array(hubDraftSessionViewSchema).default([]),
})
export type HubState = z.infer<typeof hubStateSchema>

const hubSessionStateBaseFields = {
  sessionId: nonEmptyStringSchema,
  adapterId: nonEmptyStringSchema,
  selection: z.strictObject({
    model: nonEmptyStringSchema,
    /** reasoningEffort 为 null 仅表示当前模型没有推理档位概念。 */
    reasoningEffort: nonEmptyStringSchema.nullable(),
  }),
  config: configStateSchema,
  capabilities: capabilitiesSchema,
  revertableMessageIds: z.array(nonEmptyStringSchema),
} as const

const onlineHubSessionStateSchema = (status: 'idle' | 'running') =>
  z.strictObject({
    ...hubSessionStateBaseFields,
    status: z.literal(status),
    /** checkoutId 为 null 表示处于内存草稿会话阶段、尚未发送首条消息入组。 */
    checkoutId: nonEmptyStringSchema.nullable(),
    catalog: sessionCatalogSchema,
  })

/** 在线与冷态会话状态；冷态无实时目录，且必已绑定 Checkout。 */
export const hubSessionStateSchema = z.discriminatedUnion('status', [
  onlineHubSessionStateSchema('idle'),
  onlineHubSessionStateSchema('running'),
  z.strictObject({
    ...hubSessionStateBaseFields,
    status: z.literal('cold'),
    checkoutId: nonEmptyStringSchema,
    /** 冷会话未启动外部进程，无实时目录。 */
    catalog: z.null(),
  }),
])
export type HubSessionState = z.infer<typeof hubSessionStateSchema>

const sessionIdField = nonEmptyStringSchema
const adapterIdField = nonEmptyStringSchema

const configureActionSchema = z.strictObject({
  type: z.literal('configure'),
  sessionId: sessionIdField,
  changes: configChangesSchema,
})
const selectModelActionSchema = z.strictObject({
  type: z.literal('selectModel'),
  sessionId: sessionIdField,
  model: nonEmptyStringSchema,
  reasoningEffort: nonEmptyStringSchema.optional(),
})
const revertActionSchema = z.strictObject({
  type: z.literal('revert'),
  sessionId: sessionIdField,
  messageId: nonEmptyStringSchema,
})
const listSessionsActionSchema = z.strictObject({
  type: z.literal('listSessions'),
  adapterId: adapterIdField,
  query: z.string().optional(),
  cwd: z.string().optional(),
  limit: positiveIntegerSchema.optional(),
})
const importSessionFields = {
  adapterId: adapterIdField,
  persistence: persistenceSchema,
  target: hubTargetLocationSchema.optional(),
  title: z.string().optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  agentPreset: z.string().optional(),
  config: launchConfigSchema.optional(),
  createdBy: z.string().optional(),
}
export const importSessionPayloadSchema = z.strictObject(importSessionFields)
export type HubImportSessionPayload = z.infer<typeof importSessionPayloadSchema>

const startSessionFields = {
  message: z.string().refine((text) => text.trim().length > 0, 'message must not be empty'),
  title: z.string().optional(),
  target: hubTargetLocationSchema.optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  agentPreset: z.string().optional(),
  createdBy: z.string().optional(),
}

const dshStartAgentPayloadSchema = z.strictObject({
  runtime: z.strictObject({ kind: z.literal('dsh') }),
  ...startSessionFields,
  /** dsh 会话的权限预设 id。 */
  mode: nonEmptyStringSchema.optional(),
})

const adapterStartAgentPayloadSchema = z.strictObject({
  runtime: z.strictObject({ kind: z.literal('adapter'), adapterId: nonEmptyStringSchema }),
  ...startSessionFields,
  fork: z.boolean().optional(),
  config: launchConfigSchema.optional(),
})

export const startAgentPayloadSchema = z.union([
  dshStartAgentPayloadSchema,
  adapterStartAgentPayloadSchema,
])
export type HubStartAgentPayload = z.infer<typeof startAgentPayloadSchema>

const checkoutActionSchema = z.strictObject({
  type: z.literal('setCheckoutArchived'),
  id: nonEmptyStringSchema,
  archived: z.boolean(),
  stopActivity: z.boolean().optional(),
})
const previewCheckoutArchiveActionSchema = z.strictObject({
  type: z.literal('previewCheckoutArchive'),
  id: nonEmptyStringSchema,
})
const renameCheckoutActionSchema = z.strictObject({
  type: z.literal('renameCheckout'),
  id: nonEmptyStringSchema,
  /** title 为 null 表示清除自定义标题，自动跟随首会话标题。 */
  title: z.string().nullable(),
})
const beginDraftSessionTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('new-checkout'), workspaceId: nonEmptyStringSchema }),
  z.strictObject({ kind: z.literal('existing-checkout'), checkoutId: nonEmptyStringSchema }),
])
export type BeginDraftSessionTarget = z.infer<typeof beginDraftSessionTargetSchema>
const beginDraftSessionActionSchema = z.strictObject({
  type: z.literal('beginDraftSession'),
  target: beginDraftSessionTargetSchema,
})
const setDraftRuntimeActionSchema = z.strictObject({
  type: z.literal('setDraftRuntime'),
  sessionId: nonEmptyStringSchema,
  runtime: sessionRuntimeTargetSchema,
})
const configureDraftActionSchema = z.strictObject({
  type: z.literal('configureDraft'),
  sessionId: nonEmptyStringSchema,
  model: nonEmptyStringSchema.optional(),
  reasoningEffort: nonEmptyStringSchema.optional(),
  mode: nonEmptyStringSchema.nullable().optional(),
  providerOptions: providerOptionsValueSchema.optional(),
})
const describeDraftCatalogActionSchema = z.strictObject({
  type: z.literal('describeDraftCatalog'),
  sessionId: nonEmptyStringSchema,
  model: nonEmptyStringSchema.optional(),
  reasoningEffort: nonEmptyStringSchema.optional(),
})
const setDraftCheckoutTitleActionSchema = z.strictObject({
  type: z.literal('setDraftCheckoutTitle'),
  sessionId: nonEmptyStringSchema,
  /** title 为 null 表示未设置自定义标题，自动跟随首会话标题。 */
  title: z.string().nullable(),
})
const draftPromptContentPartSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: z.string() }),
  z.strictObject({
    type: z.literal('image'),
    mediaType: nonEmptyStringSchema,
    data: z.string(),
    name: z.string().optional(),
  }),
  z.strictObject({ type: z.literal('file'), receiptId: nonEmptyStringSchema }),
])
export type HubDraftPromptContentPart = z.infer<typeof draftPromptContentPartSchema>
const submitDraftPromptActionSchema = z.strictObject({
  type: z.literal('submitDraftPrompt'),
  sessionId: nonEmptyStringSchema,
  requestId: nonEmptyStringSchema,
  mode: z.enum(['queue', 'steer']),
  content: z.array(draftPromptContentPartSchema),
  clientTimeZone: nonEmptyStringSchema.optional(),
})
const describeCatalogFields = {
  adapterId: adapterIdField,
  target: hubTargetLocationSchema.optional(),
  model: nonEmptyStringSchema.optional(),
  reasoningEffort: nonEmptyStringSchema.optional(),
  config: launchConfigSchema,
}
export const describeCatalogPayloadSchema = z.strictObject(describeCatalogFields)
export type HubDescribeCatalogPayload = z.infer<typeof describeCatalogPayloadSchema>
const describeCatalogActionSchema = z.strictObject({
  type: z.literal('describeCatalog'),
  ...describeCatalogFields,
})
const refreshAdaptersActionSchema = z.strictObject({
  type: z.literal('refreshAdapters'),
})

export const hubActionSchema = z.discriminatedUnion('type', [
  configureActionSchema,
  selectModelActionSchema,
  revertActionSchema,
  listSessionsActionSchema,
  z.strictObject({ type: z.literal('importSession'), ...importSessionFields }),
  checkoutActionSchema,
  previewCheckoutArchiveActionSchema,
  renameCheckoutActionSchema,
  beginDraftSessionActionSchema,
  setDraftRuntimeActionSchema,
  configureDraftActionSchema,
  describeDraftCatalogActionSchema,
  setDraftCheckoutTitleActionSchema,
  submitDraftPromptActionSchema,
  describeCatalogActionSchema,
  refreshAdaptersActionSchema,
])
export type HubAction = z.infer<typeof hubActionSchema>

export const hubErrorResponseSchema = z.strictObject({ error: z.string() })
export const hubNativeSessionsSchema = z.array(sessionSummarySchema)

export type {
  HarnessCapabilities,
  HarnessCatalog,
  HarnessConfigState,
  HarnessModel,
  HarnessMode,
  HarnessPersistence,
  HarnessSessionSummary,
  TimelineRecord,
  TimelineViewEntry,
  CheckoutRecord,
}
