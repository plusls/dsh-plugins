/** 校验并归一插件配置的数据源地址与凭证引用。 */

import { isBaseUrlSetting, isCredentialRefName, magpieRootOf } from '../shared.ts'

export interface ConfiguredTarget {
  readonly baseUrl: string
  readonly keyRef: string
}

export function resolveConfiguredTarget(
  rawBaseUrl: string,
  rawKeyRef: string,
): ConfiguredTarget | { error: string } {
  const rawBase = rawBaseUrl.trim()
  const keyRef = rawKeyRef.trim()
  if (rawBase === '' && keyRef === '') {
    return {
      error: '未配置 Magpie 网关：在插件配置页填写 baseUrl 与 apiKeyRef，或从模型 provider 导入',
    }
  }
  if (rawBase === '' || keyRef === '') return { error: 'baseUrl 与 apiKeyRef 需要同时配置' }
  if (!isBaseUrlSetting(rawBase)) return { error: 'baseUrl 不是有效的 http(s) 地址' }
  const baseUrl = magpieRootOf(rawBase)
  if (baseUrl === null) return { error: 'baseUrl 不是有效的 http(s) 地址' }
  if (!isCredentialRefName(keyRef)) return { error: 'apiKeyRef 不是有效的 DSH 凭证引用名' }
  return { baseUrl, keyRef }
}
