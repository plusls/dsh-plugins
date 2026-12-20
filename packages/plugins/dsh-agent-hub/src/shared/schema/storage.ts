/** Hub 自有 SQLite domain 的记录 schema。 */

import { z } from 'zod'
import {
  jsonValueSchema,
  nonEmptyStringSchema,
  nonNullJsonValueSchema,
  positiveIntegerSchema,
  timestampSchema,
} from './common.ts'
import { providerOptionsValueSchema } from './adapter.ts'

export const birthRecordSchema = z.strictObject({
  creatorSessionId: z.string(),
  createdAt: z.number(),
})
export type BirthRecord = z.infer<typeof birthRecordSchema>

export const dependencyRecordSchema = z.strictObject({
  parentSessionId: z.string(),
  childSessionId: z.string(),
  createdAt: z.number(),
})
export type DependencyRecord = z.infer<typeof dependencyRecordSchema>

const checkoutRecordFields = {
  id: z.string(),
  workspaceId: nonEmptyStringSchema,
  path: z.string(),
  kind: z.enum(['local', 'worktree']),
  archived: z.boolean(),
  createdAt: z.number(),
} as const

/** title 为 null 表示未自定义标题，自动跟随首会话标题；firstSessionId 是创建时绑定的首成员，永久不变。 */
export const checkoutRecordSchema = z.strictObject({
  ...checkoutRecordFields,
  title: nonEmptyStringSchema.nullable(),
  firstSessionId: nonEmptyStringSchema,
})
export type CheckoutRecord = z.infer<typeof checkoutRecordSchema>

/** 存储兼容读取 v7 记录：旧记录没有 firstSessionId，由 v8 迁移为非空组补齐。 */
export interface StoredCheckoutRecord extends Omit<CheckoutRecord, 'firstSessionId'> {
  readonly firstSessionId?: string | undefined
}

const rawCheckoutRecordSchema = z.strictObject({
  ...checkoutRecordFields,
  title: z.string().nullable(),
  firstSessionId: nonEmptyStringSchema.optional(),
})

/** 旧版 SQLite 记录可能把空标题存成空字符串；读取时统一视为未自定义标题。 */
function normalizeStoredCheckoutRecord(
  record: z.infer<typeof rawCheckoutRecordSchema>,
): StoredCheckoutRecord {
  const title = record.title === null || record.title.trim().length === 0 ? null : record.title
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    path: record.path,
    kind: record.kind,
    archived: record.archived,
    createdAt: record.createdAt,
    title,
    ...(record.firstSessionId === undefined ? {} : { firstSessionId: record.firstSessionId }),
  }
}

/** SQLite domain 存储 schema 兼容读取 v7 记录；迁移完成后只写当前结构。 */
export const storedCheckoutRecordSchema: z.ZodType<StoredCheckoutRecord> =
  rawCheckoutRecordSchema.transform(normalizeStoredCheckoutRecord)

/** Checkout 归档时连带归档的成员 Session 批次；取消归档只恢复这一批。 */
export const checkoutArchiveBatchSchema = z.strictObject({
  sessionIds: z.array(z.string()),
  archivedAt: z.number(),
})
export type CheckoutArchiveBatch = z.infer<typeof checkoutArchiveBatchSchema>

export const migrationRecordSchema = z.strictObject({
  appliedAt: z.number(),
})
export type MigrationRecord = z.infer<typeof migrationRecordSchema>

/** Session 的创建来源；import 的 from 内容由 adapter 解释，Hub 只保管。 */
export const sessionOriginSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('new') }),
  z.strictObject({ kind: z.literal('fork'), parentSessionId: nonEmptyStringSchema }),
  z.strictObject({
    kind: z.literal('revert'),
    parentSessionId: nonEmptyStringSchema,
    token: jsonValueSchema,
  }),
  z.strictObject({
    kind: z.literal('import'),
    from: z.strictObject({
      adapter_import_protocol_version: positiveIntegerSchema,
      data: jsonValueSchema,
    }),
  }),
])
export type SessionOrigin = z.infer<typeof sessionOriginSchema>

/** 首个字段组适用于普通 DSH Session 的 Checkout 归属；后三个 adapter 字段为 null 表示非 adapter Session。 */
const nativeStoredSessionRecordSchema = z.strictObject({
  checkout_id: nonEmptyStringSchema,
  created_at: timestampSchema,
  adapter_type: z.null(),
  adapter_id: z.null(),
  origin: z.null(),
})

const adapterStoredSessionRecordSchema = z.strictObject({
  checkout_id: nonEmptyStringSchema,
  created_at: timestampSchema,
  adapter_type: nonEmptyStringSchema,
  adapter_id: nonEmptyStringSchema,
  origin: sessionOriginSchema,
})

/** 表 key 是 sessionId；created_at 是 Session 自身创建时间（Unix 毫秒），不是绑定时间。 */
export const storedSessionRecordSchema = z.union([
  nativeStoredSessionRecordSchema,
  adapterStoredSessionRecordSchema,
])
export type StoredSessionRecord = z.infer<typeof storedSessionRecordSchema>

/** adapter Session 的配置：permission_mode 为 null 表示没有模式概念，或尚未由 adapter 解析出具体模式（新建后未打开、旧记录）。 */
export const storedSessionAdapterConfigSchema = z.strictObject({
  permission_mode: nonEmptyStringSchema.nullable(),
  options_json: providerOptionsValueSchema,
})
export type StoredSessionAdapterConfig = z.infer<typeof storedSessionAdapterConfigSchema>

export interface SessionAdapterConfig {
  /** 有模式概念时保存具体模式 id；null 表示没有模式概念，或尚未由 adapter 解析出具体模式（新建后未打开、旧记录）。 */
  readonly mode: string | null
  readonly providerOptions: z.infer<typeof providerOptionsValueSchema>
}

/** adapter 原生会话恢复句柄：data_json 结构由 adapter 自行解释。 */
export const storedSessionAdapterResumeHandleSchema = z.strictObject({
  adapter_resume_protocol_version: positiveIntegerSchema,
  data_json: jsonValueSchema,
})
export type StoredSessionAdapterResumeHandle = z.infer<
  typeof storedSessionAdapterResumeHandleSchema
>

/** 会话恢复点：restoreToken 由 adapter 解释，只保存可恢复消息的身份对应关系。 */
export const sessionRevertPointSchema = z.strictObject({
  sessionId: nonEmptyStringSchema,
  messageId: nonEmptyStringSchema,
  restoreToken: nonNullJsonValueSchema,
})
export type SessionRevertPoint = z.infer<typeof sessionRevertPointSchema>
