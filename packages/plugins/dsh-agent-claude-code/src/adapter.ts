/** Claude Code HarnessAdapter：本机发现、状态、创建前目录与原生会话导入。 */

import type { Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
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
import { isEffortLevel, sessionCatalog } from './catalog.ts'
import { asRecord } from './record.ts'
import { createClaudeRuntime, type ClaudeRuntime } from './runtime.ts'
import { ClaudeCodeSession, buildConfig, chooseModel, nativePersistence, readNativeSessionId, resolveMode, sdkEnvironment } from './session.ts'
import { messageOfError } from './translate.ts'

const DISCOVERY_CACHE_MS = 10_000

export interface ClaudeCodeAdapterOptions {
  /** 显式 claude 可执行文件；未指定时自动发现。 */
  readonly executable?: string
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
    signal.addEventListener('abort', () => { reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')) }, { once: true })
  })
}

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly type = 'claude-code'
  readonly id = 'claude-code'
  private readonly runtime: ClaudeRuntime
  private readonly warn: (message: string) => void
  private readonly discoverImpl: () => Promise<DiscoveredClaude>
  private cached: { readonly expiresAt: number; readonly promise: Promise<DiscoveredClaude> } | undefined

  constructor(options: ClaudeCodeAdapterOptions = {}) {
    this.runtime = options.runtime ?? createClaudeRuntime()
    this.warn = options.warn ?? (() => undefined)
    this.discoverImpl = options.discover ?? (() => discoverClaudeExecutable(
      options.executable === undefined ? {} : { explicit: options.executable },
    ))
  }

  async status(): Promise<HarnessStatus> {
    try {
      const discovered = await this.discover()
      return {
        available: true,
        warnings: [],
        info: [
          { label: '可执行文件', value: discovered.executable, description: null },
          { label: '版本', value: discovered.version, description: null },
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
    return {
      protocolVersion: HARNESS_PROTOCOL_VERSION,
      displayName: 'Claude Code',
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
        archive: false,
        describeCatalog: true,
        inputs: ['text', 'image'],
      },
    }
  }

  async describeCatalog(request: HarnessCatalogRequest, signal: AbortSignal): Promise<HarnessCatalogInfo> {
    if (request.config.providerOptions !== undefined && Object.keys(request.config.providerOptions).length > 0) {
      throw new TypeError('Claude Code adapter does not support provider options')
    }
    const mode = resolveMode(request.config.mode)
    const discovered = await this.discover()
    signal.throwIfAborted()
    const controller = new AbortController()
    const onAbort = (): void => { controller.abort(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
    let query: ReturnType<ClaudeRuntime['query']> | undefined
    try {
      const options: Options = {
        abortController: controller,
        pathToClaudeCodeExecutable: discovered.executable,
        cwd: request.cwd,
        env: sdkEnvironment(),
        settingSources: ['user'],
        settings: { disableAllHooks: true },
        skills: [],
        tools: [],
        strictMcpConfig: true,
        permissionMode: mode,
        includePartialMessages: false,
        persistSession: false,
      }
      query = this.runtime.query({ prompt: pendingInput(controller.signal), options })
      const initialization = await query.initializationResult()
      const initRecord = asRecord(initialization)
      const catalog = sessionCatalog(initRecord?.['models'])
      const selected = chooseModel(catalog.models, request.model)
      const chosen = catalog.models.find(model => model.id === selected.model)
      if (chosen === undefined) throw new Error('Claude Code model ' + JSON.stringify(selected.model) + ' is missing from the catalog')
      let reasoningEffort: string | null
      if (request.reasoningEffort !== undefined) {
        if (!isEffortLevel(request.reasoningEffort)
          || !chosen.reasoningEfforts.some(effort => effort.id === request.reasoningEffort)) {
          throw new TypeError('unknown Claude Code reasoning effort ' + JSON.stringify(request.reasoningEffort) + ' for model ' + JSON.stringify(selected.model))
        }
        reasoningEffort = request.reasoningEffort
      } else {
        reasoningEffort = chosen.defaultReasoningEffort
      }
      return {
        config: buildConfig(selected.model, reasoningEffort, mode),
        catalog,
        commands: [],
        skills: [],
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      controller.abort(new Error('Claude Code catalog query closed'))
      try { query?.close() } catch (error: unknown) {
        this.warn('claude-code: catalog query close failed: ' + messageOfError(error))
      }
    }
  }

  async openSession(launch: HarnessLaunch): Promise<HarnessSession> {
    const discovered = await this.discover()
    return await ClaudeCodeSession.open({
      launch,
      runtime: this.runtime,
      executable: discovered.executable,
      version: discovered.version,
      warn: this.warn,
    })
  }

  async listSessions(request: HarnessListSessionsRequest): Promise<readonly HarnessSessionSummary[]> {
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
        const haystack = [title, description, session.summary].filter((value): value is string => value !== undefined).join('\n').toLowerCase()
        if (!haystack.includes(needle)) continue
      }
      summaries.push({
        persistence: nativePersistence(session.sessionId),
        cwd,
        ...(title === undefined ? {} : { title }),
        ...(description === undefined ? {} : { description }),
        ...(Number.isFinite(session.lastModified) ? { updatedAt: new Date(session.lastModified).toISOString() } : {}),
      })
      if (request.limit !== undefined && summaries.length >= request.limit) break
    }
    return summaries
  }

  async readHistory(persistence: HarnessPersistence): Promise<readonly HarnessHistoryMessage[]> {
    const nativeSessionId = readNativeSessionId(persistence)
    const raw = await this.runtime.getSessionMessages(nativeSessionId, { includeSystemMessages: false })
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

  private discover(): Promise<DiscoveredClaude> {
    const now = Date.now()
    if (this.cached !== undefined && now < this.cached.expiresAt) return this.cached.promise
    const promise = this.discoverImpl()
    this.cached = { expiresAt: now + DISCOVERY_CACHE_MS, promise }
    return promise
  }
}