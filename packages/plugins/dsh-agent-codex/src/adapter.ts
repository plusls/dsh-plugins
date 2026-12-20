/** Codex HarnessAdapter：本机发现、状态、创建前目录、原生会话导入与生命周期。 */

import type {
  HarnessAdapter,
  HarnessAdapterInfo,
  HarnessCatalogInfo,
  HarnessCatalogRequest,
  HarnessHistoryMessage,
  HarnessLaunch,
  HarnessListSessionsRequest,
  HarnessPersistence,
  HarnessSession,
  HarnessSessionSummary,
  HarnessStatus,
} from '@plusls/dsh-agent-hub'
import { HARNESS_PROTOCOL_VERSION } from '@plusls/dsh-agent-hub'
import { discoverCodexExecutable, type DiscoveredCodex } from './discovery.ts'
import {
  buildHubCatalog,
  EFFORT_LEVELS,
  parseModelCatalog,
  prepareModelCatalog,
  resolveRequestedModel,
  withExplicitModel,
  type CodexModelCatalog,
} from './catalog.ts'
import type { CodexCatalogQuery, CodexCatalogQueryModel, CodexCatalogQueryResult } from './catalog-route.ts'
import { instanceEnvironment, type CodexInstance } from './instances.ts'
import { queryCodexModels } from './query.ts'
import { asRecord } from './record.ts'
import { createCodexRuntime, openCodexAppServer, type CodexAppServer, type CodexRuntime } from './runtime.ts'
import { buildConfig, CodexSession, nativePersistence, readNativeThreadId, resolveModeId } from './session.ts'
import { agentMessageText, messageOfError, userMessageText } from './translate.ts'

const DISCOVERY_CACHE_MS = 10_000

export interface CodexAdapterOptions {
  readonly instance: CodexInstance
  readonly runtime?: CodexRuntime
  readonly warn?: (message: string) => void
  readonly discover?: () => Promise<DiscoveredCodex>
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  return value.trim().length === 0 ? undefined : value
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function withAppServer<T>(
  runtime: CodexRuntime,
  options: { readonly executable: string; readonly env: NodeJS.ProcessEnv; readonly cwd: string; readonly warn: (message: string) => void },
  signal: AbortSignal | undefined,
  fn: (server: CodexAppServer) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted()
  const server = await openCodexAppServer(runtime, options)
  const onAbort = (): void => { void server.close() }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    signal?.throwIfAborted()
    return await fn(server)
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await server.close().catch(() => undefined)
  }
}

function parseCatalogWithDefaults(rawModels: readonly unknown[], defaultsModel: string | undefined): CodexModelCatalog {
  return parseModelCatalog(rawModels, defaultsModel)
}

export async function queryCodexCatalog(
  query: CodexCatalogQuery,
  signal: AbortSignal,
  runtime: CodexRuntime = createCodexRuntime(),
  warn: (message: string) => void = () => undefined,
  discover: (options: { explicit?: string; env: NodeJS.ProcessEnv }) => Promise<DiscoveredCodex> = discoverCodexExecutable,
): Promise<CodexCatalogQueryResult> {
  const env = instanceEnvironment({ configDir: query.configDir, env: query.env })
  const discovered = await discover({
    ...(query.executable === null ? {} : { explicit: query.executable }),
    env,
  })
  signal.throwIfAborted()
  return await withAppServer(runtime, {
    executable: discovered.executable,
    env,
    cwd: process.cwd(),
    warn,
  }, signal, async server => {
    const { rawModels, defaults } = await queryCodexModels(server, process.cwd())
    const parsed = parseCatalogWithDefaults(rawModels, defaults.model)
    const models: CodexCatalogQueryModel[] = parsed.models.map(model => ({
      id: model.id,
      ...(model.name === undefined ? {} : { name: model.name }),
      ...(model.description === undefined ? {} : { description: model.description }),
      reasoningEfforts: [...model.reasoningEfforts],
    }))
    const defaultModel = defaults.model ?? parsed.defaultModelId ?? null
    if (defaultModel !== null && !models.some(model => model.id === defaultModel)) {
      models.push({ id: defaultModel, reasoningEfforts: [...EFFORT_LEVELS] })
    }
    return { models, defaultModel }
  })
}

export class CodexAdapter implements HarnessAdapter {
  readonly type = 'codex'
  readonly id: string
  private instance: CodexInstance
  private readonly runtime: CodexRuntime
  private readonly warn: (message: string) => void
  private readonly customDiscover: (() => Promise<DiscoveredCodex>) | undefined
  private generation = 0
  private cached: { readonly expiresAt: number; readonly generation: number; readonly promise: Promise<DiscoveredCodex> } | undefined

  constructor(options: CodexAdapterOptions) {
    this.id = options.instance.id
    this.instance = options.instance
    this.runtime = options.runtime ?? createCodexRuntime()
    this.warn = options.warn ?? (() => undefined)
    this.customDiscover = options.discover
  }

  /** 已注册的 adapter 在配置热更新时原地替换实例配置，无需重新注册。 */
  updateInstance(instance: CodexInstance): void {
    if (instance.id !== this.id) {
      throw new TypeError('cannot change Codex adapter id from ' + JSON.stringify(this.id) + ' to ' + JSON.stringify(instance.id))
    }
    this.instance = instance
    this.generation++
    this.cached = undefined
  }

  async status(): Promise<HarnessStatus> {
    const instance = this.instance
    try {
      const discovered = await this.discover(instance)
      return {
        available: true,
        warnings: [],
        info: [
          { label: '可执行文件', value: discovered.executable, description: null },
          { label: '版本', value: discovered.version, description: null },
          { label: '配置目录', value: instance.configDir ?? instanceEnvironment(instance)['CODEX_HOME'] ?? 'Codex 默认', description: null },
          { label: '默认模型', value: instance.defaultModel === 'default' ? 'Codex 默认（按配置解析）' : instance.defaultModel, description: null },
          { label: '默认权限模式', value: instance.defaultMode, description: null },
        ],
      }
    } catch (error: unknown) {
      const message = messageOfError(error)
      return {
        available: false,
        diagnostic: message.length === 0 ? 'Codex CLI is unavailable' : message,
        warnings: [],
        info: [],
      }
    }
  }

  async describe(): Promise<HarnessAdapterInfo> {
    return {
      protocolVersion: HARNESS_PROTOCOL_VERSION,
      displayName: this.instance.displayName,
      capabilities: {
        steer: true,
        modelSwitch: true,
        modes: true,
        resume: true,
        fork: true,
        revertConversation: true,
        streaming: true,
        timeline: false,
        externalTools: true,
        commands: false,
        skills: false,
        listSessions: true,
        history: true,
        configure: true,
        archive: true,
        describeCatalog: true,
        inputs: ['text', 'image'],
      },
    }
  }

  async describeCatalog(request: HarnessCatalogRequest, signal: AbortSignal): Promise<HarnessCatalogInfo> {
    const instance = this.instance
    if (request.config.providerOptions !== undefined && Object.keys(request.config.providerOptions).length > 0) {
      throw new TypeError('Codex adapter does not support provider options')
    }
    const mode = resolveModeId(request.config.mode, instance.defaultMode)
    const discovered = await this.discover(instance)
    signal.throwIfAborted()
    return await withAppServer(this.runtime, {
      executable: discovered.executable,
      env: instanceEnvironment(instance),
      cwd: request.cwd,
      warn: this.warn,
    }, signal, async server => {
      const { rawModels, defaults: configDefaults } = await queryCodexModels(server, request.cwd)
      const parsedCatalog = parseCatalogWithDefaults(rawModels, configDefaults.model)
      const prepared = prepareModelCatalog(parsedCatalog, {
        defaultModel: instance.defaultModel,
        defaultReasoningEfforts: instance.defaultReasoningEfforts,
      })
      let modelCatalog = prepared.catalog
      const modelDefaults = prepared.defaults
      const selectedId = request.model === undefined
        ? modelDefaults.defaultModel
        : resolveRequestedModel(modelCatalog, request.model)
      if (!modelCatalog.models.some(model => model.id === selectedId)) {
        modelCatalog = withExplicitModel(modelCatalog, selectedId)
      }
      const catalog = buildHubCatalog(modelCatalog, modelDefaults)
      const chosen = catalog.models.find(model => model.id === selectedId)
      if (chosen === undefined) throw new Error('Codex model ' + JSON.stringify(selectedId) + ' is missing from the catalog')
      let reasoningEffort: string | null
      if (request.reasoningEffort !== undefined) {
        if (!chosen.reasoningEfforts.some(effort => effort.id === request.reasoningEffort)) {
          throw new TypeError('unknown Codex reasoning effort ' + JSON.stringify(request.reasoningEffort) + ' for model ' + JSON.stringify(selectedId))
        }
        reasoningEffort = request.reasoningEffort
      } else {
        reasoningEffort = chosen.defaultReasoningEffort
      }
      return {
        config: buildConfig(selectedId, reasoningEffort, mode),
        catalog,
        commands: [],
        skills: [],
      }
    })
  }

  async openSession(launch: HarnessLaunch): Promise<HarnessSession> {
    const instance = this.instance
    const discovered = await this.discover(instance)
    return await CodexSession.open({
      launch,
      runtime: this.runtime,
      executable: discovered.executable,
      version: discovered.version,
      instance,
      warn: this.warn,
    })
  }

  async listSessions(request: HarnessListSessionsRequest): Promise<readonly HarnessSessionSummary[]> {
    const instance = this.instance
    const discovered = await this.discover(instance)
    return await withAppServer(this.runtime, {
      executable: discovered.executable,
      env: instanceEnvironment(instance),
      cwd: process.cwd(),
      warn: this.warn,
    }, undefined, async server => {
      const summaries: HarnessSessionSummary[] = []
      const seenIds = new Set<string>()
      const seenCursors = new Set<string>()
      let cursor: string | null = null
      const limit = request.limit
      const query = nonEmpty(request.query)
      for (let page = 0; page < 50; page++) {
        const raw = await server.request('thread/list', {
          limit: limit === undefined ? 100 : Math.min(100, Math.max(1, limit - summaries.length)),
          sortKey: 'updated_at',
          sortDirection: 'desc',
          ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
          ...(query === undefined ? {} : { searchTerm: query }),
          ...(cursor === null ? {} : { cursor }),
        })
        const record = asRecord(raw)
        if (record === undefined) throw new TypeError('Codex thread/list returned a non-object response')
        const data = record['data']
        if (!Array.isArray(data)) throw new TypeError('Codex thread/list response has no data array')
        for (const entry of data) {
          if (!isRecord(entry)) continue
          const threadId = typeof entry['id'] === 'string' && entry['id'].length > 0 ? entry['id'] : undefined
          if (threadId === undefined || seenIds.has(threadId)) continue
          seenIds.add(threadId)
          const cwd = (typeof entry['cwd'] === 'string' && entry['cwd'].length > 0 ? entry['cwd'] : undefined) ?? request.cwd
          if (cwd === undefined) continue
          const title = nonEmpty(typeof entry['name'] === 'string' ? entry['name'] : undefined)
            ?? nonEmpty(typeof entry['preview'] === 'string' ? entry['preview'] : undefined)
          const description = nonEmpty(typeof entry['preview'] === 'string' ? entry['preview'] : undefined)
          const updatedAt = typeof entry['updatedAt'] === 'number' && Number.isFinite(entry['updatedAt'])
            ? new Date(entry['updatedAt'] * 1000).toISOString()
            : undefined
          summaries.push({
            persistence: nativePersistence(threadId),
            cwd,
            ...(title === undefined ? {} : { title }),
            ...(description === undefined ? {} : { description }),
            ...(updatedAt === undefined ? {} : { updatedAt }),
          })
          if (limit !== undefined && summaries.length >= limit) return summaries
        }
        const next = record['nextCursor']
        if (typeof next !== 'string' || next.length === 0) break
        if (seenCursors.has(next)) break
        seenCursors.add(next)
        cursor = next
      }
      return summaries
    })
  }

  async readHistory(persistence: HarnessPersistence): Promise<readonly HarnessHistoryMessage[]> {
    const instance = this.instance
    const threadId = readNativeThreadId(persistence)
    const discovered = await this.discover(instance)
    return await withAppServer(this.runtime, {
      executable: discovered.executable,
      env: instanceEnvironment(instance),
      cwd: process.cwd(),
      warn: this.warn,
    }, undefined, async server => {
      const rows = await readHistoryItems(server, threadId)
      const history: HarnessHistoryMessage[] = []
      for (const item of rows) {
        const record = asRecord(item)
        if (record === undefined) continue
        const type = record['type']
        if (type === 'userMessage') {
          const text = userMessageText(record)
          if (text !== undefined) history.push({ role: 'user', content: [{ type: 'text', text }] })
        } else if (type === 'agentMessage') {
          const text = agentMessageText(record)
          if (text !== undefined && text.trim().length > 0) history.push({ role: 'assistant', content: [{ type: 'text', text }] })
        }
      }
      if (history.length === 0) {
        throw new Error('Codex session ' + threadId + ' has no importable text history')
      }
      return history
    })
  }

  async archive(persistence: HarnessPersistence): Promise<void> {
    const threadId = readNativeThreadId(persistence)
    const instance = this.instance
    const discovered = await this.discover(instance)
    await withAppServer(this.runtime, {
      executable: discovered.executable,
      env: instanceEnvironment(instance),
      cwd: process.cwd(),
      warn: this.warn,
    }, undefined, async server => {
      await server.request('thread/archive', { threadId })
    })
  }

  async unarchive(persistence: HarnessPersistence): Promise<void> {
    const threadId = readNativeThreadId(persistence)
    const instance = this.instance
    const discovered = await this.discover(instance)
    await withAppServer(this.runtime, {
      executable: discovered.executable,
      env: instanceEnvironment(instance),
      cwd: process.cwd(),
      warn: this.warn,
    }, undefined, async server => {
      await server.request('thread/unarchive', { threadId })
    })
  }

  private discover(instance: CodexInstance): Promise<DiscoveredCodex> {
    const now = Date.now()
    if (this.cached !== undefined && this.cached.generation === this.generation && now < this.cached.expiresAt) {
      return this.cached.promise
    }
    const promise = this.customDiscover === undefined
      ? discoverCodexExecutable({
        ...(instance.executable === null ? {} : { explicit: instance.executable }),
        env: instanceEnvironment(instance),
      })
      : this.customDiscover()
    this.cached = { expiresAt: now + DISCOVERY_CACHE_MS, generation: this.generation, promise }
    return promise
  }
}

async function readHistoryItems(server: CodexAppServer, threadId: string): Promise<unknown[]> {
  const metadata = await server.request('thread/read', { threadId, includeTurns: false })
  const metadataThread = asRecord(metadata)?.['thread']
  const historyMode = isRecord(metadataThread) ? metadataThread['historyMode'] : undefined
  if (historyMode === 'paginated') {
    const items: unknown[] = []
    const seenCursors = new Set<string>()
    let cursor: string | null = null
    for (let page = 0; page < 200; page++) {
      const raw = await server.request('thread/items/list', {
        threadId,
        limit: 100,
        sortDirection: 'asc',
        ...(cursor === null ? {} : { cursor }),
      })
      const record = asRecord(raw)
      if (record === undefined) throw new TypeError('Codex thread/items/list returned a non-object response')
      const data = record['data']
      if (!Array.isArray(data)) throw new TypeError('Codex thread/items/list response has no data array')
      for (const row of data) {
        const entry = asRecord(row)
        if (entry !== undefined && entry['item'] !== undefined) items.push(entry['item'])
      }
      const next = record['nextCursor']
      if (typeof next !== 'string' || next.length === 0) return items
      if (seenCursors.has(next)) throw new Error('Codex thread/items/list repeated a pagination cursor')
      seenCursors.add(next)
      cursor = next
    }
    throw new Error('Codex thread/items/list pagination exceeded the page limit')
  }
  const raw = await server.request('thread/read', { threadId, includeTurns: true })
  const thread = asRecord(raw)?.['thread']
  const turns = isRecord(thread) ? thread['turns'] : undefined
  if (!Array.isArray(turns)) return []
  const items: unknown[] = []
  for (const turn of turns) {
    const turnRecord = asRecord(turn)
    const turnItems = turnRecord === undefined ? undefined : turnRecord['items']
    if (Array.isArray(turnItems)) items.push(...turnItems)
  }
  return items
}