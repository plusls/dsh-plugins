/** 把 DSH 模型 provider 配置整理成可导入的 Magpie 网关候选，供配置页导入。 */

import { isCredentialRefName, magpieRootOf, type ProviderImportCandidate } from '../shared.ts'

/** provider 目录项里导入候选需要的字段。 */
export interface ProviderDirectoryEntry {
  readonly provider: string
  readonly settingsNs: string
  readonly settingsPath: readonly string[]
}

/** settings.describe() 返回的一份只读配置视图。 */
export interface ProviderSettingsView {
  readonly ns: string
  readonly value: unknown
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function valueAt(value: unknown, path: readonly string[]): unknown {
  let current = value
  for (const segment of path) {
    const record = recordOf(current)
    if (record === null) return undefined
    current = record[segment]
  }
  return current
}

/**
 * 从 provider 目录和配置视图里列出候选网关。
 * @param entries - `ctx.llm.listConfigurableProviders()` 的结果。
 * @param views - `ctx.settings.describe()` 的只读视图。
 * @returns 去重后的候选，保持 provider 目录顺序。
 */
export function providerCandidates(
  entries: readonly ProviderDirectoryEntry[],
  views: readonly ProviderSettingsView[],
): ProviderImportCandidate[] {
  const viewByNs = new Map(views.map((view) => [view.ns, view.value]))
  const seen = new Set<string>()
  const candidates: ProviderImportCandidate[] = []
  for (const entry of entries) {
    const profile = valueAt(viewByNs.get(entry.settingsNs), entry.settingsPath)
    const record = recordOf(profile)
    if (record === null) continue
    const baseURL = typeof record.baseURL === 'string' ? record.baseURL : ''
    const keyRef = typeof record.apiKeyEnv === 'string' ? record.apiKeyEnv.trim() : ''
    if (baseURL === '' || keyRef === '' || !isCredentialRefName(keyRef)) continue
    const baseUrl = magpieRootOf(baseURL)
    if (baseUrl === null) continue
    const identity = baseUrl + '\0' + keyRef
    if (seen.has(identity)) continue
    seen.add(identity)
    candidates.push({ baseUrl, keyRef, provider: entry.provider })
  }
  return candidates
}
