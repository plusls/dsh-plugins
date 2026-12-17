/** Hub 同源 HTTP 接口与浏览器响应的共享 schema。 */

import { z } from 'zod'
import {
  capabilitiesSchema,
  configChangesSchema,
  configStateSchema,
  launchConfigSchema,
  sessionCatalogSchema,
  persistenceSchema,
  sessionSummarySchema,
  statusSchema,
  type HarnessCapabilities,
  type HarnessCatalog,
  type HarnessConfigState,
  type HarnessModel,
  type HarnessMode,
  type HarnessConfigControl,
  type HarnessPersistence,
  type HarnessSessionSummary,
} from './adapter.ts'
import { nonEmptyStringSchema, positiveIntegerSchema } from './common.ts'
import { checkoutRecordSchema, dependencyRecordSchema, type CheckoutRecord } from './storage.ts'
import type { TimelineRecord, TimelineViewEntry } from './timeline.ts'

export const hubAdapterViewSchema = z.strictObject({
  id: nonEmptyStringSchema,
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

export const hubPendingCheckoutViewSchema = z.strictObject({
  sessionId: nonEmptyStringSchema,
  workspaceId: nonEmptyStringSchema,
  title: z.string().nullable(),
})
export type HubPendingCheckoutView = z.infer<typeof hubPendingCheckoutViewSchema>

export const hubActionOkSchema = z.strictObject({ ok: z.literal(true) })
export type HubActionOk = z.infer<typeof hubActionOkSchema>

export const hubCheckoutActivitySchema = z.strictObject({
  kind: nonEmptyStringSchema,
  items: z.array(z.strictObject({
    id: nonEmptyStringSchema,
    label: z.string().optional(),
  })),
})
export type HubCheckoutActivity = z.infer<typeof hubCheckoutActivitySchema>

export const hubCheckoutArchivePreviewSchema = z.strictObject({
  checkoutId: nonEmptyStringSchema,
  sessionIds: z.array(nonEmptyStringSchema),
  active: z.array(z.strictObject({
    sessionId: nonEmptyStringSchema,
    activities: z.array(hubCheckoutActivitySchema),
  })),
})
export type HubCheckoutArchivePreview = z.infer<typeof hubCheckoutArchivePreviewSchema>

export const hubAgentSummarySchema = z.strictObject({
  sessionId: nonEmptyStringSchema,
  adapterId: nonEmptyStringSchema,
  checkoutId: nonEmptyStringSchema,
  status: z.enum(['idle', 'running']),
  model: z.string().optional(),
  cwd: z.string().optional(),
  createdBy: z.string().optional(),
})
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
  agents: z.array(hubAgentSummarySchema),
  sessionAdapters: z.array(hubSessionAdapterSchema),
  relations: z.strictObject({
    births: z.array(hubBirthViewSchema),
    dependencies: z.array(dependencyRecordSchema),
  }),
  checkouts: z.array(hubCheckoutViewSchema),
  workspaces: z.array(hubWorkspaceViewSchema),
  pendingCheckouts: z.array(hubPendingCheckoutViewSchema).default([]),
})
export type HubState = z.infer<typeof hubStateSchema>

export const hubSessionStateSchema = z.strictObject({
  sessionId: nonEmptyStringSchema,
  adapterId: nonEmptyStringSchema,
  checkoutId: nonEmptyStringSchema.optional(),
  status: z.enum(['idle', 'running', 'cold']),
  selection: z.strictObject({
    model: nonEmptyStringSchema,
    reasoningEffort: nonEmptyStringSchema.optional(),
  }),
  config: configStateSchema,
  catalog: sessionCatalogSchema.optional(),
  capabilities: capabilitiesSchema,
  revertableMessageIds: z.array(nonEmptyStringSchema),
})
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
  checkoutId: nonEmptyStringSchema.optional(),
  cwd: nonEmptyStringSchema.optional(),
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
  adapterId: adapterIdField,
  message: z.string().refine(text => text.trim().length > 0, 'message must not be empty'),
  title: z.string().optional(),
  fork: z.boolean().optional(),
  checkoutId: nonEmptyStringSchema.optional(),
  cwd: nonEmptyStringSchema.optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  agentPreset: z.string().optional(),
  createdBy: z.string().optional(),
  config: launchConfigSchema.optional(),
}
export const startAgentPayloadSchema = z.strictObject(startSessionFields)
export type HubStartAgentPayload = z.infer<typeof startAgentPayloadSchema>

const blankRuntimeFields = {
  adapterId: adapterIdField,
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  agentPreset: z.string().optional(),
  config: launchConfigSchema.optional(),
}
const blankRuntimeTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('native') }),
  z.strictObject({ kind: z.literal('hub'), ...blankRuntimeFields }),
])
export const replaceBlankRuntimePayloadSchema = z.strictObject({
  sessionId: nonEmptyStringSchema,
  runtime: blankRuntimeTargetSchema,
})
export type HubReplaceBlankRuntimePayload = z.infer<typeof replaceBlankRuntimePayloadSchema>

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
  title: z.string().nullable(),
})
const createCheckoutSessionActionSchema = z.strictObject({
  type: z.literal('createCheckoutSession'),
  checkoutId: nonEmptyStringSchema,
})
const beginPendingCheckoutActionSchema = z.strictObject({
  type: z.literal('beginPendingCheckout'),
  workspaceId: nonEmptyStringSchema,
})
const finalizePendingCheckoutActionSchema = z.strictObject({
  type: z.literal('finalizePendingCheckout'),
  sessionId: nonEmptyStringSchema,
  title: z.string().nullable(),
})
const registerCheckoutFields = {
  path: nonEmptyStringSchema,
  title: z.string().nullable().optional(),
  workspaceId: nonEmptyStringSchema.optional(),
  kind: z.enum(['local', 'worktree']).optional(),
}
export const registerCheckoutPayloadSchema = z.strictObject(registerCheckoutFields)
export type HubRegisterCheckoutPayload = z.infer<typeof registerCheckoutPayloadSchema>
const registerCheckoutActionSchema = z.strictObject({
  type: z.literal('registerCheckout'),
  ...registerCheckoutFields,
})
const describeCatalogFields = {
  adapterId: adapterIdField,
  checkoutId: nonEmptyStringSchema.optional(),
  cwd: nonEmptyStringSchema.optional(),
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
  z.strictObject({
    type: z.literal('replaceBlankRuntime'),
    sessionId: nonEmptyStringSchema,
    runtime: blankRuntimeTargetSchema,
  }),
  checkoutActionSchema,
  previewCheckoutArchiveActionSchema,
  renameCheckoutActionSchema,
  createCheckoutSessionActionSchema,
  beginPendingCheckoutActionSchema,
  finalizePendingCheckoutActionSchema,
  registerCheckoutActionSchema,
  describeCatalogActionSchema,
  refreshAdaptersActionSchema,
])

export const hubErrorResponseSchema = z.strictObject({ error: z.string() })
export const hubNativeSessionsSchema = z.array(sessionSummarySchema)

export type {
  HarnessCapabilities,
  HarnessCatalog,
  HarnessConfigState,
  HarnessModel,
  HarnessMode,
  HarnessConfigControl,
  HarnessPersistence,
  HarnessSessionSummary,
  TimelineRecord,
  TimelineViewEntry,
  CheckoutRecord,
}
