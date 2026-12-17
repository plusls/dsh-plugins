/** Hub 自有 SQLite domain 的记录 schema。 */

import { z } from 'zod'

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
  workspaceId: z.string().optional(),
  path: z.string(),
  kind: z.enum(['local', 'worktree']),
  archived: z.boolean(),
  createdAt: z.number(),
} as const

/** title 为 null 表示跟随首个创建 Session 的标题；空字符串是合法显式标题。 */
export const checkoutRecordSchema = z.strictObject({
  ...checkoutRecordFields,
  title: z.string().nullable(),
})
export type CheckoutRecord = z.infer<typeof checkoutRecordSchema>

/** v4 存储记录仍可能带旧的 worktree 分支副本；读取时忽略，v5 迁移把新结构写回磁盘。 */
const legacyBranchCheckoutRecordSchema = z.strictObject({
  ...checkoutRecordFields,
  branch: z.string().optional(),
  baseBranch: z.string().optional(),
  title: z.string().nullable(),
})

/** SQLite domain 存储 schema 兼容读取 v4 记录；迁移完成后只写 v5 结构。 */
export const storedCheckoutRecordSchema: z.ZodType<CheckoutRecord> = z.union([
  checkoutRecordSchema,
  legacyBranchCheckoutRecordSchema.transform((record): CheckoutRecord => ({
    id: record.id,
    ...record.workspaceId === undefined ? {} : { workspaceId: record.workspaceId },
    path: record.path,
    kind: record.kind,
    archived: record.archived,
    createdAt: record.createdAt,
    title: record.title,
  })),
])

export const checkoutSessionRecordSchema = z.strictObject({
  checkoutId: z.string(),
  createdAt: z.number(),
})
export type CheckoutSessionRecord = z.infer<typeof checkoutSessionRecordSchema>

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
