/** Codex 会话目录：模型、权限模式与 effort 归一化。 */

import type { HarnessCatalog, HarnessMode, HarnessModel, HarnessReasoningEffort, ProviderOptionsSchema } from '@plusls/dsh-agent-hub'

export const EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const
export type EffortLevelName = (typeof EFFORT_LEVELS)[number]

export function isEffortLevel(value: string): value is EffortLevelName {
  return (EFFORT_LEVELS as readonly string[]).includes(value)
}

export type CodexApprovalPolicy = 'on-request' | 'never'
export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type CodexCollaborationMode = 'default' | 'plan'

export interface CodexModeDefinition {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly approvalPolicy: CodexApprovalPolicy
  readonly sandbox: CodexSandboxMode
  readonly collaborationMode: CodexCollaborationMode
}

export const MODE_DEFINITIONS = [
  {
    id: 'default',
    name: 'Default',
    description: 'Codex 默认权限：workspace-write 沙箱，按需询问审批',
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    collaborationMode: 'default',
  },
  {
    id: 'read-only',
    name: 'Read only',
    description: '只读沙箱，按需询问审批',
    approvalPolicy: 'on-request',
    sandbox: 'read-only',
    collaborationMode: 'default',
  },
  {
    id: 'full-access',
    name: 'Full access',
    description: 'danger-full-access 沙箱，不询问审批',
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
    collaborationMode: 'default',
  },
  {
    id: 'plan',
    name: 'Plan',
    description: '计划模式，只规划不执行',
    approvalPolicy: 'on-request',
    sandbox: 'read-only',
    collaborationMode: 'plan',
  },
] as const satisfies readonly CodexModeDefinition[]
export type CodexModeId = (typeof MODE_DEFINITIONS)[number]['id']

export function isModeId(value: string): value is CodexModeId {
  return MODE_DEFINITIONS.some(mode => mode.id === value)
}

export function modeCatalog(): HarnessMode[] {
  return MODE_DEFINITIONS.map(({ id, name, description }) => ({ id, name, description }))
}

export function modeDefinitionOf(id: CodexModeId): CodexModeDefinition {
  const mode = MODE_DEFINITIONS.find(candidate => candidate.id === id)
  if (mode === undefined) throw new TypeError('unknown Codex mode ' + JSON.stringify(id))
  return mode
}

export type CodexSandboxPolicy =
  | { readonly type: 'readOnly'; readonly networkAccess: boolean }
  | { readonly type: 'dangerFullAccess' }
  | {
    readonly type: 'workspaceWrite'
    readonly writableRoots: readonly string[]
    readonly networkAccess: boolean
    readonly excludeTmpdirEnvVar: boolean
    readonly excludeSlashTmp: boolean
  }

export function sandboxPolicyFor(mode: CodexModeDefinition): CodexSandboxPolicy {
  switch (mode.sandbox) {
    case 'read-only':
      return { type: 'readOnly', networkAccess: false }
    case 'workspace-write':
      return {
        type: 'workspaceWrite',
        writableRoots: [],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      }
    case 'danger-full-access':
      return { type: 'dangerFullAccess' }
    default: {
      const unreachable: never = mode.sandbox
      throw new TypeError('unknown Codex sandbox mode ' + String(unreachable))
    }
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

/** Codex app-server 返回的模型条目；支持档位以字符串保存，目录外模型用标准档位补齐。 */
export interface CodexModel {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly reasoningEfforts: readonly string[]
  readonly defaultReasoningEffort?: string
}

export interface CodexModelCatalog {
  /** 具体模型列表。 */
  readonly models: readonly CodexModel[]
  /** 配置文件或默认模型给出的具体模型 id；用于解析 default 别名。 */
  readonly defaultModelId: string | undefined
}

function parseEfforts(raw: unknown, modelId: string): string[] {
  if (!Array.isArray(raw)) {
    throw new TypeError('Codex model ' + JSON.stringify(modelId) + ' supportedReasoningEfforts must be an array')
  }
  const seen = new Set<string>()
  const efforts: string[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) {
      throw new TypeError('Codex model ' + JSON.stringify(modelId) + ' reasoning effort option must be an object')
    }
    const effort = nonEmptyString(entry['reasoningEffort'])
    if (effort === undefined) {
      throw new TypeError('Codex model ' + JSON.stringify(modelId) + ' has an effort option without reasoningEffort')
    }
    if (entry['description'] !== undefined && typeof entry['description'] !== 'string') {
      throw new TypeError('Codex model ' + JSON.stringify(modelId) + ' effort description must be a string')
    }
    if (seen.has(effort)) {
      throw new TypeError('Codex model ' + JSON.stringify(modelId) + ' repeats reasoning effort ' + JSON.stringify(effort))
    }
    seen.add(effort)
    efforts.push(effort)
  }
  return efforts
}

function parseModel(raw: unknown, index: number): { readonly model: CodexModel; readonly hidden: boolean; readonly isDefault: boolean } {
  if (!isRecord(raw)) throw new TypeError('Codex model ' + String(index) + ' is not an object')
  const id = nonEmptyString(raw['id'])
  if (id === undefined) throw new TypeError('Codex model ' + String(index) + ' has no usable id')
  const name = nonEmptyString(raw['displayName'])
  if (name === undefined) throw new TypeError('Codex model ' + JSON.stringify(id) + ' has no displayName')
  const description = raw['description']
  if (typeof description !== 'string') {
    throw new TypeError('Codex model ' + JSON.stringify(id) + ' description must be a string')
  }
  const reasoningEfforts = parseEfforts(raw['supportedReasoningEfforts'], id)
  const defaultEffortRaw = raw['defaultReasoningEffort']
  if (typeof defaultEffortRaw !== 'string' || defaultEffortRaw.trim().length === 0) {
    throw new TypeError('Codex model ' + JSON.stringify(id) + ' has no defaultReasoningEffort')
  }
  let defaultReasoningEffort: string | undefined
  if (reasoningEfforts.length > 0) {
    if (!reasoningEfforts.includes(defaultEffortRaw)) {
      throw new TypeError('Codex model ' + JSON.stringify(id) + ' default reasoning effort is not supported')
    }
    defaultReasoningEffort = defaultEffortRaw
  }
  if (raw['hidden'] !== undefined && typeof raw['hidden'] !== 'boolean') {
    throw new TypeError('Codex model ' + JSON.stringify(id) + ' hidden must be a boolean')
  }
  if (raw['isDefault'] !== undefined && typeof raw['isDefault'] !== 'boolean') {
    throw new TypeError('Codex model ' + JSON.stringify(id) + ' isDefault must be a boolean')
  }
  return {
    model: {
      id,
      name,
      description,
      reasoningEfforts,
      ...(defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort }),
    },
    hidden: raw['hidden'] === true,
    isDefault: raw['isDefault'] === true,
  }
}

/** 把 model/list 的原始响应归一成内部模型目录。 */
export function parseModelCatalog(rawModels: unknown, defaultModelId?: string): CodexModelCatalog {
  if (!Array.isArray(rawModels)) {
    throw new TypeError('Codex did not advertise a model list')
  }
  const parsed: CodexModel[] = []
  const seen = new Set<string>()
  let catalogDefault: string | undefined
  for (const [index, raw] of rawModels.entries()) {
    const entry = parseModel(raw, index)
    if (seen.has(entry.model.id)) throw new TypeError('Codex advertised duplicate model ' + JSON.stringify(entry.model.id))
    seen.add(entry.model.id)
    if (catalogDefault === undefined && entry.isDefault) catalogDefault = entry.model.id
    if (!entry.hidden) parsed.push(entry.model)
  }
  if (parsed.length === 0) throw new TypeError('Codex did not advertise any usable models')
  const resolvedDefault = nonEmptyString(defaultModelId) ?? catalogDefault
  return { models: parsed, defaultModelId: resolvedDefault }
}

export function resolveCodexModelId(catalog: CodexModelCatalog, modelId: string): string | undefined {
  if (modelId === 'default') return catalog.defaultModelId
  return catalog.models.some(model => model.id === modelId) ? modelId : undefined
}

/** 解析调用方请求的模型 id：目录内直接返回，目录外保留原 id 以便显式补进目录。 */
export function resolveRequestedModel(catalog: CodexModelCatalog, requested: string): string {
  const resolved = resolveCodexModelId(catalog, requested)
  if (resolved !== undefined) return resolved
  if (requested === 'default') throw new TypeError('Codex default model alias has no resolved concrete model')
  return requested
}

/** 把不在目录中的显式模型补进目录；目录外模型使用标准档位。 */
export function withExplicitModel(catalog: CodexModelCatalog, modelId: string): CodexModelCatalog {
  if (modelId === 'default') throw new TypeError('Codex default alias must resolve to a concrete model')
  if (catalog.models.some(model => model.id === modelId)) return catalog
  return {
    ...catalog,
    models: [...catalog.models, { id: modelId, reasoningEfforts: [...EFFORT_LEVELS] }],
  }
}

/** 实例配置中的默认模型与各模型默认档位。 */
export interface ModelDefaultOptions {
  readonly defaultModel: string
  readonly defaultReasoningEfforts: Readonly<Record<string, EffortLevelName>>
}

export interface ReasoningDefaults extends ModelDefaultOptions {}

function resolveConfiguredDefaultModel(catalog: CodexModelCatalog, configured: string): string {
  const trimmed = configured.trim()
  if (trimmed.length === 0) throw new TypeError('Codex instance requires a default model')
  if (trimmed === 'default') {
    if (catalog.defaultModelId === undefined) {
      throw new TypeError('Codex default model alias has no resolved concrete model')
    }
    return catalog.defaultModelId
  }
  return resolveCodexModelId(catalog, trimmed) ?? trimmed
}

/** 归一实例默认配置：解析默认模型别名；目录外模型按标准档位补进目录。 */
export function prepareModelCatalog(
  catalog: CodexModelCatalog,
  options: ModelDefaultOptions,
): { readonly catalog: CodexModelCatalog; readonly defaults: ReasoningDefaults } {
  const defaultModel = resolveConfiguredDefaultModel(catalog, options.defaultModel)
  const prepared = withExplicitModel(catalog, defaultModel)
  return {
    catalog: prepared,
    defaults: { defaultModel, defaultReasoningEfforts: { ...options.defaultReasoningEfforts } },
  }
}

/** 计算模型在 Hub 目录中的具体默认档位；缺少可用默认值时直接报错。 */
export function defaultReasoningEffortOf(
  defaults: ReasoningDefaults,
  model: CodexModel,
): string | null {
  if (model.reasoningEfforts.length === 0) return null
  const override = defaults.defaultReasoningEfforts[model.id]
  if (override !== undefined) {
    if (!model.reasoningEfforts.includes(override)) {
      throw new TypeError('Codex model ' + JSON.stringify(model.id) + ' does not support default reasoning effort ' + JSON.stringify(override))
    }
    return override
  }
  if (model.id === defaults.defaultModel) {
    if (model.defaultReasoningEffort !== undefined && model.reasoningEfforts.includes(model.defaultReasoningEffort)) {
      return model.defaultReasoningEffort
    }
    throw new TypeError('Codex default model ' + JSON.stringify(model.id) + ' requires a default reasoning effort')
  }
  const inherited = defaults.defaultReasoningEfforts[defaults.defaultModel]
  if (inherited !== undefined && model.reasoningEfforts.includes(inherited)) return inherited
  if (model.defaultReasoningEffort !== undefined && model.reasoningEfforts.includes(model.defaultReasoningEffort)) {
    return model.defaultReasoningEffort
  }
  return model.reasoningEfforts[0]!
}

function hubModelOf(defaults: ReasoningDefaults, model: CodexModel): HarnessModel {
  const reasoningEfforts: HarnessReasoningEffort[] = model.reasoningEfforts.map(id => ({ id }))
  const defaultReasoningEffort = defaultReasoningEffortOf(defaults, model)
  return {
    id: model.id,
    ...(model.name === undefined ? {} : { name: model.name }),
    ...(model.description === undefined ? {} : { description: model.description }),
    reasoningEfforts,
    defaultReasoningEffort,
  }
}

/** Codex adapter 不支持 providerOptions，目录用空对象 schema 拒绝额外字段。 */
export const PROVIDER_OPTIONS_SCHEMA: ProviderOptionsSchema = {
  type: 'object',
  properties: {},
  additionalProperties: false,
}

export function catalogFromModels(models: HarnessModel[]): HarnessCatalog {
  return { models, modes: modeCatalog(), providerOptionsSchema: PROVIDER_OPTIONS_SCHEMA }
}

/** 由内部模型目录与实例默认值生成 Hub 可用的完整目录。 */
export function buildHubCatalog(catalog: CodexModelCatalog, defaults: ReasoningDefaults): HarnessCatalog {
  const models = catalog.models.map(model => hubModelOf(defaults, model))
  return catalogFromModels(models)
}