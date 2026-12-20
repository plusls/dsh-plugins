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

export async function readCodexConfigDefaults(server: CodexAppServer, cwd: string): Promise<CodexConfigDefaults> {
  const raw = await server.request('config/read', { cwd })
  const record = asRecord(raw)
  if (record === undefined) throw new TypeError('Codex config/read returned a non-object response')
  const config = asRecord(record['config'])
  if (config === undefined) throw new TypeError('Codex config/read response has no config object')
  const rawModel = config['model']
  let model: string | undefined
  if (rawModel !== null && rawModel !== undefined) {
    if (typeof rawModel !== 'string' || rawModel.trim().length === 0) {
      throw new TypeError('Codex config/read config.model must be a non-empty string or null')
    }
    model = rawModel
  }
  const rawEffort = config['model_reasoning_effort']
  let reasoningEffort: string | undefined
  if (rawEffort !== null && rawEffort !== undefined) {
    if (typeof rawEffort !== 'string' || rawEffort.trim().length === 0) {
      throw new TypeError('Codex config/read config.model_reasoning_effort must be a non-empty string or null')
    }
    reasoningEffort = rawEffort
  }
  return { model, reasoningEffort }
}

/** 把配置里的默认模型补进 model/list 结果，避免自定义 provider 模型不在目录里时无法解析默认模型。 */
export function withConfiguredDefaultModel(rawModels: readonly unknown[], defaults: CodexConfigDefaults): unknown[] {
  const model = defaults.model
  if (model === undefined) return [...rawModels]
  const exists = rawModels.some(entry => {
    const record = asRecord(entry)
    return record !== undefined && record['id'] === model
  })
  if (exists) return [...rawModels]
  const configuredEffort = defaults.reasoningEffort ?? 'medium'
  const effortNames = (EFFORT_LEVELS as readonly string[]).includes(configuredEffort)
    ? [...EFFORT_LEVELS]
    : [...EFFORT_LEVELS, configuredEffort]
  const efforts = effortNames.map(reasoningEffort => ({ reasoningEffort, description: '' }))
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