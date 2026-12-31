/** Codex 设置页的表单草稿与校验辅助；不依赖 React 或 DSH 客户端运行时。 */

import { z } from 'zod'
import { isEffortLevel, type CodexModeId, type EffortLevelName } from '../catalog.ts'
import type { CodexCatalogQuery, CodexCatalogQueryModel } from '../catalog-route.ts'
import { ENV_KEY_PATTERN } from '../instance-id.ts'
import type { InstanceConfig, InstanceOptions } from '../instances.ts'

export interface InstanceDraft {
  readonly displayName: string
  readonly executable: string
  readonly configDir: string
  readonly envText: string
  readonly defaultModel: string
  readonly defaultMode: CodexModeId
  /** 模型 id 到默认推理强度的显式覆盖；默认模型自己的档位也放在这里。 */
  readonly defaultReasoningEfforts: Readonly<Record<string, string>>
  readonly disableNativeSubagents: boolean
}

export const EMPTY_DRAFT: InstanceDraft = {
  displayName: '',
  executable: '',
  configDir: '',
  envText: '{}',
  defaultModel: '',
  defaultMode: 'default',
  defaultReasoningEfforts: {},
  disableNativeSubagents: true,
}

export type DraftErrorKey =
  'displayNameRequired' | 'configDirConflict' | 'envInvalid' | 'effortRequired' | 'effortInvalid'

const draftEnvSchema = z.record(z.string().regex(ENV_KEY_PATTERN), z.string())

export type DraftBuildResult =
  | { readonly ok: true; readonly value: InstanceOptions }
  | { readonly ok: false; readonly error: DraftErrorKey }

export type DraftQueryResult =
  | { readonly ok: true; readonly value: CodexCatalogQuery }
  | { readonly ok: false; readonly error: DraftErrorKey }

export function draftFromInstance(options: InstanceConfig): InstanceDraft {
  return {
    displayName: options.displayName,
    executable: options.executable ?? '',
    configDir: options.configDir ?? '',
    envText: JSON.stringify(options.env, null, 2),
    defaultModel: (options.defaultModel ?? '').trim(),
    defaultMode: options.defaultMode,
    defaultReasoningEfforts: { ...options.defaultReasoningEfforts },
    disableNativeSubagents: options.disableNativeSubagents,
  }
}

function hasCodexHome(env: Readonly<Record<string, string>>): boolean {
  return Object.keys(env).some((key) => key.toUpperCase() === 'CODEX_HOME')
}

function optionalPath(value: string): string | null {
  const trimmed = value.trim()
  return trimmed.length === 0 ? null : trimmed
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
    raw = JSON.parse(trimmed) as unknown
  } catch {
    return { ok: false, error: 'envInvalid' }
  }
  const parsed = draftEnvSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, error: 'envInvalid' }
  return { ok: true, value: parsed.data }
}

/** 把草稿里的连接参数解析成 Host 查询模型目录的请求体。 */
export function buildInstanceQuery(draft: InstanceDraft): DraftQueryResult {
  const env = parseEnv(draft.envText)
  if (!env.ok) return env
  const configDir = optionalPath(draft.configDir)
  if (configDir !== null && hasCodexHome(env.value)) {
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

/** 校验并生成实例配置；models 为 null 表示目录尚未查询，此时只校验通用约束。 */
export function buildInstanceOptions(
  draft: InstanceDraft,
  models: readonly CodexCatalogQueryModel[] | null,
): DraftBuildResult {
  const displayName = draft.displayName.trim()
  if (displayName.length === 0) return { ok: false, error: 'displayNameRequired' }
  const env = parseEnv(draft.envText)
  if (!env.ok) return env
  const configDir = optionalPath(draft.configDir)
  if (configDir !== null && hasCodexHome(env.value)) {
    return { ok: false, error: 'configDirConflict' }
  }
  const defaultModel = draft.defaultModel.trim()

  const validatedEfforts: Record<string, EffortLevelName> = {}
  for (const [modelId, effort] of Object.entries(draft.defaultReasoningEfforts)) {
    if (modelId.trim().length === 0 || !isEffortLevel(effort))
      return { ok: false, error: 'effortInvalid' }
    validatedEfforts[modelId] = effort
  }

  if (models === null) {
    return {
      ok: true,
      value: {
        displayName,
        executable: optionalPath(draft.executable),
        configDir,
        env: env.value,
        defaultModel: defaultModel.length === 0 ? null : defaultModel,
        defaultMode: draft.defaultMode,
        defaultReasoningEfforts: validatedEfforts,
        disableNativeSubagents: draft.disableNativeSubagents,
      },
    }
  }

  if (defaultModel.length > 0) {
    const knownDefault = models.find((model) => model.id === defaultModel)
    if (knownDefault === undefined) {
      if (validatedEfforts[defaultModel] === undefined)
        return { ok: false, error: 'effortRequired' }
    } else if (knownDefault.reasoningEfforts.length === 0) {
      delete validatedEfforts[defaultModel]
    } else {
      const effort = validatedEfforts[defaultModel]
      if (effort !== undefined && !knownDefault.reasoningEfforts.includes(effort)) {
        return { ok: false, error: 'effortInvalid' }
      }
      if (effort === undefined && knownDefault.defaultReasoningEffort === null) {
        return { ok: false, error: 'effortRequired' }
      }
    }
  }

  const defaultReasoningEfforts: Record<string, EffortLevelName> = {}
  for (const [modelId, effort] of Object.entries(validatedEfforts)) {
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
      defaultModel: defaultModel.length === 0 ? null : defaultModel,
      defaultMode: draft.defaultMode,
      defaultReasoningEfforts,
      disableNativeSubagents: draft.disableNativeSubagents,
    },
  }
}
