/** Codex app-server 的模型目录与配置默认值查询辅助。 */

import { EFFORT_LEVELS } from './catalog.ts'
import type { CodexAppServer } from './runtime.ts'
import { asRecord, isRecord } from './record.ts'

export interface CodexConfigDefaults {
  readonly model: string | undefined
  readonly reasoningEffort: string | undefined
}

async function requestAllModels(server: CodexAppServer): Promise<unknown[]> {
  const models: unknown[] = []
  let cursor: string | null = null
  const seen = new Set<string>()
  for (let page = 0; page < 50; page++) {
    const raw = await server.request('model/list', {
      limit: 100,
      includeHidden: false,
      ...(cursor === null ? {} : { cursor }),
    })
    const record = asRecord(raw)
    if (record === undefined) throw new TypeError('Codex model/list returned a non-object response')
    const data = record['data']
    if (!Array.isArray(data)) throw new TypeError('Codex model/list response has no data array')
    models.push(...data)
    const next = record['nextCursor']
    if (typeof next !== 'string' || next.length === 0) return models
    if (seen.has(next)) throw new Error('Codex model/list repeated a pagination cursor')
    seen.add(next)
    cursor = next
  }
  throw new Error('Codex model/list pagination exceeded the page limit')
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

export async function readCodexConfigDefaults(server: CodexAppServer, cwd: string): Promise<CodexConfigDefaults> {
  try {
    const raw = await server.request('config/read', { cwd })
    const record = asRecord(raw)
    const config = record === undefined ? undefined : asRecord(record['config'])
    return {
      model: nonEmptyString(config?.['model']),
      reasoningEffort: nonEmptyString(config?.['model_reasoning_effort']),
    }
  } catch {
    // 旧版或受限配置下 config/read 可能失败；后续按 model/list 的默认模型解析。
    return { model: undefined, reasoningEffort: undefined }
  }
}

/** 把配置里的默认模型补进 model/list 结果，避免自定义 provider 模型不在目录里时无法解析默认模型。 */
export function withConfiguredDefaultModel(rawModels: readonly unknown[], defaults: CodexConfigDefaults): unknown[] {
  const model = defaults.model
  if (model === undefined) return [...rawModels]
  const exists = rawModels.some(entry => {
    const record = asRecord(entry)
    return record !== undefined && (record['id'] === model || record['model'] === model)
  })
  if (exists) return [...rawModels]
  const efforts = EFFORT_LEVELS.map(reasoningEffort => ({ reasoningEffort }))
  const preferred = defaults.reasoningEffort
  const configuredEffort = preferred !== undefined && (EFFORT_LEVELS as readonly string[]).includes(preferred)
    ? preferred
    : 'medium'
  const hasDefault = rawModels.some(entry => isRecord(entry) && entry['isDefault'] === true)
  return [...rawModels, {
    id: model,
    model,
    displayName: model,
    description: '',
    supportedReasoningEfforts: efforts,
    defaultReasoningEffort: configuredEffort,
    hidden: false,
    isDefault: !hasDefault,
  }]
}

export async function queryCodexModels(server: CodexAppServer, cwd: string): Promise<{ readonly rawModels: unknown[]; readonly defaults: CodexConfigDefaults }> {
  const defaults = await readCodexConfigDefaults(server, cwd)
  const raw = await requestAllModels(server)
  return { rawModels: withConfiguredDefaultModel(raw, defaults), defaults }
}
