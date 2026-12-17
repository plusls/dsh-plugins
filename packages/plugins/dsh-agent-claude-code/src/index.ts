/** Agent Claude Code 插件入口：按显式实例表注册 harness adapter，并在配置更新时增量同步。 */

import type { Context } from '@deepseek-ai/cordis'
import type { AgentHubService } from '@plusls/dsh-agent-hub'
import type { Config as ClaudeConfig } from './instances.ts'
import { installInstances } from './registrar.ts'

export { Config, type ClaudeInstance, type InstanceOptions } from './instances.ts'
export { ClaudeCodeAdapter } from './adapter.ts'
export { discoverClaudeExecutable, type DiscoveredClaude } from './discovery.ts'

export const name = 'dsh-agent-claude-code'
export const inject = ['agentHub']

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Volatile 配置值已写入运行中的 fiber；事件只派发给所属 fiber。 */
    'loader/volatile-update': (paths: readonly (readonly string[])[]) => void
    /** 通知 Hub 重新读取 adapter 状态缓存。 */
    'agent-hub/adapters-changed': () => void
  }
}

export async function apply(ctx: Context, config: ClaudeConfig): Promise<void> {
  const hub: AgentHubService = ctx.agentHub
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
