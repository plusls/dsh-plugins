/** Agent Codex 插件入口：按显式实例表注册 harness adapter，并在配置更新时增量同步。 */

import type { Context } from '@deepseek-ai/cordis'
import type { AgentHubService } from '@plusls/dsh-agent-hub'
import { queryCodexCatalog } from './adapter.ts'
import type { CodexCatalogQuery } from './catalog-route.ts'
import { CATALOG_ROUTE } from './catalog-route.ts'
import { expandHomePath } from './discovery.ts'
import { isEnvKey } from './instance-id.ts'
import type { Config as CodexConfig } from './instances.ts'
import { installInstances } from './registrar.ts'
import { messageOfError } from './translate.ts'

export { Config, type CodexInstance, type InstanceOptions } from './instances.ts'
export { CodexAdapter } from './adapter.ts'
export { discoverCodexExecutable, type DiscoveredCodex } from './discovery.ts'

export const name = 'dsh-agent-codex'
export const inject = ['agentHub']

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Volatile 配置值已写入运行中的 fiber；事件只派发给所属 fiber。 */
    'loader/volatile-update': (paths: readonly (readonly string[])[]) => void
    /** 通知 Hub 重新读取 adapter 状态缓存。 */
    'agent-hub/adapters-changed': () => void
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optionalPath(value: unknown, field: string): string | null {
  if (value === null) return null
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError('Codex catalog query field ' + JSON.stringify(field) + ' must be a path or null')
  }
  return expandHomePath(value.trim())
}

function parseCatalogQuery(body: unknown): CodexCatalogQuery {
  if (!isRecord(body)) throw new TypeError('Codex catalog query must be an object')
  const executable = optionalPath(body['executable'], 'executable')
  const configDir = optionalPath(body['configDir'], 'configDir')
  const rawEnv = body['env']
  if (!isRecord(rawEnv)) throw new TypeError('Codex catalog query env must be an object')
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(rawEnv)) {
    if (!isEnvKey(key) || typeof value !== 'string') {
      throw new TypeError('Codex catalog query env must map environment variable names to strings')
    }
    env[key] = value
  }
  if (configDir !== null && Object.hasOwn(env, 'CODEX_HOME')) {
    throw new TypeError('Codex catalog query cannot combine configDir and CODEX_HOME')
  }
  return { executable, configDir, env }
}

export async function apply(ctx: Context, config: CodexConfig): Promise<void> {
  const hub: AgentHubService = ctx.agentHub
  ctx.inject(['connection'], (scope) => {
    const connection = scope.get('connection')
    if (connection === undefined) return
    scope.effect(() => connection.fetch.register({
      path: CATALOG_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        let body: unknown
        try {
          body = await request.json()
        } catch {
          return Response.json({ error: 'request body is not JSON' }, { status: 400, headers: { 'cache-control': 'no-store' } })
        }
        let query: CodexCatalogQuery
        try {
          query = parseCatalogQuery(body)
        } catch (error: unknown) {
          return Response.json({ error: messageOfError(error) }, { status: 400, headers: { 'cache-control': 'no-store' } })
        }
        try {
          const result = await queryCodexCatalog(query, request.signal, undefined, message => {
            ctx.logger.warn(message)
          })
          return Response.json(result, { headers: { 'cache-control': 'no-store' } })
        } catch (error: unknown) {
          return Response.json({ error: messageOfError(error) }, { status: 500, headers: { 'cache-control': 'no-store' } })
        }
      },
    }), 'agentCodex.catalogRoute')
  })
  await installInstances({
    registerAdapter: adapter => hub.registerAdapter(adapter),
    refreshAdapterStatus: async id => {
      await hub.adapterStatus(id)
      ctx.emit('agent-hub/adapters-changed')
    },
    onVolatileUpdate: listener => ctx.on('loader/volatile-update', listener),
    onDispose: (dispose, label) => { ctx.effect(() => dispose, label) },
    warn: message => { ctx.logger.warn(message) },
    error: message => { ctx.logger.error(message) },
  }, () => config.instances.get())
}
