/** Agent Codex 插件入口：按显式实例表注册 harness adapter，并在配置更新时增量同步。 */

import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import type { AgentHubService } from '@plusls/dsh-agent-hub'
import { CodexAdapter, queryCodexCatalog, type CodexRuntimeAmbient } from './adapter.ts'
import { CATALOG_ROUTE, codexCatalogQuerySchema, type CodexCatalogQuery } from './catalog-route.ts'
import { expandHomePath } from './discovery.ts'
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

function parseCatalogQuery(body: unknown, home: string): CodexCatalogQuery {
  const parsed = codexCatalogQuerySchema.parse(body)
  return {
    executable: parsed.executable === null ? null : expandHomePath(parsed.executable, home),
    configDir: parsed.configDir === null ? null : expandHomePath(parsed.configDir, home),
    env: parsed.env,
  }
}

export async function apply(ctx: Context, config: CodexConfig): Promise<void> {
  const hub: AgentHubService = ctx.agentHub
  const ambient: CodexRuntimeAmbient = {
    now: Date.now,
    cwd: () => process.cwd(),
    baseEnv: process.env,
    home: homedir(),
    newId: randomUUID,
  }
  ctx.inject(['connection'], (scope) => {
    const connection = scope.connection
    scope.effect(
      () =>
        connection.fetch.register({
          path: CATALOG_ROUTE,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async (request) => {
            let body: unknown
            try {
              body = await request.json()
            } catch {
              return Response.json(
                { error: 'request body is not JSON' },
                { status: 400, headers: { 'cache-control': 'no-store' } },
              )
            }
            let query: CodexCatalogQuery
            try {
              query = parseCatalogQuery(body, ambient.home)
            } catch (error: unknown) {
              return Response.json(
                { error: messageOfError(error) },
                { status: 400, headers: { 'cache-control': 'no-store' } },
              )
            }
            try {
              const result = await queryCodexCatalog(query, request.signal, {
                cwd: ambient.cwd(),
                warn: (message) => {
                  ctx.logger.warn(message)
                },
                baseEnv: ambient.baseEnv,
                home: ambient.home,
              })
              return Response.json(result, { headers: { 'cache-control': 'no-store' } })
            } catch (error: unknown) {
              return Response.json(
                { error: messageOfError(error) },
                { status: 500, headers: { 'cache-control': 'no-store' } },
              )
            }
          },
        }),
      'agentCodex.catalogRoute',
    )
  })
  await installInstances(
    {
      registerAdapter: (adapter) => hub.registerAdapter(adapter),
      refreshAdapterStatus: async (id) => {
        await hub.adapterStatus(id)
        ctx.emit('agent-hub/adapters-changed')
      },
      onVolatileUpdate: (listener) => ctx.on('loader/volatile-update', listener),
      onDispose: (dispose, label) => {
        ctx.effect(() => dispose, label)
      },
      warn: (message) => {
        ctx.logger.warn(message)
      },
      error: (message) => {
        ctx.logger.error(message)
      },
    },
    () => config.instances.get(),
    (instance, warn) => new CodexAdapter({ instance, warn, ambient }),
    ambient.home,
  )
}
