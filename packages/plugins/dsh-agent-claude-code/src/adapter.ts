/** Claude Code HarnessAdapter：本机发现、状态、创建前目录与原生会话导入。 */

import type { PermissionMode, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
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
import { discoverClaudeExecutable, type DiscoveredClaude } from './discovery.ts'
import {
  EFFORT_LEVELS,
  buildHubCatalog,
  isEffortLevel,
  parseModelCatalog,
  prepareModelCatalog,
  resolveRequestedModel,
  withExplicitModel,
} from './catalog.ts'
import type {
  ClaudeCatalogQuery,
  ClaudeCatalogQueryModel,
  ClaudeCatalogQueryResult,
} from './catalog-route.ts'
import { instanceEnvironment, type ClaudeInstance } from './instances.ts'
import { supportsNativeSessionDiscovery } from './instance-id.ts'
import { asRecord } from './record.ts'
import { createClaudeRuntime, type ClaudeRuntime } from './runtime.ts'
import {
  ClaudeCodeSession,
  buildConfig,
  nativePersistence,
  readNativeSessionId,
  resolveMode,
} from './session.ts'
import { messageOfError } from './translate.ts'

const DISCOVERY_CACHE_MS = 10_000

export interface ClaudeCodeAdapterOptions {
  readonly instance: ClaudeInstance
  readonly runtime?: ClaudeRuntime
  readonly warn?: (message: string) => void
  readonly discover?: () => Promise<DiscoveredClaude>
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  return value.trim().length === 0 ? undefined : value
}

function textOfHistoryContent(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const texts: string[] = []
  for (const raw of content) {
    const block = asRecord(raw)
    if (block === undefined) continue
    if (block['type'] !== 'text' || typeof block['text'] !== 'string') continue
    texts.push(block['text'])
  }
  return texts.length === 0 ? undefined : texts.join('\n\n')
}

function historyMessageOf(raw: unknown): HarnessHistoryMessage | undefined {
  const record = asRecord(raw)
  if (record === undefined) return undefined
  const role = record['type']
  if (role !== 'user' && role !== 'assistant') return undefined
  const message = asRecord(record['message'])
  const text = textOfHistoryContent(message?.['content'])
  if (text === undefined || text.trim().length === 0) return undefined
  return { role, content: [{ type: 'text', text }] }
}

async function* pendingInput(signal: AbortSignal): AsyncIterable<SDKUserMessage> {
  signal.throwIfAborted()
  yield await new Promise<never>((_resolve, reject) => {
    signal.addEventListener(
      'abort',
      () => {
        reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
      },
      { once: true },
    )
  })
}

interface ModelQueryStart {
  readonly executable: string
  readonly env: NodeJS.ProcessEnv
  readonly cwd: string
  readonly mode: PermissionMode
  readonly runtime: ClaudeRuntime
  readonly signal: AbortSignal
  readonly warn: (message: string) => void
}

async function queryInitializationModels(options: ModelQueryStart): Promise<unknown> {
  const controller = new AbortController()
  const onAbort = (): void => {
    controller.abort(options.signal.reason)
  }
  options.signal.addEventListener('abort', onAbort, { once: true })
  let query: ReturnType<ClaudeRuntime['query']> | undefined
  try {
    query = options.runtime.query({
      prompt: pendingInput(controller.signal),
      options: {
        abortController: controller,
        pathToClaudeCodeExecutable: options.executable,
        cwd: options.cwd,
        env: options.env,
        settingSources: ['user'],
        settings: { disableAllHooks: true },
        skills: [],
        tools: [],
        strictMcpConfig: true,
        permissionMode: options.mode,
        includePartialMessages: false,
        persistSession: false,
      },
    })
    const initialization = await query.initializationResult()
    const initRecord = asRecord(initialization)
    return initRecord?.['models']
  } finally {
    options.signal.removeEventListener('abort', onAbort)
    controller.abort(new Error('Claude Code catalog query closed'))
    try {
      query?.close()
    } catch (error: unknown) {
      options.warn('claude-code: catalog query close failed: ' + messageOfError(error))
    }
  }
}

/** 给设置页查询草稿实例的模型目录与 Claude Code 默认模型候选；不保存任何配置。 */
export async function queryClaudeCatalog(
  query: ClaudeCatalogQuery,
  signal: AbortSignal,
  runtime: ClaudeRuntime = createClaudeRuntime(),
  warn: (message: string) => void = () => undefined,
  discover: (options: {
    explicit?: string
    env: NodeJS.ProcessEnv
  }) => Promise<DiscoveredClaude> = discoverClaudeExecutable,
): Promise<ClaudeCatalogQueryResult> {
  const env = instanceEnvironment({ configDir: query.configDir, env: query.env })
  const discovered = await discover({
    ...(query.executable === null ? {} : { explicit: query.executable }),
    env,
  })
  signal.throwIfAborted()
  const rawModels = await queryInitializationModels({
    executable: discovered.executable,
    env,
    cwd: process.cwd(),
    mode: 'default',
    runtime,
    signal,
    warn,
  })
  const parsed = parseModelCatalog(rawModels)
  const models: ClaudeCatalogQueryModel[] = parsed.models.map((model) => ({
    id: model.id,
    ...(model.name === undefined ? {} : { name: model.name }),
    ...(model.description === undefined ? {} : { description: model.description }),
    reasoningEfforts: model.reasoningEfforts,
  }))
  const defaultModel = parsed.defaultModelId ?? null
  if (defaultModel !== null && !models.some((model) => model.id === defaultModel)) {
    models.push({ id: defaultModel, reasoningEfforts: [...EFFORT_LEVELS] })
  }
  return { models, defaultModel }
}

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly type = 'claude-code'
  readonly id: string
  private instance: ClaudeInstance
  private readonly runtime: ClaudeRuntime
  private readonly warn: (message: string) => void
  private readonly customDiscover: (() => Promise<DiscoveredClaude>) | undefined
  private generation = 0
  private cached:
    | {
        readonly expiresAt: number
        readonly generation: number
        readonly promise: Promise<DiscoveredClaude>
      }
    | undefined

  constructor(options: ClaudeCodeAdapterOptions) {
    this.id = options.instance.id
    this.instance = options.instance
    this.runtime = options.runtime ?? createClaudeRuntime()
    this.warn = options.warn ?? (() => undefined)
    this.customDiscover = options.discover
  }

  /** 已注册的 adapter 在配置热更新时原地替换实例配置，无需重新注册。 */
  updateInstance(instance: ClaudeInstance): void {
    if (instance.id !== this.id) {
      throw new TypeError(
        'cannot change Claude Code adapter id from ' +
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
      return {
        available: true,
        warnings: [],
        info: [
          { label: '可执行文件', value: discovered.executable, description: null },
          { label: '版本', value: discovered.version, description: null },
          {
            label: '配置目录',
            value:
              instance.configDir ??
              instanceEnvironment(instance)['CLAUDE_CONFIG_DIR'] ??
              'Claude Code 默认',
            description: null,
          },
          {
            label: '默认模型',
            value:
              instance.defaultModel === 'default'
                ? 'Claude Code 默认（未选择具体模型）'
                : instance.defaultModel,
            description: null,
          },
          { label: '默认权限模式', value: instance.defaultMode, description: null },
        ],
      }
    } catch (error: unknown) {
      const message = messageOfError(error)
      return {
        available: false,
        diagnostic: message.length === 0 ? 'Claude Code CLI is unavailable' : message,
        warnings: [],
        info: [],
      }
    }
  }

  async describe(): Promise<HarnessAdapterInfo> {
    const nativeSessionDiscovery = supportsNativeSessionDiscovery(this.instance)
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
        listSessions: nativeSessionDiscovery,
        history: nativeSessionDiscovery,
        configure: true,
        archive: false,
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
      throw new TypeError('Claude Code adapter does not support provider options')
    }
    const mode = resolveMode(request.config.mode, instance.defaultMode)
    const discovered = await this.discover(instance)
    signal.throwIfAborted()
    const rawModels = await queryInitializationModels({
      executable: discovered.executable,
      env: instanceEnvironment(instance),
      cwd: request.cwd,
      mode,
      runtime: this.runtime,
      signal,
      warn: this.warn,
    })
    const parsed = parseModelCatalog(rawModels)
    const prepared = prepareModelCatalog(parsed, {
      defaultModel: instance.defaultModel,
      defaultReasoningEfforts: instance.defaultReasoningEfforts,
    })
    let modelCatalog = prepared.catalog
    const defaults = prepared.defaults
    const selectedId =
      request.model === undefined
        ? defaults.defaultModel
        : resolveRequestedModel(modelCatalog, request.model)
    if (!modelCatalog.models.some((model) => model.id === selectedId)) {
      modelCatalog = withExplicitModel(modelCatalog, selectedId)
    }
    const catalog = buildHubCatalog(modelCatalog, defaults)
    const chosen = catalog.models.find((model) => model.id === selectedId)
    if (chosen === undefined)
      throw new Error(
        'Claude Code model ' + JSON.stringify(selectedId) + ' is missing from the catalog',
      )
    let reasoningEffort: string | null
    if (request.reasoningEffort !== undefined) {
      if (
        !isEffortLevel(request.reasoningEffort) ||
        !chosen.reasoningEfforts.some((effort) => effort.id === request.reasoningEffort)
      ) {
        throw new TypeError(
          'unknown Claude Code reasoning effort ' +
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
  }

  async openSession(launch: HarnessLaunch): Promise<HarnessSession> {
    const instance = this.instance
    const discovered = await this.discover(instance)
    return await ClaudeCodeSession.open({
      launch,
      runtime: this.runtime,
      executable: discovered.executable,
      version: discovered.version,
      instance,
      warn: this.warn,
    })
  }

  async listSessions(
    request: HarnessListSessionsRequest,
  ): Promise<readonly HarnessSessionSummary[]> {
    const sessions = await this.runtime.listSessions({
      ...(request.cwd === undefined ? {} : { dir: request.cwd }),
      includeProgrammatic: true,
    })
    const needle = request.query?.trim().toLowerCase()
    const summaries: HarnessSessionSummary[] = []
    for (const session of sessions) {
      const cwd = nonEmpty(session.cwd) ?? request.cwd
      if (cwd === undefined) continue
      const title = nonEmpty(session.customTitle) ?? nonEmpty(session.summary)
      const description = nonEmpty(session.firstPrompt)
      if (needle !== undefined && needle.length > 0) {
        const haystack = [title, description, session.summary]
          .filter((value): value is string => value !== undefined)
          .join('\n')
          .toLowerCase()
        if (!haystack.includes(needle)) continue
      }
      summaries.push({
        persistence: nativePersistence(session.sessionId),
        cwd,
        ...(title === undefined ? {} : { title }),
        ...(description === undefined ? {} : { description }),
        ...(Number.isFinite(session.lastModified)
          ? { updatedAt: new Date(session.lastModified).toISOString() }
          : {}),
      })
      if (request.limit !== undefined && summaries.length >= request.limit) break
    }
    return summaries
  }

  async readHistory(persistence: HarnessPersistence): Promise<readonly HarnessHistoryMessage[]> {
    const nativeSessionId = readNativeSessionId(persistence)
    const raw = await this.runtime.getSessionMessages(nativeSessionId, {
      includeSystemMessages: false,
    })
    const history: HarnessHistoryMessage[] = []
    for (const entry of raw) {
      const message = historyMessageOf(entry)
      if (message !== undefined) history.push(message)
    }
    if (history.length === 0) {
      throw new Error('Claude Code session ' + nativeSessionId + ' has no importable text history')
    }
    return history
  }

  private discover(instance: ClaudeInstance): Promise<DiscoveredClaude> {
    const now = Date.now()
    if (
      this.cached !== undefined &&
      this.cached.generation === this.generation &&
      now < this.cached.expiresAt
    ) {
      return this.cached.promise
    }
    const promise =
      this.customDiscover === undefined
        ? discoverClaudeExecutable({
            ...(instance.executable === null ? {} : { explicit: instance.executable }),
            env: instanceEnvironment(instance),
          })
        : this.customDiscover()
    this.cached = { expiresAt: now + DISCOVERY_CACHE_MS, generation: this.generation, promise }
    return promise
  }
}
