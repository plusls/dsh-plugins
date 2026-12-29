/**
 * newapi-stats 的 Host 半：读取 New API 的账户余额与用量，裁剪后提供给浏览器。
 *
 * 配置项只保存站点地址；每个站点的访问令牌按站点地址哈希存入 DSH 凭证服务的
 * 独立引用，卡片保存由 Host 在校验令牌后一次完成，快照缓存在内存里。
 *
 * @module @plusls/dsh-newapi-stats
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Volatile } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { cacheHit } from './host/cache.ts'
import { checkPatPermissions, collectChannelQuotas, collectSnapshot } from './host/newapi.ts'
import {
  normalizePat,
  parsePatSaveBody,
  patCredentialRef,
  patQuerySchema,
  resolveSiteUrl,
  type PatSaveBody,
  type SiteTarget,
} from './host/target.ts'
import {
  DEFAULT_CURRENCY,
  CHANNEL_QUOTAS_ROUTE,
  PAT_CHECK_ROUTE,
  PAT_ROUTE,
  SNAPSHOT_ROUTE,
  URL_SETTING_PATTERN,
  isValidTimeZone,
  parseSchema,
  type NewApiSnapshot,
  type PatCheckResult,
  type PatSaveResponse,
  type PatStatusView,
} from './shared.ts'

/** Cordis 插件名。 */
export const name = 'newapi-stats'
/** 需要 Web Host 路由、凭证读写和配置页策略。 */
export const inject = ['connection', 'credentials', 'settings']

/** 数据源配置：站点根地址；访问令牌不写进配置。 */
export interface Config {
  baseUrl: string
}

export interface PluginConfig {
  baseUrl: Volatile<Config['baseUrl']>
}

export const Config = Schema.object({
  baseUrl: Schema.string()
    .pattern(URL_SETTING_PATTERN)
    .default('')
    .description('New API 站点根地址；在插件配置页填写，访问令牌也由配置页保存到 DSH 凭证服务。')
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

interface CredentialInfo {
  readonly configured: boolean
  readonly writable: boolean
  readonly masked?: string
}

interface CredentialsFace {
  readonly resolve: (ref: string) => Promise<CredentialHit | undefined>
  readonly describe: (ref: string) => Promise<CredentialInfo>
  readonly set: (ref: string, value: string) => Promise<void>
  readonly unset: (ref: string) => Promise<void>
}

interface SettingsPathOp {
  readonly op: 'set' | 'unset'
  readonly path: readonly string[]
  /** 配置路径的自由值，由插件配置 schema 校验。 */
  readonly value?: unknown
}

interface SettingsView {
  configure: (presentation: { auto?: boolean }, owner: unknown) => () => void
  mutate: (ns: string, ops: readonly SettingsPathOp[], expectedRevision?: number) => Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly connection: {
      readonly fetch: { register: (route: FetchRoute) => () => void }
    }
    readonly credentials: CredentialsFace
    readonly settings: SettingsView
  }
}

/** 浏览器每 60 秒轮询一次；缓存稍短，多个会话几乎同时请求时合并成一次上游读取。 */
const SNAPSHOT_TTL_MS = 45_000

const snapshotQuerySchema = z.object({
  refresh: z.string().optional(),
  tz: z.string().min(1).refine(isValidTimeZone, '时区必须是合法的 IANA 时区').optional(),
})

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function failureResponse(error: unknown): Response {
  return Response.json(
    { error: messageOf(error) },
    { status: 500, headers: { 'cache-control': 'no-store' } },
  )
}

function errorResponse(message: string, status: number): Response {
  return Response.json({ error: message }, { status, headers: { 'cache-control': 'no-store' } })
}

function unresolvedSnapshot(message: string): NewApiSnapshot {
  return {
    fetchedAt: new Date().toISOString(),
    currency: DEFAULT_CURRENCY,
    balance: { ok: false, error: message },
    usage: { ok: false, error: message },
  }
}

function patStatusOf(info: CredentialInfo): PatStatusView {
  return {
    configured: info.configured,
    masked: info.masked ?? null,
    writable: info.writable,
  }
}

type PatRequest =
  | {
      readonly ok: true
      readonly site: SiteTarget
      readonly ref: string
      readonly token: string
      /** 令牌来自本次请求；false 表示复用该站点已保存的令牌。 */
      readonly supplied: boolean
    }
  | { readonly ok: false; readonly message: string }

/** 解析保存与检查路由共用的请求体，并确定本次要检查的站点与令牌。 */
async function readPatRequest(credentials: CredentialsFace, request: Request): Promise<PatRequest> {
  let rawBody: unknown
  try {
    rawBody = await request.json()
  } catch {
    return { ok: false, message: '请求体不是 JSON' }
  }
  let parsed: PatSaveBody
  try {
    parsed = parsePatSaveBody(rawBody)
  } catch (error) {
    return { ok: false, message: messageOf(error) }
  }
  let site: SiteTarget
  try {
    site = resolveSiteUrl(parsed.baseUrl)
  } catch (error) {
    return { ok: false, message: messageOf(error) }
  }
  const ref = patCredentialRef(site.baseUrl)
  const rawToken = parsed.token?.trim()
  if (rawToken !== undefined && rawToken !== '') {
    try {
      return { ok: true, site, ref, token: normalizePat(rawToken), supplied: true }
    } catch (error) {
      return { ok: false, message: messageOf(error) }
    }
  }
  const existing = await credentials.resolve(ref)
  if (existing === undefined) {
    return { ok: false, message: '该站点还没有保存访问令牌，请输入访问令牌' }
  }
  return { ok: true, site, ref, token: existing.value, supplied: false }
}

/**
 * 注册快照与访问令牌路由。凭据按站点绑定，令牌与站点地址由同一个保存接口更新。
 * @param ctx - Host 插件上下文。
 * @param config - 可原地更新的站点地址。
 */
export function apply(ctx: Context, config: PluginConfig): void {
  let cached: { configKey: string; snapshot: NewApiSnapshot; expiresAt: number } | undefined
  let cachedSeq = 0
  let seq = 0
  let generation = 0
  const inflight = new Map<string, Promise<NewApiSnapshot>>()
  const invalidateSnapshots = (): void => {
    generation += 1
    cached = undefined
    cachedSeq = ++seq
    inflight.clear()
  }

  const resolvePatForSite = async (baseUrl: string): Promise<string> => {
    const hit = await ctx.credentials.resolve(patCredentialRef(baseUrl))
    if (hit === undefined) {
      throw new Error('该站点尚未配置访问令牌：在插件配置页填写访问令牌并保存')
    }
    return hit.value
  }

  ctx.effect(
    () => ctx.settings.configure({ auto: false }, ctx.fiber),
    'newapi-stats: configuration page policy',
  )
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: SNAPSHOT_ROUTE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const url = new URL(request.url)
          let query: z.infer<typeof snapshotQuerySchema>
          try {
            query = parseSchema(
              snapshotQuerySchema,
              {
                refresh: url.searchParams.get('refresh') ?? undefined,
                tz: url.searchParams.get('tz') ?? undefined,
              },
              '快照请求参数',
            )
          } catch (error) {
            return errorResponse(messageOf(error), 400)
          }
          const fresh = query.refresh === '1'
          const timeZone = query.tz ?? 'UTC'
          let target: SiteTarget
          try {
            target = resolveSiteUrl(config.baseUrl.get())
          } catch (error) {
            return Response.json(unresolvedSnapshot(messageOf(error)), {
              headers: { 'cache-control': 'no-store' },
            })
          }
          const requestGeneration = generation
          const configKey = target.baseUrl + '\0' + timeZone + '\0' + String(requestGeneration)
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
              timeZone,
            },
            {
              resolvePat: () => resolvePatForSite(target.baseUrl),
            },
          )
          inflight.set(inflightKey, promise)
          try {
            const snapshot = await promise
            // 慢的旧请求、或者旧凭据的在途请求不能让新状态被旧数据覆盖。
            if (requestGeneration === generation && requestSeq > cachedSeq) {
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
    'newapi-stats: snapshot route',
  )
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: CHANNEL_QUOTAS_ROUTE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const url = new URL(request.url)
          let target: SiteTarget
          try {
            target = resolveSiteUrl(config.baseUrl.get())
          } catch (error) {
            return errorResponse(messageOf(error), 400)
          }
          const language = url.searchParams.get('lang') ?? undefined
          const quotas = await collectChannelQuotas(
            { baseUrl: target.baseUrl, language },
            { resolvePat: () => resolvePatForSite(target.baseUrl) },
          )
          return Response.json(quotas, { headers: { 'cache-control': 'no-store' } })
        },
      }),
    'newapi-stats: channel quotas route',
  )
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: PAT_ROUTE,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const url = new URL(request.url)
          if (request.method === 'GET') {
            try {
              const query = parseSchema(
                patQuerySchema,
                { baseUrl: url.searchParams.get('baseUrl') ?? undefined },
                '访问令牌状态参数',
              )
              const site = resolveSiteUrl(query.baseUrl)
              const info = await ctx.credentials.describe(patCredentialRef(site.baseUrl))
              return Response.json(patStatusOf(info), {
                headers: { 'cache-control': 'no-store' },
              })
            } catch (error) {
              return errorResponse(messageOf(error), 400)
            }
          }
          let target: PatRequest
          try {
            target = await readPatRequest(ctx.credentials, request)
          } catch (error) {
            return failureResponse(error)
          }
          if (!target.ok) return errorResponse(target.message, 400)
          const { site, ref, token, supplied } = target
          let permissions: PatCheckResult
          if (supplied) {
            try {
              const info = await ctx.credentials.describe(ref)
              if (!info.writable) {
                return errorResponse('当前 profile 的凭证服务不可写，无法保存访问令牌', 403)
              }
            } catch (error) {
              return failureResponse(error)
            }
            permissions = await checkPatPermissions(site.baseUrl, token)
          } else {
            permissions = await checkPatPermissions(site.baseUrl, token)
            try {
              const current = await ctx.credentials.resolve(ref)
              if (current?.value !== token) {
                return errorResponse('访问令牌在保存期间发生变化，请重新检查权限', 409)
              }
            } catch (error) {
              return failureResponse(error)
            }
          }
          for (const permission of permissions) {
            if (!permission.required || permission.result.ok) continue
            return errorResponse(permission.result.error, 400)
          }
          let previousToken: string | undefined
          let tokenChanged = false
          if (supplied) {
            try {
              previousToken = (await ctx.credentials.resolve(ref))?.value
              await ctx.credentials.set(ref, token)
              tokenChanged = true
            } catch (error) {
              return failureResponse(error)
            }
          }
          try {
            if (config.baseUrl.get() !== site.baseUrl) {
              await ctx.settings.mutate(name, [
                { op: 'set', path: ['baseUrl'], value: site.baseUrl },
              ])
            }
          } catch (error) {
            if (tokenChanged) {
              try {
                if (previousToken === undefined) await ctx.credentials.unset(ref)
                else await ctx.credentials.set(ref, previousToken)
              } catch {
                // 回滚失败时保持原站点配置，错误信息仍返回给调用方。
              }
            }
            return errorResponse('保存站点地址失败：' + messageOf(error), 500)
          }
          invalidateSnapshots()
          try {
            const current = await ctx.credentials.resolve(ref)
            if (current?.value !== token) {
              return errorResponse('访问令牌在保存期间发生变化，请重新检查权限', 409)
            }
            const info = await ctx.credentials.describe(ref)
            const response: PatSaveResponse = {
              pat: patStatusOf(info),
              baseUrl: site.baseUrl,
              permissions,
            }
            return Response.json(response, { headers: { 'cache-control': 'no-store' } })
          } catch (error) {
            return failureResponse(error)
          }
        },
      }),
    'newapi-stats: pat route',
  )

  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: PAT_CHECK_ROUTE,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          let target: PatRequest
          try {
            target = await readPatRequest(ctx.credentials, request)
          } catch (error) {
            return failureResponse(error)
          }
          if (!target.ok) return errorResponse(target.message, 400)
          const result = await checkPatPermissions(target.site.baseUrl, target.token)
          return Response.json(result, { headers: { 'cache-control': 'no-store' } })
        },
      }),
    'newapi-stats: pat permission route',
  )
}

export {
  checkPatPermissions,
  collectChannelQuotas,
  collectSnapshot,
  trimStatus,
  trimSelf,
  parseQuotaData,
  parseLogSemantics,
  aggregateUsage,
} from './host/newapi.ts'
export type { CacheSemantics, StatusView } from './host/newapi.ts'
export { normalizePat, parsePatSaveBody, patCredentialRef, resolveSiteUrl } from './host/target.ts'
export { isBaseUrlSetting, newApiRootOf, DEFAULT_CURRENCY } from './shared.ts'
export type {
  BalanceState,
  BalanceView,
  ChannelQuotaCardView,
  ChannelQuotasState,
  ChannelQuotasView,
  ChannelQuotaWindowView,
  CurrencyView,
  ModelUsageSeries,
  NewApiSnapshot,
  PatCheckResult,
  PatSaveResponse,
  PatStatusView,
  UsageDay,
  UsageState,
  UsageView,
} from './shared.ts'
