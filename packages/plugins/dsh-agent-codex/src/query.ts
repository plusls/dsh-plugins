/** Codex app-server 的模型目录与配置默认值查询。 */

import type { CodexConfigDefaults } from './catalog.ts'
import {
  configReadResponseSchema,
  modelListResponseSchema,
  type CodexModelEntry,
} from './protocol.ts'
import type { CodexAppServer } from './runtime.ts'

async function requestAllModels(server: CodexAppServer): Promise<CodexModelEntry[]> {
  const models: CodexModelEntry[] = []
  const seenCursors = new Set<string>()
  let cursor: string | null = null
  for (let page = 0; page < 50; page++) {
    const raw = await server.request('model/list', {
      limit: 100,
      includeHidden: false,
      ...(cursor === null ? {} : { cursor }),
    })
    const response = modelListResponseSchema.parse(raw)
    models.push(...response.data)
    if (response.nextCursor === null) return models
    if (seenCursors.has(response.nextCursor)) {
      throw new Error('Codex model/list repeated a pagination cursor')
    }
    seenCursors.add(response.nextCursor)
    cursor = response.nextCursor
  }
  throw new Error('Codex model/list pagination exceeded the page limit')
}

export async function readCodexConfigDefaults(
  server: CodexAppServer,
  cwd: string,
): Promise<CodexConfigDefaults> {
  const raw = await server.request('config/read', { cwd })
  const response = configReadResponseSchema.parse(raw)
  return {
    model: response.config.model,
    reasoningEffort: response.config.model_reasoning_effort,
  }
}

export async function queryCodexModels(
  server: CodexAppServer,
  cwd: string,
): Promise<{
  readonly entries: readonly CodexModelEntry[]
  readonly defaults: CodexConfigDefaults
}> {
  const defaults = await readCodexConfigDefaults(server, cwd)
  const entries = await requestAllModels(server)
  return { entries, defaults }
}
