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
import { collectSnapshot, verifyPat } from './host/newapi.ts'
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
  PAT_ROUTE,
  SNAPSHOT_ROUTE,
  URL_SETTING_PATTERN,
  isValidTimeZone,
  parseSchema,
  type NewApiSnapshot,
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
          let rawBody: unknown
          try {
            rawBody = await request.json()
          } catch {
            return errorResponse('请求体不是 JSON', 400)
          }
          let parsed: PatSaveBody
          try {
            parsed = parsePatSaveBody(rawBody)
          } catch (error) {
            return errorResponse(messageOf(error), 400)
          }
          let site: SiteTarget
          try {
            site = resolveSiteUrl(parsed.baseUrl)
          } catch (error) {
            return errorResponse(messageOf(error), 400)
          }
          const ref = patCredentialRef(site.baseUrl)
          const tokenText = parsed.token?.trim()
          let nextToken: string | undefined
          if (tokenText !== undefined && tokenText !== '') {
            try {
              nextToken = normalizePat(parsed.token ?? '')
            } catch (error) {
              return errorResponse(messageOf(error), 400)
            }
          }
          if (nextToken !== undefined) {
            try {
              const info = await ctx.credentials.describe(ref)
              if (!info.writable) {
                return errorResponse('当前 profile 的凭证服务不可写，无法保存访问令牌', 403)
              }
              await verifyPat(site.baseUrl, nextToken)
            } catch (error) {
              return errorResponse(messageOf(error), 400)
            }
          } else {
            const existing = await ctx.credentials.resolve(ref)
            if (existing === undefined) {
              return errorResponse('该站点还没有保存访问令牌，请输入访问令牌', 400)
            }
          }
          let previousToken: string | undefined
          let tokenChanged = false
          if (nextToken !== undefined) {
            try {
              previousToken = (await ctx.credentials.resolve(ref))?.value
              await ctx.credentials.set(ref, nextToken)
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
            const info = await ctx.credentials.describe(ref)
            const response: PatSaveResponse = {
              pat: patStatusOf(info),
              baseUrl: site.baseUrl,
            }
            return Response.json(response, { headers: { 'cache-control': 'no-store' } })
          } catch (error) {
            return failureResponse(error)
          }
        },
      }),
    'newapi-stats: pat route',
  )
}

export {
  collectSnapshot,
  verifyPat,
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
  CurrencyView,
  ModelUsageSeries,
  NewApiSnapshot,
  PatSaveResponse,
  PatStatusView,
  UsageDay,
  UsageState,
  UsageView,
} from './shared.ts'
