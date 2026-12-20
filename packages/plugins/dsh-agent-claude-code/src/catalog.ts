/** Claude Code 会话目录：模型、权限模式与 effort 归一化。 */

import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk'
import type {
  HarnessCatalog,
  HarnessMode,
  HarnessModel,
  HarnessReasoningEffort,
  ProviderOptionsSchema,
} from '@plusls/dsh-agent-hub'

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
] as const satisfies readonly {
  readonly id: PermissionMode
  readonly name: string
  readonly description: string
}[]
export type ClaudeModeId = (typeof MODE_DEFINITIONS)[number]['id']

export function isModeId(value: string): value is ClaudeModeId {
  return MODE_DEFINITIONS.some((mode) => mode.id === value)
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

/** SDK 模型条目中 adapter 内部保留的字段；default 别名在构造 Hub 目录时过滤。 */
export interface ClaudeModel {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly reasoningEfforts: readonly EffortLevelName[]
  readonly resolvedModel?: string
}

export interface ClaudeModelCatalog {
  /** 具体模型列表，不包含 Claude Code 的 default 别名。 */
  readonly models: readonly ClaudeModel[]
  /** default 别名解析出的具体模型 id；无法解析时为 undefined。 */
  readonly defaultModelId: string | undefined
  /** resolvedModel 与 default 别名到具体模型 id 的映射。 */
  readonly resolvedModelAliases: ReadonlyMap<string, string>
}

function parseModel(raw: unknown, index: number): ClaudeModel {
  if (!isRecord(raw)) throw new TypeError(`Claude Code model ${index} is not an object`)
  const id = nonEmptyString(raw['value'])
  if (id === undefined) throw new TypeError(`Claude Code model ${index} has no usable value`)
  const name = nonEmptyString(raw['displayName'])
  const description = nonEmptyString(raw['description'])
  const resolvedModel = nonEmptyString(raw['resolvedModel'])
  const rawEfforts = raw['supportedEffortLevels']
  const seen = new Set<string>()
  const efforts: EffortLevelName[] = []
  if (Array.isArray(rawEfforts)) {
    for (const effort of rawEfforts) {
      if (typeof effort !== 'string' || !isEffortLevel(effort) || seen.has(effort)) continue
      seen.add(effort)
      efforts.push(effort)
    }
  }
  return {
    id,
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
    reasoningEfforts: efforts,
    ...(resolvedModel === undefined ? {} : { resolvedModel }),
  }
}

/** 把 SDK initializationResult().models 归一成内部模型目录，并把 default 别名解析为具体模型。 */
export function parseModelCatalog(rawModels: unknown): ClaudeModelCatalog {
  if (!Array.isArray(rawModels) || rawModels.length === 0) {
    throw new TypeError('Claude Code did not advertise any models')
  }
  const parsed = rawModels.map((raw, index) => parseModel(raw, index))
  const seen = new Set<string>()
  for (const model of parsed) {
    if (seen.has(model.id))
      throw new TypeError('Claude Code advertised duplicate model ' + JSON.stringify(model.id))
    seen.add(model.id)
  }
  const models = parsed.filter((model) => model.id !== 'default')
  const defaultEntry = parsed.find((model) => model.id === 'default')
  const resolvedModelAliases = new Map<string, string>()
  for (const model of models) {
    if (model.resolvedModel === undefined || model.resolvedModel === model.id) continue
    if (!resolvedModelAliases.has(model.resolvedModel))
      resolvedModelAliases.set(model.resolvedModel, model.id)
  }
  let defaultModelId: string | undefined
  if (defaultEntry !== undefined) {
    const resolved = defaultEntry.resolvedModel
    if (resolved !== undefined) {
      defaultModelId = models.some((model) => model.id === resolved)
        ? resolved
        : (resolvedModelAliases.get(resolved) ?? resolved)
    }
  }
  if (defaultModelId !== undefined) resolvedModelAliases.set('default', defaultModelId)
  return { models, defaultModelId, resolvedModelAliases }
}

/** 把具体模型 id、resolvedModel 或 default 别名解析成具体模型 id；未知显式 id 返回 undefined。 */
export function resolveClaudeModelId(
  catalog: ClaudeModelCatalog,
  modelId: string,
): string | undefined {
  if (catalog.models.some((model) => model.id === modelId)) return modelId
  return catalog.resolvedModelAliases.get(modelId)
}

/** 解析调用方请求的模型 id：别名映射为具体模型，目录外模型保留原 id。 */
export function resolveRequestedModel(catalog: ClaudeModelCatalog, requested: string): string {
  const resolved = resolveClaudeModelId(catalog, requested)
  if (resolved !== undefined) return resolved
  if (requested === 'default')
    throw new TypeError('Claude Code default model alias has no resolved concrete model')
  return requested
}

/** 把不在目录中的显式模型补进目录；能从 resolvedModel 找到模板时复制其元数据，否则按标准档位处理。 */
export function withExplicitModel(
  catalog: ClaudeModelCatalog,
  modelId: string,
): ClaudeModelCatalog {
  if (modelId === 'default')
    throw new TypeError('Claude Code default alias must resolve to a concrete model')
  if (catalog.models.some((model) => model.id === modelId)) return catalog
  const aliasId = catalog.resolvedModelAliases.get(modelId)
  const template =
    aliasId === undefined ? undefined : catalog.models.find((model) => model.id === aliasId)
  const model: ClaudeModel =
    template === undefined
      ? { id: modelId, reasoningEfforts: [...EFFORT_LEVELS] }
      : { ...template, id: modelId }
  return { ...catalog, models: [...catalog.models, model] }
}

/** 原生模型切换对应的具体模型 id：优先请求别名，再按 to_model 匹配，最后保留显式模型 id。 */
export function modelIdForSwitch(
  catalog: ClaudeModelCatalog,
  requestedModel: string | null,
  toModel: string,
): string {
  if (requestedModel === null) {
    return catalog.defaultModelId ?? resolveClaudeModelId(catalog, toModel) ?? toModel
  }
  return (
    resolveClaudeModelId(catalog, requestedModel) ??
    resolveClaudeModelId(catalog, toModel) ??
    requestedModel
  )
}

/** 实例配置中的默认模型与各模型默认档位。 */
export interface ModelDefaultOptions {
  readonly defaultModel: string
  readonly defaultReasoningEfforts: Readonly<Record<string, EffortLevelName>>
}

export interface ReasoningDefaults extends ModelDefaultOptions {}

function resolveConfiguredDefaultModel(catalog: ClaudeModelCatalog, configured: string): string {
  const trimmed = configured.trim()
  if (trimmed.length === 0) throw new TypeError('Claude Code instance requires a default model')
  if (trimmed === 'default') {
    if (catalog.defaultModelId === undefined) {
      throw new TypeError('Claude Code default model alias has no resolved concrete model')
    }
    return catalog.defaultModelId
  }
  return resolveClaudeModelId(catalog, trimmed) ?? trimmed
}

/** 归一实例默认配置：解析默认模型别名，并把旧配置里挂在 default 或旧别名上的覆盖搬到具体模型上。 */
export function prepareModelCatalog(
  catalog: ClaudeModelCatalog,
  options: ModelDefaultOptions,
): { readonly catalog: ClaudeModelCatalog; readonly defaults: ReasoningDefaults } {
  const defaultModel = resolveConfiguredDefaultModel(catalog, options.defaultModel)
  let prepared = withExplicitModel(catalog, defaultModel)
  const efforts = { ...options.defaultReasoningEfforts }
  const raw = options.defaultModel.trim()
  if (raw !== defaultModel && efforts[raw] !== undefined) {
    if (efforts[defaultModel] === undefined) efforts[defaultModel] = efforts[raw]
    delete efforts[raw]
  }
  if (defaultModel !== 'default' && efforts['default'] !== undefined) {
    if (efforts[defaultModel] === undefined) efforts[defaultModel] = efforts['default']
    delete efforts['default']
  }
  return { catalog: prepared, defaults: { defaultModel, defaultReasoningEfforts: efforts } }
}

/** 计算模型在 Hub 目录中的具体默认档位；有档位但缺少默认值时直接报错而不是静默回退。 */
export function defaultReasoningEffortOf(
  defaults: ReasoningDefaults,
  model: ClaudeModel,
): EffortLevelName | null {
  if (model.reasoningEfforts.length === 0) return null
  const override = defaults.defaultReasoningEfforts[model.id]
  if (override !== undefined) {
    if (!model.reasoningEfforts.includes(override)) {
      throw new TypeError(
        'Claude Code model ' +
          JSON.stringify(model.id) +
          ' does not support default reasoning effort ' +
          JSON.stringify(override),
      )
    }
    return override
  }
  if (model.id === defaults.defaultModel) {
    throw new TypeError(
      'Claude Code default model ' +
        JSON.stringify(model.id) +
        ' requires a default reasoning effort',
    )
  }
  const inherited = defaults.defaultReasoningEfforts[defaults.defaultModel]
  if (inherited !== undefined && model.reasoningEfforts.includes(inherited)) return inherited
  return model.reasoningEfforts[0]!
}

function hubModelOf(defaults: ReasoningDefaults, model: ClaudeModel): HarnessModel {
  const reasoningEfforts: HarnessReasoningEffort[] = model.reasoningEfforts.map((id) => ({ id }))
  const defaultReasoningEffort = defaultReasoningEffortOf(defaults, model)
  return {
    id: model.id,
    ...(model.name === undefined ? {} : { name: model.name }),
    ...(model.description === undefined ? {} : { description: model.description }),
    reasoningEfforts,
    defaultReasoningEffort,
  }
}

/** Claude Code adapter 不支持 providerOptions，目录用空对象 schema 拒绝额外字段。 */
export const PROVIDER_OPTIONS_SCHEMA: ProviderOptionsSchema = {
  type: 'object',
  properties: {},
  additionalProperties: false,
}

export function catalogFromModels(models: HarnessModel[]): HarnessCatalog {
  return { models, modes: modeCatalog(), providerOptionsSchema: PROVIDER_OPTIONS_SCHEMA }
}

/** 由内部模型目录与实例默认值生成 Hub 可用的完整目录。 */
export function buildHubCatalog(
  catalog: ClaudeModelCatalog,
  defaults: ReasoningDefaults,
): HarnessCatalog {
  const models = catalog.models.map((model) => hubModelOf(defaults, model))
  return catalogFromModels(models)
}
