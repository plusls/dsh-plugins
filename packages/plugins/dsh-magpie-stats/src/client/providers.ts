/** 校验 Host 返回的 provider 导入候选。 */

import type { ProviderImportCandidate } from '../shared.ts'

function recordOf(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`provider 列表字段 ${what} 不是对象`)
  }
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringOf(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new Error(`provider 列表字段 ${what} 不是字符串`)
  return value
}

export function parseProvidersResponse(value: unknown): ProviderImportCandidate[] {
  const root = recordOf(value, 'root')
  if (!Array.isArray(root.candidates)) throw new Error('provider 列表缺少 candidates')
  return root.candidates.map((item, index) => {
    const row = recordOf(item, `candidates[${index}]`)
    return {
      provider: stringOf(row.provider, `candidates[${index}].provider`),
      baseUrl: stringOf(row.baseUrl, `candidates[${index}].baseUrl`),
      keyRef: stringOf(row.keyRef, `candidates[${index}].keyRef`),
    }
  })
}
