/** Codex 会话目录：模型、权限模式与 effort 归一化。 */

import { z } from 'zod'
import type {
  HarnessCatalog,
  HarnessMode,
  HarnessModel,
  HarnessReasoningEffort,
  ProviderOptionsSchema,
} from '@plusls/dsh-agent-hub'
import type { CodexModelEntry } from './protocol.ts'

export const EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const
export type EffortLevelName = (typeof EFFORT_LEVELS)[number]
const EFFORT_LEVEL_SET: ReadonlySet<string> = new Set(EFFORT_LEVELS)

export function isEffortLevel(value: string): value is EffortLevelName {
  return EFFORT_LEVEL_SET.has(value)
}

export type CodexApprovalPolicy = 'on-request' | 'never'
export type CodexApprovalsReviewer = 'user' | 'auto_review'
export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type CodexCollaborationMode = 'default' | 'plan'

export const codexModeIdSchema = z.enum([
  'default',
  'auto-review',
  'read-only',
  'full-access',
  'plan',
])
export type CodexModeId = z.infer<typeof codexModeIdSchema>

const MODE_BY_ID = {
  default: {
    id: 'default',
    name: 'Default',
    description: 'Codex 默认权限：workspace-write 沙箱，按需询问审批',
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    collaborationMode: 'default',
    approvalsReviewer: 'user',
  },
  'auto-review': {
    id: 'auto-review',
    name: 'Auto review',
    description: '默认工作区权限，审批请求由 Codex 自动审查',
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    collaborationMode: 'default',
    approvalsReviewer: 'auto_review',
  },
  'read-only': {
    id: 'read-only',
    name: 'Read only',
    description: '只读沙箱，按需询问审批',
    approvalPolicy: 'on-request',
    sandbox: 'read-only',
    collaborationMode: 'default',
    approvalsReviewer: 'user',
  },
  'full-access': {
    id: 'full-access',
    name: 'Full access',
    description: 'danger-full-access 沙箱，不询问审批',
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
    collaborationMode: 'default',
    approvalsReviewer: 'user',
  },
  plan: {
    id: 'plan',
    name: 'Plan',
    description: '计划模式，只规划不执行',
    approvalPolicy: 'on-request',
    sandbox: 'read-only',
    collaborationMode: 'plan',
    approvalsReviewer: 'user',
  },
} as const satisfies Readonly<Record<CodexModeId, CodexModeDefinitionShape>>

interface CodexModeDefinitionShape {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly approvalPolicy: CodexApprovalPolicy
  readonly approvalsReviewer: CodexApprovalsReviewer
  readonly sandbox: CodexSandboxMode
  readonly collaborationMode: CodexCollaborationMode
}

export interface CodexModeDefinition extends CodexModeDefinitionShape {
  readonly id: CodexModeId
}

export const MODE_DEFINITIONS: readonly CodexModeDefinition[] = Object.values(MODE_BY_ID)

export function isModeId(value: string): value is CodexModeId {
  return codexModeIdSchema.safeParse(value).success
}

export function modeCatalog(): HarnessMode[] {
  return MODE_DEFINITIONS.map(({ id, name, description }) => ({ id, name, description }))
}

export function modeDefinitionOf(id: CodexModeId): CodexModeDefinition {
  return MODE_BY_ID[id]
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
      throw new TypeError('unknown Codex sandbox mode ' + JSON.stringify(unreachable))
    }
  }
}

/** Codex 模型目录中的一项；reasoningEfforts 为空表示该模型没有推理档位概念。 */
export interface CodexModel {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly reasoningEfforts: readonly string[]
  /** null 表示该模型没有可用的默认推理档位。 */
  readonly defaultReasoningEffort: string | null
}

export interface CodexModelCatalog {
  /** 具体模型列表。 */
  readonly models: readonly CodexModel[]
  /** null 表示 Codex 模型目录和配置都未给出默认模型。 */
  readonly defaultModelId: string | null
}

/** Codex config/read 中与模型选择相关的生效配置；null 表示配置未设置该值。 */
export interface CodexConfigDefaults {
  readonly model: string | null
  readonly reasoningEffort: string | null
}

function modelFromEntry(entry: CodexModelEntry): CodexModel {
  return {
    id: entry.id,
    name: entry.displayName,
    description: entry.description,
    reasoningEfforts: entry.supportedReasoningEfforts.map((option) => option.reasoningEffort),
    defaultReasoningEffort:
      entry.supportedReasoningEfforts.length === 0 ? null : entry.defaultReasoningEffort,
  }
}

/** 把已由 zod 校验的 model/list 条目与 config/read 默认值归一成内部模型目录。 */
export function catalogFromModelEntries(
  entries: readonly CodexModelEntry[],
  configDefaults: CodexConfigDefaults,
): CodexModelCatalog {
  const seen = new Set<string>()
  const models: CodexModel[] = []
  let catalogDefaultId: string | null = null
  for (const entry of entries) {
    if (seen.has(entry.id))
      throw new TypeError('Codex advertised duplicate model ' + JSON.stringify(entry.id))
    seen.add(entry.id)
    if (entry.isDefault && catalogDefaultId === null) catalogDefaultId = entry.id
    if (!entry.hidden) models.push(modelFromEntry(entry))
  }
  const configuredModel = configDefaults.model
  if (configuredModel !== null && !models.some((model) => model.id === configuredModel)) {
    const configuredEffort = configDefaults.reasoningEffort
    const efforts: string[] = [...EFFORT_LEVELS]
    if (configuredEffort !== null && !efforts.includes(configuredEffort))
      efforts.push(configuredEffort)
    models.push({
      id: configuredModel,
      name: configuredModel,
      description: '',
      reasoningEfforts: efforts,
      defaultReasoningEffort: configuredEffort,
    })
  }
  if (models.length === 0) throw new TypeError('Codex did not advertise any usable models')
  return {
    models,
    defaultModelId: configuredModel ?? catalogDefaultId,
  }
}

export function resolveCodexModelId(catalog: CodexModelCatalog, modelId: string): string | null {
  return catalog.models.some((model) => model.id === modelId) ? modelId : null
}

/** 解析调用方请求的模型 id：目录内返回原 id，目录外保留原 id 以便显式补进目录。 */
export function resolveRequestedModel(catalog: CodexModelCatalog, requested: string): string {
  return resolveCodexModelId(catalog, requested) ?? requested
}

/** 把不在目录中的显式模型补进目录；目录外模型使用标准档位且没有默认档位。 */
export function withExplicitModel(catalog: CodexModelCatalog, modelId: string): CodexModelCatalog {
  if (catalog.models.some((model) => model.id === modelId)) return catalog
  return {
    ...catalog,
    models: [
      ...catalog.models,
      {
        id: modelId,
        name: modelId,
        description: '',
        reasoningEfforts: [...EFFORT_LEVELS],
        defaultReasoningEffort: null,
      },
    ],
  }
}

/** 实例配置中的默认模型与各模型默认档位；defaultModel 为 null 表示按 Codex 配置解析。 */
export interface ModelDefaultOptions {
  readonly defaultModel: string | null
  readonly defaultReasoningEfforts: Readonly<Record<string, EffortLevelName>>
}

export interface ReasoningDefaults {
  readonly defaultModel: string
  readonly defaultReasoningEfforts: Readonly<Record<string, EffortLevelName>>
}

function resolveConfiguredDefaultModel(
  catalog: CodexModelCatalog,
  configured: string | null,
): string {
  if (configured !== null) return resolveCodexModelId(catalog, configured) ?? configured
  if (catalog.defaultModelId === null) {
    throw new TypeError('Codex config does not specify a default model')
  }
  return catalog.defaultModelId
}

/** 归一实例默认配置：解析默认模型，并把目录外模型按标准档位补进目录。 */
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

/**
 * 计算模型在 Hub 目录中的默认档位；null 仅表示该模型没有推理档位概念。
 * 模型有档位但缺少可用默认值或覆盖值不受支持时直接报错。
 */
export function defaultReasoningEffortOf(
  defaults: ReasoningDefaults,
  model: CodexModel,
): string | null {
  if (model.reasoningEfforts.length === 0) return null
  const override = defaults.defaultReasoningEfforts[model.id]
  if (override !== undefined) {
    if (!model.reasoningEfforts.includes(override)) {
      throw new TypeError(
        'Codex model ' +
          JSON.stringify(model.id) +
          ' does not support default reasoning effort ' +
          JSON.stringify(override),
      )
    }
    return override
  }
  if (model.id === defaults.defaultModel) {
    if (
      model.defaultReasoningEffort !== null &&
      model.reasoningEfforts.includes(model.defaultReasoningEffort)
    ) {
      return model.defaultReasoningEffort
    }
    throw new TypeError(
      'Codex default model ' + JSON.stringify(model.id) + ' requires a default reasoning effort',
    )
  }
  const inherited = defaults.defaultReasoningEfforts[defaults.defaultModel]
  if (inherited !== undefined && model.reasoningEfforts.includes(inherited)) return inherited
  if (
    model.defaultReasoningEffort !== null &&
    model.reasoningEfforts.includes(model.defaultReasoningEffort)
  ) {
    return model.defaultReasoningEffort
  }
  const firstEffort = model.reasoningEfforts[0]
  if (firstEffort === undefined) {
    throw new TypeError('Codex model ' + JSON.stringify(model.id) + ' has no reasoning effort')
  }
  return firstEffort
}

function hubModelOf(defaults: ReasoningDefaults, model: CodexModel): HarnessModel {
  const reasoningEfforts: HarnessReasoningEffort[] = model.reasoningEfforts.map((id) => ({ id }))
  return {
    id: model.id,
    name: model.name,
    description: model.description,
    reasoningEfforts,
    defaultReasoningEffort: defaultReasoningEffortOf(defaults, model),
  }
}

/** Codex adapter 不支持 providerOptions，目录用空对象 schema 拒绝额外字段。 */
export const PROVIDER_OPTIONS_SCHEMA: ProviderOptionsSchema = {
  type: 'object',
  properties: {},
  additionalProperties: false,
}

/** 由内部模型目录与实例默认值生成 Hub 可用的完整目录。 */
export function buildHubCatalog(
  catalog: CodexModelCatalog,
  defaults: ReasoningDefaults,
): HarnessCatalog {
  return {
    models: catalog.models.map((model) => hubModelOf(defaults, model)),
    modes: modeCatalog(),
    providerOptionsSchema: PROVIDER_OPTIONS_SCHEMA,
  }
}
