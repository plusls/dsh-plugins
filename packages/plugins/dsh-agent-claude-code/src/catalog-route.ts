/** Claude Code 设置页与 Host 共用的模型目录查询路由与数据结构。 */

import { isEffortLevel, type EffortLevelName } from './catalog.ts'

export const CATALOG_ROUTE = '/api/agent-claude-code/catalog'
export const CATALOG_REQUEST_PATH = CATALOG_ROUTE.slice(1)

/** 设置页按草稿实例的连接参数查询 Claude Code 模型目录。 */
export interface ClaudeCatalogQuery {
  readonly executable: string | null
  readonly configDir: string | null
  readonly env: Readonly<Record<string, string>>
}

export interface ClaudeCatalogQueryModel {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly reasoningEfforts: readonly EffortLevelName[]
}

export interface ClaudeCatalogQueryResult {
  readonly models: readonly ClaudeCatalogQueryModel[]
  /** Claude Code default 别名解析出的具体模型；没有默认别名时为 null。 */
  readonly defaultModel: string | null
}
function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 校验 Host 返回的模型目录查询结果；不符合结构时返回 undefined。 */
export function parseCatalogQueryResult(value: unknown): ClaudeCatalogQueryResult | undefined {
  if (!isRecord(value) || !Array.isArray(value['models'])) return undefined
  const models: ClaudeCatalogQueryModel[] = []
  for (const raw of value['models']) {
    if (!isRecord(raw)) return undefined
    const id = raw['id']
    if (typeof id !== 'string' || id.length === 0) return undefined
    const name = raw['name']
    const description = raw['description']
    if (name !== undefined && typeof name !== 'string') return undefined
    if (description !== undefined && typeof description !== 'string') return undefined
    const rawEfforts = raw['reasoningEfforts']
    if (!Array.isArray(rawEfforts)) return undefined
    const reasoningEfforts: EffortLevelName[] = []
    for (const effort of rawEfforts) {
      if (typeof effort !== 'string' || !isEffortLevel(effort)) return undefined
      reasoningEfforts.push(effort)
    }
    models.push({
      id,
      ...(name === undefined ? {} : { name }),
      ...(description === undefined ? {} : { description }),
      reasoningEfforts,
    })
  }
  const defaultModel = value['defaultModel']
  if (defaultModel !== null && (typeof defaultModel !== 'string' || defaultModel.length === 0))
    return undefined
  return { models, defaultModel }
}
