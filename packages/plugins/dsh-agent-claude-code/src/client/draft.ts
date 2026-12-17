/** Claude Code 设置页的表单草稿与校验辅助；不依赖 React 或 DSH 客户端运行时。 */

import { isEffortLevel, type ClaudeModeId } from '../catalog.ts'
import { isEnvKey } from '../instance-id.ts'
import type { InstanceConfig, InstanceOptions } from '../instances.ts'

export interface InstanceDraft {
  readonly displayName: string
  readonly executable: string
  readonly configDir: string
  readonly envText: string
  readonly defaultModel: string
  readonly defaultMode: ClaudeModeId
  readonly defaultReasoningEffort: string
}

export const EMPTY_DRAFT: InstanceDraft = {
  displayName: '',
  executable: '',
  configDir: '',
  envText: '{}',
  defaultModel: '',
  defaultMode: 'default',
  defaultReasoningEffort: '',
}

export type DraftErrorKey =
  | 'displayNameRequired'
  | 'configDirConflict'
  | 'envInvalid'
  | 'effortInvalid'

export type DraftBuildResult =
  | { readonly ok: true; readonly value: InstanceOptions }
  | { readonly ok: false; readonly error: DraftErrorKey }

export function draftFromInstance(options: InstanceConfig): InstanceDraft {
  return {
    displayName: options.displayName,
    executable: options.executable ?? '',
    configDir: options.configDir ?? '',
    envText: JSON.stringify(options.env ?? {}, null, 2),
    defaultModel: options.defaultModel ?? '',
    defaultMode: options.defaultMode ?? 'default',
    defaultReasoningEffort: options.defaultReasoningEffort ?? '',
  }
}

function optionalPath(value: string): string | null {
  const trimmed = value.trim()
  return trimmed.length === 0 ? null : trimmed
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseEnv(text: string): { readonly ok: true; readonly value: Record<string, string> } | { readonly ok: false; readonly error: 'envInvalid' } {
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

export function buildInstanceOptions(draft: InstanceDraft): DraftBuildResult {
  const displayName = draft.displayName.trim()
  if (displayName.length === 0) return { ok: false, error: 'displayNameRequired' }
  const env = parseEnv(draft.envText)
  if (!env.ok) return env
  const configDir = optionalPath(draft.configDir)
  if (configDir !== null && Object.hasOwn(env.value, 'CLAUDE_CONFIG_DIR')) {
    return { ok: false, error: 'configDirConflict' }
  }
  const rawEffort = draft.defaultReasoningEffort.trim()
  let defaultReasoningEffort: InstanceOptions['defaultReasoningEffort'] = null
  if (rawEffort.length > 0) {
    if (!isEffortLevel(rawEffort)) return { ok: false, error: 'effortInvalid' }
    defaultReasoningEffort = rawEffort
  }
  return {
    ok: true,
    value: {
      displayName,
      executable: optionalPath(draft.executable),
      configDir,
      env: env.value,
      defaultModel: optionalPath(draft.defaultModel),
      defaultMode: draft.defaultMode,
      defaultReasoningEffort,
    },
  }
}
