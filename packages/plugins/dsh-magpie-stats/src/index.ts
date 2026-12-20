/**
 * magpie-stats 的 Host 半：读取 magpie 网关的额度与用量，裁剪后提供给浏览器。
 *
 * 插件只读、不落盘，快照缓存只存在于内存里。gateway key 通过配置项 apiKeyRef
 * 指向的 DSH 凭证引用在 Host 解析；该引用由用户在配置页填写或从模型 provider 导入。
 *
 * @module @plusls/dsh-magpie-stats
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Volatile } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { cacheHit } from './host/cache.ts'
import {
  providerCandidates,
  type ProviderDirectoryEntry,
  type ProviderSettingsView,
} from './host/discovery.ts'
import { collectSnapshot } from './host/magpie.ts'
import { resolveConfiguredTarget } from './host/target.ts'
import {
  CREDENTIAL_REF_SETTING_PATTERN,
  PROVIDERS_ROUTE,
  SNAPSHOT_ROUTE,
  URL_SETTING_PATTERN,
  type MagpieSnapshot,
  type ProvidersResponse,
} from './shared.ts'

/** Cordis 插件名。 */
export const name = 'magpie-stats'
/** 需要 Web Host 路由、凭证解析、模型 provider 目录和配置只读视图。 */
export const inject = ['connection', 'credentials', 'llm', 'settings']

/** 数据源配置：网关地址与 gateway key 的凭证引用名，都不写死。 */
export interface Config {
  baseUrl: string
  apiKeyRef: string
}

export interface PluginConfig {
  baseUrl: Volatile<Config['baseUrl']>
  apiKeyRef: Volatile<Config['apiKeyRef']>
}

export const Config = Schema.object({
  baseUrl: Schema.string()
    .pattern(URL_SETTING_PATTERN)
    .default('')
    .description('Magpie 网关根地址；可从 DSH 模型 provider 配置导入。')
    .volatile(),
  apiKeyRef: Schema.string()
    .pattern(CREDENTIAL_REF_SETTING_PATTERN)
    .default('')
    .description('gateway key 的 DSH 凭证引用名；可从 provider 的 apiKeyEnv 导入。')
    .volatile(),
})

interface FetchRoute {
  readonly path: string
  readonly methods: readonly string[]
  readonly requestBody: 'buffered' | 'streaming'
  fetch: (request: Request) => Promise<Response>
}

interface CredentialHit {
  readonly value: string
}

interface ProviderDirectory {
  listConfigurableProviders: () => readonly ProviderDirectoryEntry[]
}

interface SettingsView {
  describe: (options?: { redactSecrets?: boolean }) => readonly ProviderSettingsView[]
  configure: (presentation: { auto?: boolean }, owner: unknown) => () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly connection: {
      readonly fetch: { register: (route: FetchRoute) => () => void }
    }
    readonly credentials: {
      resolve: (ref: string) => Promise<CredentialHit | undefined>
    }
    readonly llm: ProviderDirectory
    readonly settings: SettingsView
  }
}

/** 浏览器每 60 秒轮询一次；缓存稍短，多个会话几乎同时请求时合并成一次上游读取。 */
const SNAPSHOT_TTL_MS = 45_000

function failureResponse(error: unknown): Response {
  const message = error instanceof Error ? error.message : String(error)
  return Response.json(
    { error: message },
    { status: 500, headers: { 'cache-control': 'no-store' } },
  )
}

function unresolvedSnapshot(message: string): MagpieSnapshot {
  return {
    fetchedAt: new Date().toISOString(),
    quotas: null,
    quotaError: message,
    usage: null,
    usageError: message,
  }
}

/**
 * 注册快照路由。快照按浏览器时区分桶缓存，手动刷新绕过缓存。
 * 网关地址和凭证引用来自用户配置；配置页可以从当前模型 provider 配置导入。
 * @param ctx - Host 插件上下文。
 * @param config - 可原地更新的 baseUrl 与 apiKeyRef。
 */
export function apply(ctx: Context, config: PluginConfig): void {
  let cached: { configKey: string; snapshot: MagpieSnapshot; expiresAt: number } | undefined
  let cachedSeq = 0
  let seq = 0
  const inflight = new Map<string, Promise<MagpieSnapshot>>()
  const resolveKey = async (ref: string): Promise<string> => {
    const hit = await ctx.credentials.resolve(ref)
    if (hit === undefined) throw new Error(`凭证 ${ref} 未配置`)
    return hit.value
  }
  ctx.effect(
    () => ctx.settings.configure({ auto: false }, ctx.fiber),
    'magpie-stats: configuration page policy',
  )
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: SNAPSHOT_ROUTE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const url = new URL(request.url)
          const fresh = url.searchParams.get('refresh') === '1'
          const target = resolveConfiguredTarget(config.baseUrl.get(), config.apiKeyRef.get())
          if ('error' in target) {
            return Response.json(unresolvedSnapshot(target.error), {
              headers: { 'cache-control': 'no-store' },
            })
          }
          const configKey = target.baseUrl + '\0' + target.keyRef
          if (!fresh && cached !== undefined && cacheHit(cached, configKey, Date.now())) {
            return Response.json(cached.snapshot, { headers: { 'cache-control': 'no-store' } })
          }
          const inflightKey = configKey + (fresh ? '|fresh' : '|kept')
          const existing = inflight.get(inflightKey)
          if (existing !== undefined) {
            try {
              const snapshot = await existing
              return Response.json(snapshot, { headers: { 'cache-control': 'no-store' } })
            } catch (error) {
              return failureResponse(error)
            }
          }
          const requestSeq = ++seq
          const promise = collectSnapshot(
            {
              baseUrl: target.baseUrl,
              keyRef: target.keyRef,
              fresh,
            },
            {
              resolveKey: () => resolveKey(target.keyRef),
            },
          )
          inflight.set(inflightKey, promise)
          try {
            const snapshot = await promise
            // 慢的旧请求不能让新请求读到的快照在缓存里倒退。
            if (requestSeq > cachedSeq) {
              cachedSeq = requestSeq
              cached = { configKey, snapshot, expiresAt: Date.now() + SNAPSHOT_TTL_MS }
            }
            return Response.json(snapshot, { headers: { 'cache-control': 'no-store' } })
          } catch (error) {
            return failureResponse(error)
          } finally {
            if (inflight.get(inflightKey) === promise) inflight.delete(inflightKey)
          }
        },
      }),
    'magpie-stats: snapshot route',
  )
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: PROVIDERS_ROUTE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => {
          try {
            const candidates = providerCandidates(
              ctx.llm.listConfigurableProviders(),
              ctx.settings.describe({ redactSecrets: true }),
            )
            const response: ProvidersResponse = { candidates }
            return Response.json(response, { headers: { 'cache-control': 'no-store' } })
          } catch (error) {
            return failureResponse(error)
          }
        },
      }),
    'magpie-stats: provider candidates route',
  )
}

export { collectSnapshot, maskAccount, trimQuotas, trimUsage, trimWindow } from './host/magpie.ts'
export { providerCandidates } from './host/discovery.ts'
export { magpieRootOf } from './shared.ts'
export { resolveConfiguredTarget } from './host/target.ts'
export type { MagpieSnapshot, QuotaCardView, QuotaWindowView, UsageDay } from './shared.ts'
