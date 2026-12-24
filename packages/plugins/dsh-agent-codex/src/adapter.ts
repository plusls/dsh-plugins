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
  catalogFromModelEntries,
  prepareModelCatalog,
  resolveRequestedModel,
  withExplicitModel,
} from './catalog.ts'
import type {
  CodexCatalogQuery,
  CodexCatalogQueryModel,
  CodexCatalogQueryResult,
} from './catalog-route.ts'
import { instanceEnvironment, type CodexInstance } from './instances.ts'
import {
  parseKnownItem,
  threadItemsListResponseSchema,
  threadListResponseSchema,
  threadReadMetadataResponseSchema,
  threadReadTurnsResponseSchema,
} from './protocol.ts'
import { queryCodexModels } from './query.ts'
import {
  createCodexRuntime,
  openCodexAppServer,
  type CodexAppServer,
  type CodexRuntime,
} from './runtime.ts'
import {
  buildConfig,
  CodexSession,
  nativePersistence,
  readNativeThreadId,
  resolveModeId,
} from './session.ts'
import { agentMessageText, messageOfError, userMessageText } from './translate.ts'

const DISCOVERY_CACHE_MS = 10_000

export type CodexDiscover = (options: {
  readonly explicit?: string
  readonly env: NodeJS.ProcessEnv
  readonly home: string
}) => Promise<DiscoveredCodex>

export interface CatalogQueryContext {
  readonly cwd: string
  readonly baseEnv: NodeJS.ProcessEnv
  readonly home: string
  readonly runtime?: CodexRuntime
  readonly warn?: (message: string) => void
  readonly discover?: CodexDiscover
}

/** 副作用依赖由组合根统一创建，再逐层传给 adapter 与 session。 */
export interface CodexRuntimeAmbient {
  readonly now: () => number
  readonly cwd: () => string
  readonly baseEnv: NodeJS.ProcessEnv
  readonly home: string
  readonly newId: () => string
}

export interface CodexAdapterOptions {
  readonly instance: CodexInstance
  readonly ambient: CodexRuntimeAmbient
  readonly runtime?: CodexRuntime
  readonly warn?: (message: string) => void
  readonly discover?: CodexDiscover
}

function nonEmpty(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

async function withAppServer<T>(
  runtime: CodexRuntime,
  options: {
    readonly executable: string
    readonly env: NodeJS.ProcessEnv
    readonly cwd: string
    readonly warn: (message: string) => void
  },
  signal: AbortSignal | undefined,
  fn: (server: CodexAppServer) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted()
  const server = await openCodexAppServer(runtime, options, signal)
  const onAbort = (): void => {
    void server.close()
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    return await fn(server)
  } finally {
    signal?.removeEventListener('abort', onAbort)
    try {
      await server.close()
    } catch (error: unknown) {
      options.warn('codex: app-server cleanup failed: ' + messageOfError(error))
    }
  }
}

export async function queryCodexCatalog(
  query: CodexCatalogQuery,
  signal: AbortSignal,
  context: CatalogQueryContext,
): Promise<CodexCatalogQueryResult> {
  const runtime = context.runtime ?? createCodexRuntime()
  const warn = context.warn ?? (() => undefined)
  const env = instanceEnvironment({ configDir: query.configDir, env: query.env }, context.baseEnv)
  const discover = context.discover ?? discoverCodexExecutable
  const discovered = await discover({
    ...(query.executable === null ? {} : { explicit: query.executable }),
    env,
    home: context.home,
  })
  signal.throwIfAborted()
  return await withAppServer(
    runtime,
    {
      executable: discovered.executable,
      env,
      cwd: context.cwd,
      warn,
    },
    signal,
    async (server) => {
      const { entries, defaults } = await queryCodexModels(server, context.cwd)
      const catalog = catalogFromModelEntries(entries, defaults)
      const models: CodexCatalogQueryModel[] = catalog.models.map((model) => ({
        id: model.id,
        name: model.name,
        description: model.description,
        reasoningEfforts: [...model.reasoningEfforts],
        defaultReasoningEffort: model.defaultReasoningEffort,
      }))
      return { models, defaultModel: catalog.defaultModelId }
    },
  )
}

export class CodexAdapter implements HarnessAdapter {
  private static readonly EXPERIMENTAL_FEATURES_WARNING =
    '会话 fork 与对话回退目前为实验性能力，语义尚未最终确定，后续可能调整。'
  readonly type = 'codex'
  readonly id: string
  private instance: CodexInstance
  private readonly runtime: CodexRuntime
  private readonly warn: (message: string) => void
  private readonly customDiscover: CodexAdapterOptions['discover']
  private readonly ambient: CodexRuntimeAmbient
  private generation = 0
  private cached:
    | {
        readonly expiresAt: number
        readonly generation: number
        readonly promise: Promise<DiscoveredCodex>
      }
    | undefined

  constructor(options: CodexAdapterOptions) {
    this.id = options.instance.id
    this.instance = options.instance
    this.runtime = options.runtime ?? createCodexRuntime()
    this.warn = options.warn ?? (() => undefined)
    this.customDiscover = options.discover
    this.ambient = options.ambient
  }

  /** 已注册的 adapter 在配置热更新时原地替换实例配置，无需重新注册。 */
  updateInstance(instance: CodexInstance): void {
    if (instance.id !== this.id) {
      throw new TypeError(
        'cannot change Codex adapter id from ' +
          JSON.stringify(this.id) +
          ' to ' +
          JSON.stringify(instance.id),
      )
    }
    this.instance = instance
    this.generation++
    this.cached = undefined
  }

  async status(): Promise<HarnessStatus> {
    const instance = this.instance
    try {
      const discovered = await this.discover(instance)
      const configuredDir =
        instance.configDir ??
        instanceEnvironment(instance, this.ambient.baseEnv)['CODEX_HOME'] ??
        'Codex 默认'
      return {
        available: true,
        warnings: [CodexAdapter.EXPERIMENTAL_FEATURES_WARNING],
        info: [
          { label: '可执行文件', value: discovered.executable, description: null },
          { label: '版本', value: discovered.version, description: null },
          { label: '配置目录', value: configuredDir, description: null },
          {
            label: '默认模型',
            value:
              instance.defaultModel === null ? 'Codex 默认（按配置解析）' : instance.defaultModel,
            description: null,
          },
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
        // fork 与 revertConversation 目前是实验性能力，语义尚未最终确定，通过 status warning 向用户标记。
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

  async describeCatalog(
    request: HarnessCatalogRequest,
    signal: AbortSignal,
  ): Promise<HarnessCatalogInfo> {
    const instance = this.instance
    if (
      request.config.providerOptions !== undefined &&
      Object.keys(request.config.providerOptions).length > 0
    ) {
      throw new TypeError('Codex adapter does not support provider options')
    }
    const mode = resolveModeId(request.config.mode, instance.defaultMode)
    const discovered = await this.discover(instance)
    signal.throwIfAborted()
    return await withAppServer(
      this.runtime,
      {
        executable: discovered.executable,
        env: instanceEnvironment(instance, this.ambient.baseEnv),
        cwd: request.cwd,
        warn: this.warn,
      },
      signal,
      async (server) => {
        const { entries, defaults: configDefaults } = await queryCodexModels(server, request.cwd)
        const parsedCatalog = catalogFromModelEntries(entries, configDefaults)
        const prepared = prepareModelCatalog(parsedCatalog, {
          defaultModel: instance.defaultModel,
          defaultReasoningEfforts: instance.defaultReasoningEfforts,
        })
        let modelCatalog = prepared.catalog
        const modelDefaults = prepared.defaults
        const selectedId =
          request.model === undefined
            ? modelDefaults.defaultModel
            : resolveRequestedModel(modelCatalog, request.model)
        if (!modelCatalog.models.some((model) => model.id === selectedId)) {
          modelCatalog = withExplicitModel(modelCatalog, selectedId)
        }
        const catalog = buildHubCatalog(modelCatalog, modelDefaults)
        const chosen = catalog.models.find((model) => model.id === selectedId)
        if (chosen === undefined)
          throw new Error(
            'Codex model ' + JSON.stringify(selectedId) + ' is missing from the catalog',
          )
        let reasoningEffort: string | null
        if (request.reasoningEffort !== undefined) {
          if (!chosen.reasoningEfforts.some((effort) => effort.id === request.reasoningEffort)) {
            throw new TypeError(
              'unknown Codex reasoning effort ' +
                JSON.stringify(request.reasoningEffort) +
                ' for model ' +
                JSON.stringify(selectedId),
            )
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
      },
    )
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
      baseEnv: this.ambient.baseEnv,
      newId: this.ambient.newId,
      now: this.ambient.now,
    })
  }

  async listSessions(
    request: HarnessListSessionsRequest,
  ): Promise<readonly HarnessSessionSummary[]> {
    const instance = this.instance
    const discovered = await this.discover(instance)
    return await withAppServer(
      this.runtime,
      {
        executable: discovered.executable,
        env: instanceEnvironment(instance, this.ambient.baseEnv),
        cwd: this.ambient.cwd(),
        warn: this.warn,
      },
      undefined,
      async (server) => {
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
          const response = threadListResponseSchema.parse(raw)
          for (const entry of response.data) {
            if (seenIds.has(entry.id)) continue
            seenIds.add(entry.id)
            const title = nonEmpty(entry.name) ?? nonEmpty(entry.preview)
            const description = nonEmpty(entry.preview)
            summaries.push({
              persistence: nativePersistence(entry.id),
              cwd: entry.cwd,
              ...(title === undefined ? {} : { title }),
              ...(description === undefined ? {} : { description }),
              updatedAt: entry.updatedAt,
            })
            if (limit !== undefined && summaries.length >= limit) return summaries
          }
          if (response.nextCursor === null) return summaries
          if (seenCursors.has(response.nextCursor)) {
            throw new Error('Codex thread/list repeated a pagination cursor')
          }
          seenCursors.add(response.nextCursor)
          cursor = response.nextCursor
        }
        return summaries
      },
    )
  }

  async readHistory(persistence: HarnessPersistence): Promise<readonly HarnessHistoryMessage[]> {
    const instance = this.instance
    const threadId = readNativeThreadId(persistence)
    const discovered = await this.discover(instance)
    return await withAppServer(
      this.runtime,
      {
        executable: discovered.executable,
        env: instanceEnvironment(instance, this.ambient.baseEnv),
        cwd: this.ambient.cwd(),
        warn: this.warn,
      },
      undefined,
      async (server) => {
        const rows = await readHistoryItems(server, threadId)
        const history: HarnessHistoryMessage[] = []
        for (const item of rows) {
          const parsed = parseKnownItem(item)
          if (parsed === null) continue
          switch (parsed.type) {
            case 'userMessage': {
              const text = userMessageText(parsed)
              if (text !== null) history.push({ role: 'user', content: [{ type: 'text', text }] })
              break
            }
            case 'agentMessage': {
              const text = agentMessageText(parsed)
              if (text.trim().length > 0)
                history.push({ role: 'assistant', content: [{ type: 'text', text }] })
              break
            }
            default:
              break
          }
        }
        if (history.length === 0) {
          throw new Error('Codex session ' + threadId + ' has no importable text history')
        }
        return history
      },
    )
  }

  async archive(persistence: HarnessPersistence): Promise<void> {
    const threadId = readNativeThreadId(persistence)
    const instance = this.instance
    const discovered = await this.discover(instance)
    await withAppServer(
      this.runtime,
      {
        executable: discovered.executable,
        env: instanceEnvironment(instance, this.ambient.baseEnv),
        cwd: this.ambient.cwd(),
        warn: this.warn,
      },
      undefined,
      async (server) => {
        await server.request('thread/archive', { threadId })
      },
    )
  }

  async unarchive(persistence: HarnessPersistence): Promise<void> {
    const threadId = readNativeThreadId(persistence)
    const instance = this.instance
    const discovered = await this.discover(instance)
    await withAppServer(
      this.runtime,
      {
        executable: discovered.executable,
        env: instanceEnvironment(instance, this.ambient.baseEnv),
        cwd: this.ambient.cwd(),
        warn: this.warn,
      },
      undefined,
      async (server) => {
        await server.request('thread/unarchive', { threadId })
      },
    )
  }

  private discover(instance: CodexInstance): Promise<DiscoveredCodex> {
    const now = this.ambient.now()
    if (
      this.cached !== undefined &&
      this.cached.generation === this.generation &&
      now < this.cached.expiresAt
    ) {
      return this.cached.promise
    }
    const options = {
      ...(instance.executable === null ? {} : { explicit: instance.executable }),
      env: instanceEnvironment(instance, this.ambient.baseEnv),
      home: this.ambient.home,
    }
    const promise =
      this.customDiscover === undefined
        ? discoverCodexExecutable(options)
        : this.customDiscover(options)
    this.cached = { expiresAt: now + DISCOVERY_CACHE_MS, generation: this.generation, promise }
    return promise
  }
}

async function readHistoryItems(server: CodexAppServer, threadId: string): Promise<unknown[]> {
  const metadataRaw = await server.request('thread/read', { threadId, includeTurns: false })
  const metadata = threadReadMetadataResponseSchema.parse(metadataRaw)
  if (metadata.thread.historyMode === 'paginated') {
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
      const response = threadItemsListResponseSchema.parse(raw)
      for (const entry of response.data) items.push(entry.item)
      if (response.nextCursor === null) return items
      if (seenCursors.has(response.nextCursor)) {
        throw new Error('Codex thread/items/list repeated a pagination cursor')
      }
      seenCursors.add(response.nextCursor)
      cursor = response.nextCursor
    }
    throw new Error('Codex thread/items/list pagination exceeded the page limit')
  }
  const raw = await server.request('thread/read', { threadId, includeTurns: true })
  const response = threadReadTurnsResponseSchema.parse(raw)
  const items: unknown[] = []
  for (const turn of response.thread.turns) {
    for (const item of turn.items) items.push(item)
  }
  return items
}
