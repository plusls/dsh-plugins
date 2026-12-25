/** Codex 设置页与 Host 共用的模型目录查询 schema；HTTP 请求与响应都在此边界用 zod 解析。 */

import { z } from 'zod'
import { ENV_KEY_PATTERN } from './instance-id.ts'

export const CATALOG_ROUTE = '/api/agent-codex/catalog'
export const CATALOG_REQUEST_PATH = CATALOG_ROUTE.slice(1)

const envKeySchema = z.string().regex(ENV_KEY_PATTERN)
const envSchema = z.record(envKeySchema, z.string())

const catalogQuerySchema = z
  .strictObject({
    /** null 表示自动发现本机 Codex。 */
    executable: z.string().trim().min(1).nullable(),
    /** null 表示沿用 Codex 默认配置目录。 */
    configDir: z.string().trim().min(1).nullable(),
    env: envSchema,
  })
  .superRefine((value, context) => {
    if (
      value.configDir !== null &&
      Object.keys(value.env).some((key) => key.toUpperCase() === 'CODEX_HOME')
    ) {
      context.addIssue({
        code: 'custom',
        path: ['configDir'],
        message: 'configDir conflicts with CODEX_HOME in env',
      })
    }
  })
export type CodexCatalogQuery = z.infer<typeof catalogQuerySchema>

export const codexCatalogQuerySchema = catalogQuerySchema

const catalogQueryModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  reasoningEfforts: z.array(z.string().min(1)),
  /** null 表示该模型没有可用默认推理档位。 */
  defaultReasoningEffort: z.string().min(1).nullable(),
})
export type CodexCatalogQueryModel = z.infer<typeof catalogQueryModelSchema>

const catalogQueryResultSchema = z.object({
  models: z.array(catalogQueryModelSchema),
  /** null 表示 Codex 配置与模型目录都未给出默认模型。 */
  defaultModel: z.string().min(1).nullable(),
})
export type CodexCatalogQueryResult = z.infer<typeof catalogQueryResultSchema>

export const catalogQueryErrorSchema = z.object({ error: z.string().min(1) })

/** 校验 Host 返回的模型目录查询结果；不符合 schema 时抛出 zod 错误。 */
export function parseCatalogQueryResult(value: unknown): CodexCatalogQueryResult {
  return catalogQueryResultSchema.parse(value)
}
