/** Agent Claude Code 插件入口：注册 harness adapter。 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { AgentHubService } from '@plusls/dsh-agent-hub'
import { ClaudeCodeAdapter } from './adapter.ts'

export { ClaudeCodeAdapter } from './adapter.ts'
export { discoverClaudeExecutable, type DiscoveredClaude } from './discovery.ts'

export const name = 'dsh-agent-claude-code'
export const inject = ['agentHub']

export interface Config {
  /** 显式 claude 可执行文件；不填时按 PATH 与常见安装目录自动寻找。 */
  readonly executable?: string
}

export const Config = Schema.object({
  executable: Schema.string().description('显式指定 Claude Code CLI 路径；留空自动发现本机安装。'),
})

export async function apply(ctx: Context, config: Config): Promise<void> {
  const hub: AgentHubService = ctx.agentHub
  const adapter = new ClaudeCodeAdapter({
    ...(config.executable === undefined ? {} : { executable: config.executable }),
    warn: message => { ctx.logger.warn(message) },
  })
  const unregister = await hub.registerAdapter(adapter)
  ctx.effect(() => async () => {
    await unregister()
  }, 'agentClaudeCode.adapter')
}