/** Agent Hub 宿主插件入口。 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageSqlite from '@deepseek-ai/dsh-storage-sqlite'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import { AgentHubService as AgentHubServiceImpl } from './service.ts'

export * from '../shared/contract.ts'
export * from './shared-skill.ts'
export type {
  AdapterStartHubAgentOptions,
  AgentHubService,
  DescribeCatalogOptions,
  DshStartHubAgentOptions,
  HubAgentSummary,
  HubLiveAgentSummary,
  HubTargetLocation,
  SessionRuntime,
  SessionRuntimeTarget,
  StartHubAgentOptions,
} from './public-service.ts'

export const name = 'dsh-agent-hub'

export interface Config {
  /** Hub 自有 SQLite 数据库文件路径。 */
  readonly path: string
}

export const Config = Schema.object({
  path: Schema.string().required().description('Agent Hub 关系数据的独立 SQLite 数据库文件路径。'),
})

/**
 * 在插件自己的 storage / domain 作用域中挂载独立 SQLite 后端，再把 Hub 服务挂到该域上。
 * 不读取 profile 的 storage backend 或 routes 配置。
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const scope = ctx.isolate('storage').isolate('storageDomain').isolate('storage.backend.sqlite')
  await scope.plugin(Storage)
  await scope.plugin(StorageSqlite, { path: config.path })
  await scope.plugin(StorageDomain, { backend: 'sqlite' })
  await scope.plugin(AgentHubServiceImpl)
}
