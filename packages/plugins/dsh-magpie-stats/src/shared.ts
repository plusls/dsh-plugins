/** Host 与 Client 共用的 Magpie 快照形状和路由常量。 */

/** Host 注册的精确 Fetch 路由。 */
export const SNAPSHOT_ROUTE = '/api/magpie-stats/snapshot'

// 浏览器按文档相对路径访问应用路由，Web 壳挂在子路径下时不会跳出挂载点。
export const SNAPSHOT_REQUEST_PATH = SNAPSHOT_ROUTE.slice(1)

/** 配置里允许的 http(s) 网关根地址；空字符串表示未配置。 */
export const URL_SETTING_PATTERN = /^(?:https?:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?)?$/u
/** 配置里允许的凭证引用名；空字符串表示未配置。 */
export const CREDENTIAL_REF_SETTING_PATTERN = /^(?:[A-Za-z_][A-Za-z0-9_]*)?$/u

/** DSH 凭证引用名是环境变量形状的 POSIX 标识符。 */
export function isCredentialRefName(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(value)
}

/** 地址配置是否可保存：只接受 http(s)，不允许用户信息、查询参数或片段。 */
export function isBaseUrlSetting(value: string): boolean {
  if (value === '') return true
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  return url.username === '' && url.password === '' && url.search === '' && url.hash === ''
}

/**
 * 把 provider 的 baseURL 归一成网关根地址：去掉查询参数与协议版本后缀。
 * @param baseUrl - provider 配置里的 baseURL。
 * @returns 网关根地址，无法使用 http(s) 地址时为 null。
 */
export function magpieRootOf(baseUrl: string): string | null {
  let url: URL
  try {
    url = new URL(baseUrl.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  url.search = ''
  url.hash = ''
  const path = url.pathname.replace(/\/+$/, '').replace(/\/(?:v1|v1beta)$/, '')
  return url.origin + path
}

/** 读取可导入的模型 provider 配置。 */
export const PROVIDERS_ROUTE = '/api/magpie-stats/providers'
export const PROVIDERS_REQUEST_PATH = PROVIDERS_ROUTE.slice(1)

/** 一个可以导入的模型 provider 配置。 */
export interface ProviderImportCandidate {
  readonly provider: string
  readonly baseUrl: string
  readonly keyRef: string
}

export interface ProvidersResponse {
  readonly candidates: readonly ProviderImportCandidate[]
}

/** 一个额度窗口经过裁剪后的展示数据。 */
export interface QuotaWindowView {
  readonly name: string
  /** 剩余百分比，0 到 100；无法计算时为 null。 */
  readonly remaining: number | null
  readonly resetsAt: string | null
  /** Magpie 给出的金额或数量文本。 */
  readonly display: string | null
  readonly unlimited: boolean
  /** 只有一段说明文字、没有比例的窗口。 */
  readonly text: boolean
}

/** 一个 provider、账号或 key 的额度卡片。 */
export interface QuotaCardView {
  readonly provider: string
  readonly name: string
  readonly plan: string | null
  readonly account: string | null
  readonly kind: string | null
  readonly windows: readonly QuotaWindowView[]
  readonly balance: string | null
  readonly error: string | null
  readonly readAt: string | null
}

/** 一天的用量。 */
export interface UsageDay {
  readonly time: string
  readonly calls: number
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly reasoning: number
  readonly cost: number
}

/** 一个 provider 的每日用量图表。 */
export interface ProviderUsageSeries {
  readonly provider: string
  readonly name: string
  readonly days: readonly UsageDay[]
}

/** Host 每次返回给浏览器的完整快照。 */
export interface MagpieSnapshot {
  readonly fetchedAt: string
  readonly quotas: { readonly cards: readonly QuotaCardView[] } | null
  readonly quotaError: string | null
  readonly usage: {
    readonly days: readonly UsageDay[]
    readonly providers: readonly ProviderUsageSeries[]
    readonly providerError: string | null
  } | null
  readonly usageError: string | null
}
