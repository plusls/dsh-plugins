/** Claude Code 会话目录：模型、权限模式与 effort 归一化。 */

import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk'
import type { HarnessCatalog, HarnessMode, HarnessModel, HarnessReasoningEffort, ProviderOptionsSchema } from '@plusls/dsh-agent-hub'

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type EffortLevelName = (typeof EFFORT_LEVELS)[number]

export function isEffortLevel(value: string): value is EffortLevelName {
  return (EFFORT_LEVELS as readonly string[]).includes(value)
}

export const MODE_DEFINITIONS = [
  { id: 'default', name: 'Default', description: 'Claude Code 默认权限行为' },
  { id: 'acceptEdits', name: 'Accept edits', description: '自动接受编辑类操作' },
  { id: 'plan', name: 'Plan', description: '只规划，不执行' },
  { id: 'dontAsk', name: "Don't ask", description: '不询问，未预授权则拒绝' },
  { id: 'auto', name: 'Auto', description: '由 Claude Code 自动分类决定' },
] as const satisfies readonly { readonly id: PermissionMode; readonly name: string; readonly description: string }[]
export type ClaudeModeId = (typeof MODE_DEFINITIONS)[number]['id']

export function isModeId(value: string): value is ClaudeModeId {
  return MODE_DEFINITIONS.some(mode => mode.id === value)
}

export function modeCatalog(): HarnessMode[] {
  return MODE_DEFINITIONS.map(({ id, name, description }) => ({ id, name, description }))
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function parseModel(raw: unknown, index: number): HarnessModel {
  if (!isRecord(raw)) throw new TypeError(`Claude Code model ${index} is not an object`)
  const id = nonEmptyString(raw['value'])
  if (id === undefined) throw new TypeError(`Claude Code model ${index} has no usable value`)
  const name = nonEmptyString(raw['displayName'])
  const description = nonEmptyString(raw['description'])
  const rawEfforts = raw['supportedEffortLevels']
  const seen = new Set<string>()
  const reasoningEfforts: HarnessReasoningEffort[] = []
  if (Array.isArray(rawEfforts)) {
    for (const effort of rawEfforts) {
      if (typeof effort !== 'string' || !isEffortLevel(effort) || seen.has(effort)) continue
      seen.add(effort)
      reasoningEfforts.push({ id: effort })
    }
  }
  return {
    id,
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
    reasoningEfforts,
    defaultReasoningEffort: reasoningEfforts[0]?.id ?? null,
  }
}

/** 把 SDK initializationResult().models 归一成 Hub 模型目录，并校验重复 id。 */
export function buildModelCatalog(rawModels: unknown): HarnessModel[] {
  if (!Array.isArray(rawModels) || rawModels.length === 0) {
    throw new TypeError('Claude Code did not advertise any models')
  }
  const models = rawModels.map((raw, index) => parseModel(raw, index))
  const seen = new Set<string>()
  for (const model of models) {
    if (seen.has(model.id)) throw new TypeError('Claude Code advertised duplicate model ' + JSON.stringify(model.id))
    seen.add(model.id)
  }
  return models
}

/** Claude Code adapter 不支持 providerOptions，目录用空对象 schema 拒绝额外字段。 */
export const PROVIDER_OPTIONS_SCHEMA: ProviderOptionsSchema = {
  type: 'object',
  properties: {},
  additionalProperties: false,
}

export function sessionCatalog(rawModels: unknown, preferredEffort: EffortLevelName | null = null): HarnessCatalog {
  const models = buildModelCatalog(rawModels).map(model => {
    if (model.reasoningEfforts.length === 0) return model
    const preferred = preferredEffort !== null && model.reasoningEfforts.some(effort => effort.id === preferredEffort)
      ? preferredEffort
      : model.defaultReasoningEffort
    return { ...model, defaultReasoningEffort: preferred }
  })
  return { models, modes: modeCatalog(), providerOptionsSchema: PROVIDER_OPTIONS_SCHEMA }
}