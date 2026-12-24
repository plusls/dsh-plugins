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

/** 成员记录只在父级为 Agent 时存在；没有记录的会话直属 Workspace。 */
export const sessionGroupMemberSchema = z.strictObject({
  parentSessionId: nonEmptyStringSchema,
})
export type SessionGroupMemberRecord = z.infer<typeof sessionGroupMemberSchema>

/** 一次归档级联中，某个父会话伴随归档的直接子会话。没有子会话时不写行。 */
export const sessionArchiveBatchSchema = z.strictObject({
  childSessionIds: z.array(nonEmptyStringSchema).min(1),
})
export type SessionArchiveBatchRecord = z.infer<typeof sessionArchiveBatchSchema>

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

/** adapter 会话自己的身份与创建来源；原生 DSH 会话不在此表。 */
export const adapterSessionRecordSchema = z.strictObject({
  adapterType: nonEmptyStringSchema,
  adapterId: nonEmptyStringSchema,
  origin: sessionOriginSchema,
  createdAt: timestampSchema,
})
export type AdapterSessionRecord = z.infer<typeof adapterSessionRecordSchema>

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
