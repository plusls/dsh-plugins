/** Claude Code 设置页的表单草稿与校验辅助；不依赖 React 或 DSH 客户端运行时。 */

import {
  EFFORT_LEVELS,
  isEffortLevel,
  type ClaudeModeId,
  type EffortLevelName,
} from '../catalog.ts'
import type { ClaudeCatalogQuery, ClaudeCatalogQueryModel } from '../catalog-route.ts'
import { isEnvKey } from '../instance-id.ts'
import type { InstanceConfig, InstanceOptions } from '../instances.ts'

export interface InstanceDraft {
  readonly displayName: string
  readonly executable: string
  readonly configDir: string
  readonly envText: string
  readonly defaultModel: string
  readonly defaultMode: ClaudeModeId
  /** 模型 id 到默认推理强度的显式覆盖；默认模型自己的档位也放在这里。 */
  readonly defaultReasoningEfforts: Readonly<Record<string, string>>
}

export const EMPTY_DRAFT: InstanceDraft = {
  displayName: '',
  executable: '',
  configDir: '',
  envText: '{}',
  defaultModel: '',
  defaultMode: 'default',
  defaultReasoningEfforts: {},
}

export type DraftErrorKey =
  | 'displayNameRequired'
  | 'defaultModelRequired'
  | 'defaultModelInvalid'
  | 'configDirConflict'
  | 'envInvalid'
  | 'effortRequired'
  | 'effortInvalid'

export type DraftBuildResult =
  | { readonly ok: true; readonly value: InstanceOptions }
  | { readonly ok: false; readonly error: DraftErrorKey }

export type DraftQueryResult =
  | { readonly ok: true; readonly value: ClaudeCatalogQuery }
  | { readonly ok: false; readonly error: DraftErrorKey }

export function draftFromInstance(options: InstanceConfig): InstanceDraft {
  const configuredModel = (options.defaultModel ?? '').trim()
  const defaultModel = configuredModel === 'default' ? '' : configuredModel
  const efforts: Record<string, string> =
    options.defaultReasoningEfforts === undefined ? {} : { ...options.defaultReasoningEfforts }
  if (options.defaultReasoningEffort !== undefined && options.defaultReasoningEffort !== null) {
    const key = defaultModel.length > 0 ? defaultModel : 'default'
    if (efforts[key] === undefined) efforts[key] = options.defaultReasoningEffort
  }
  return {
    displayName: options.displayName,
    executable: options.executable ?? '',
    configDir: options.configDir ?? '',
    envText: JSON.stringify(options.env ?? {}, null, 2),
    defaultModel,
    defaultMode: options.defaultMode ?? 'default',
    defaultReasoningEfforts: efforts,
  }
}

function optionalPath(value: string): string | null {
  const trimmed = value.trim()
  return trimmed.length === 0 ? null : trimmed
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseEnv(
  text: string,
):
  | { readonly ok: true; readonly value: Record<string, string> }
  | { readonly ok: false; readonly error: 'envInvalid' } {
  const trimmed = text.trim()
  if (trimmed.length === 0) return { ok: true, value: {} }
  let raw: unknown
  try {
    raw = JSON.parse(trimmed)
  } catch {
    return { ok: false, error: 'envInvalid' }
  }
  if (!isPlainRecord(raw)) return { ok: false, error: 'envInvalid' }
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!isEnvKey(key) || typeof value !== 'string') return { ok: false, error: 'envInvalid' }
    env[key] = value
  }
  return { ok: true, value: env }
}

/** 把草稿里的连接参数解析成 Host 查询模型目录的请求体。 */
export function buildInstanceQuery(draft: InstanceDraft): DraftQueryResult {
  const env = parseEnv(draft.envText)
  if (!env.ok) return env
  const configDir = optionalPath(draft.configDir)
  if (configDir !== null && Object.hasOwn(env.value, 'CLAUDE_CONFIG_DIR')) {
    return { ok: false, error: 'configDirConflict' }
  }
  return {
    ok: true,
    value: {
      executable: optionalPath(draft.executable),
      configDir,
      env: env.value,
    },
  }
}

/** 校验并生成实例配置；传入模型目录时按模型实际支持的档位校验默认档位与覆盖。 */
export function buildInstanceOptions(
  draft: InstanceDraft,
  models: readonly ClaudeCatalogQueryModel[] = [],
): DraftBuildResult {
  const displayName = draft.displayName.trim()
  if (displayName.length === 0) return { ok: false, error: 'displayNameRequired' }
  const env = parseEnv(draft.envText)
  if (!env.ok) return env
  const configDir = optionalPath(draft.configDir)
  if (configDir !== null && Object.hasOwn(env.value, 'CLAUDE_CONFIG_DIR')) {
    return { ok: false, error: 'configDirConflict' }
  }
  const defaultModel = draft.defaultModel.trim()
  if (defaultModel.length === 0) return { ok: false, error: 'defaultModelRequired' }
  if (defaultModel === 'default') return { ok: false, error: 'defaultModelInvalid' }

  const rawEfforts: Record<string, string> = { ...draft.defaultReasoningEfforts }
  if (rawEfforts['default'] !== undefined) {
    if (rawEfforts[defaultModel] === undefined) rawEfforts[defaultModel] = rawEfforts['default']
    delete rawEfforts['default']
  }
  for (const [modelId, effort] of Object.entries(rawEfforts)) {
    if (modelId.trim().length === 0 || !isEffortLevel(effort))
      return { ok: false, error: 'effortInvalid' }
  }
  const knownDefault = models.find((model) => model.id === defaultModel)
  const defaultEfforts = knownDefault === undefined ? EFFORT_LEVELS : knownDefault.reasoningEfforts
  if (defaultEfforts.length > 0) {
    const effort = rawEfforts[defaultModel]
    if (effort === undefined) return { ok: false, error: 'effortRequired' }
    if (!isEffortLevel(effort) || !defaultEfforts.includes(effort))
      return { ok: false, error: 'effortInvalid' }
  } else {
    delete rawEfforts[defaultModel]
  }
  const defaultReasoningEfforts: Record<string, EffortLevelName> = {}
  for (const [modelId, effort] of Object.entries(rawEfforts)) {
    if (!isEffortLevel(effort)) return { ok: false, error: 'effortInvalid' }
    const known = models.find((model) => model.id === modelId)
    if (known !== undefined) {
      if (known.reasoningEfforts.length === 0 || !known.reasoningEfforts.includes(effort)) {
        return { ok: false, error: 'effortInvalid' }
      }
    }
    defaultReasoningEfforts[modelId] = effort
  }
  return {
    ok: true,
    value: {
      displayName,
      executable: optionalPath(draft.executable),
      configDir,
      env: env.value,
      defaultModel,
      defaultMode: draft.defaultMode,
      defaultReasoningEfforts,
    },
  }
}
