/** Codex HarnessSession：app-server 进程、事件翻译与 DSH 会话契约。 */

import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readSharedSkill,
  type ContentBlock,
  type ExternalToolCall,
  type ExternalToolOutcome,
  type HarnessActivity,
  type HarnessConfigChanges,
  type HarnessConfigState,
  type HarnessEvent,
  type HarnessInput,
  type HarnessInputMode,
  type HarnessLaunch,
  type HarnessPersistence,
  type HarnessSendContext,
  type HarnessSession,
  type HarnessSessionInfo,
  type HarnessSharedSkill,
} from '@plusls/dsh-agent-hub'
import {
  buildHubCatalog,
  defaultReasoningEffortOf,
  modeDefinitionOf,
  parseModelCatalog,
  prepareModelCatalog,
  resolveCodexModelId,
  resolveRequestedModel,
  sandboxPolicyFor,
  withExplicitModel,
  isModeId,
  type CodexModeId,
} from './catalog.ts'
import { instanceEnvironment, type CodexInstance } from './instances.ts'
import { handleCodexServerRequest } from './permissions.ts'
import { queryCodexModels } from './query.ts'
import { asRecord } from './record.ts'
import { openCodexAppServer, type CodexAppServer, type CodexExitInfo, type CodexRuntime } from './runtime.ts'
import { LaunchToolBridge, type DshToolCall } from './tools.ts'
import {
  addUsage,
  agentMessagePhase,
  agentMessageText,
  externalToolResultFor,
  messageOfError,
  parseTokenUsage,
  reasoningText,
  toolCallBlockOf,
  toolCallFromItem,
  toolResultFromItem,
  translateTurnEnd,
} from './translate.ts'

const PERSISTENCE_VERSION = 1

type AssistantUsage = NonNullable<Extract<HarnessEvent, { type: 'assistant' }>['usage']>

type RevertToken = { readonly version: 1; readonly lastTurnId: string }

export interface MountedSharedSkill {
  readonly path: string
  dispose: () => Promise<void>
}

async function mountSharedSkill(skill: HarnessSharedSkill): Promise<MountedSharedSkill> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(skill.name)) {
    throw new TypeError('invalid shared DSH skill name: ' + JSON.stringify(skill.name))
  }
  const root = await mkdtemp(join(tmpdir(), 'dsh-agent-codex-skill-'))
  const dispose = async (): Promise<void> => { await rm(root, { recursive: true, force: true }) }
  try {
    await mkdir(join(root, skill.name), { recursive: true })
    await writeFile(join(root, skill.name, 'SKILL.md'), skill.content)
    return { path: root, dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}

export interface NativeSessionHandle {
  readonly threadId: string
  readonly explicitModels: readonly string[]
}

export function nativePersistence(threadId: string, explicitModels: readonly string[] = []): HarnessPersistence {
  return {
    version: PERSISTENCE_VERSION,
    data: explicitModels.length === 0 ? { threadId } : { threadId, models: [...explicitModels] },
  }
}

export function readNativeSession(state: HarnessPersistence | null | undefined): NativeSessionHandle {
  if (state === undefined || state === null) {
    throw new Error('Codex native session handle is missing; the Session cannot be resumed')
  }
  if (state.version !== PERSISTENCE_VERSION) {
    throw new Error('unsupported Codex native session handle version ' + String(state.version))
  }
  const data = asRecord(state.data)
  const threadId = data === undefined ? undefined : data['threadId']
  if (typeof threadId !== 'string' || threadId.length === 0) {
    throw new TypeError('Codex native session handle has no threadId')
  }
  const rawModels = data?.['models']
  if (rawModels !== undefined
    && (!Array.isArray(rawModels) || rawModels.some(value => typeof value !== 'string' || value.length === 0))) {
    throw new TypeError('Codex native session handle has invalid models')
  }
  return { threadId, explicitModels: rawModels === undefined ? [] : [...new Set(rawModels)] }
}

export function readNativeThreadId(state: HarnessPersistence | null | undefined): string {
  return readNativeSession(state).threadId
}

function readRevertToken(raw: unknown): RevertToken {
  const record = asRecord(raw)
  const version = record?.['version']
  const lastTurnId = record?.['lastTurnId']
  if (version !== 1 || typeof lastTurnId !== 'string' || lastTurnId.length === 0) {
    throw new TypeError('Codex revert token must be { version: 1, lastTurnId: string }')
  }
  return { version: 1, lastTurnId }
}

export function resolveModeId(value: string | null | undefined, fallback: CodexModeId): CodexModeId {
  if (value === undefined || value === null) return fallback
  if (!isModeId(value)) throw new TypeError('unknown Codex mode ' + JSON.stringify(value))
  return value
}

export interface CodexConfigState extends HarnessConfigState {
  readonly mode: CodexModeId
}

export function buildConfig(model: string, reasoningEffort: string | null, mode: CodexModeId): CodexConfigState {
  return {
    model,
    providerOptions: {},
    reasoningEffort,
    mode,
  }
}

export interface CodexSessionStart {
  readonly launch: HarnessLaunch
  readonly runtime: CodexRuntime
  readonly executable: string
  readonly version: string
  readonly instance: CodexInstance
  readonly warn: (message: string) => void
}

interface PendingAssistant {
  readonly itemId: string
  readonly text: string
  readonly phase: string | null
}

interface ActiveTurn {
  readonly turnId: string
  readonly model: string
  nativeTurnId: string | undefined
  readonly turnWaiters: ((turnId: string | undefined) => void)[]
  cancelRequested: boolean
  cancelSettled?: Promise<void>
  cancelError?: unknown
  resolveCancel?: () => void
  pendingAssistant: PendingAssistant | undefined
  pendingReasoning: ContentBlock[]
  pendingUsage: AssistantUsage | undefined
  emittedFinalAnswer: boolean
  planText: string | undefined
  externalToolCalls: Map<string, ExternalToolCallState>
  dshToolCallIds: Set<string>
  streamBlocks: Map<string, number>
  nextStreamIndex: number
}

interface ExternalToolCallState {
  readonly call: ExternalToolCall
  finished: boolean
}

interface EventQueue extends AsyncIterableIterator<HarnessEvent> {
  push: (event: HarnessEvent) => void
  close: () => void
}

class AsyncQueue<T> implements AsyncIterableIterator<T> {
  private readonly items: T[] = []
  private readonly waiters: ((result: IteratorResult<T>) => void)[] = []
  private closed = false

  push(item: T): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter({ value: item, done: false })
    else this.items.push(item)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true })
  }

  next(): Promise<IteratorResult<T>> {
    const item = this.items.shift()
    if (item !== undefined) return Promise.resolve({ value: item, done: false })
    if (this.closed) return Promise.resolve({ value: undefined, done: true })
    return new Promise(resolve => { this.waiters.push(resolve) })
  }

  return(): Promise<IteratorResult<T>> {
    this.close()
    return Promise.resolve({ value: undefined, done: true })
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<T> { return this }
}

function extensionOfMediaType(mediaType: string): string {
  switch (mediaType.toLowerCase()) {
    case 'image/png': return 'png'
    case 'image/jpeg':
    case 'image/jpg': return 'jpg'
    case 'image/gif': return 'gif'
    case 'image/webp': return 'webp'
    default: return 'img'
  }
}

function stringValue(record: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export class CodexSession implements HarnessSession {
  private readonly server: CodexAppServer
  private readonly toolBridge: LaunchToolBridge
  private readonly eventQueue: EventQueue = new AsyncQueue<HarnessEvent>()
  private readonly launch: HarnessLaunch
  private readonly warn: (message: string) => void
  private readonly disposeSharedSkill: () => Promise<void>
  private readonly nativeThreadId: string
  private readonly defaultMode: CodexModeId
  private readonly lifetimeAbort = (): void => { void this.dispose() }
  private readonly warnedMessages = new Set<string>()
  private catalog: HarnessSessionInfo['catalog']
  private configValue: CodexConfigState
  private reportedCwd: string
  private activeTurn: ActiveTurn | undefined
  private pendingInject: Record<string, unknown>[] = []
  private mediaDir: string | undefined
  private mediaDirPromise: Promise<string> | undefined
  private disposed = false
  private disposePromise: Promise<void> | undefined

  private constructor(init: {
    readonly launch: HarnessLaunch
    readonly server: CodexAppServer
    readonly toolBridge: LaunchToolBridge
    readonly warn: (message: string) => void
    readonly disposeSharedSkill: () => Promise<void>
    readonly nativeThreadId: string
    readonly catalog: HarnessSessionInfo['catalog']
    readonly config: CodexConfigState
    readonly defaultMode: CodexModeId
  }) {
    this.launch = init.launch
    this.server = init.server
    this.toolBridge = init.toolBridge
    this.warn = init.warn
    this.disposeSharedSkill = init.disposeSharedSkill
    this.nativeThreadId = init.nativeThreadId
    this.catalog = init.catalog
    this.configValue = init.config
    this.defaultMode = init.defaultMode
    this.reportedCwd = init.launch.cwd
    this.server.onNotification((method, params) => { this.handleNotification(method, params) })
    this.server.onExit(info => { this.handleServerExit(info) })
    this.toolBridge.setDshToolCallHandler(async call => { await this.handleDshToolCall(call) })
    if (this.launch.signal.aborted) void this.dispose()
    else this.launch.signal.addEventListener('abort', this.lifetimeAbort, { once: true })
  }

  /** 打开一个原生 Codex thread，读取目录并应用 launch 的选择。 */
  static async open(init: CodexSessionStart): Promise<CodexSession> {
    const { launch, runtime, executable, version, instance, warn } = init
    if (launch.config.providerOptions !== undefined && Object.keys(launch.config.providerOptions).length > 0) {
      throw new TypeError('Codex adapter does not support provider options')
    }
    const initialMode = resolveModeId(launch.config.mode, instance.defaultMode)
    const modeDef = modeDefinitionOf(initialMode)
    const stored = await launch.persistence.read()
    const origin = launch.origin
    let parentThreadId: string | undefined
    let lastTurnId: string | undefined
    let preservedModels: readonly string[] = []
    let writeHandle = false
    switch (origin.kind) {
      case 'create':
        writeHandle = true
        break
      case 'resume':
      case 'import': {
        const handle = readNativeSession(stored)
        parentThreadId = handle.threadId
        preservedModels = handle.explicitModels
        break
      }
      case 'fork': {
        const handle = readNativeSession(stored)
        parentThreadId = handle.threadId
        preservedModels = handle.explicitModels
        writeHandle = true
        break
      }
      case 'revert': {
        const handle = readNativeSession(stored)
        parentThreadId = handle.threadId
        preservedModels = handle.explicitModels
        lastTurnId = readRevertToken(origin.token).lastTurnId
        writeHandle = true
        break
      }
      default: {
        const exhaustive: never = origin
        throw new Error('unknown Codex launch origin ' + String(exhaustive))
      }
    }
    if (launch.signal.aborted) throw new Error('Codex session start was aborted')

    const toolBridge = new LaunchToolBridge(launch, warn)
    let mountedSkill: MountedSharedSkill | undefined
    let server: CodexAppServer | undefined
    let session: CodexSession | undefined
    let createdThreadId: string | undefined
    const onStartupAbort = (): void => {
      if (server !== undefined) void server.close()
      else void toolBridge.close()
    }
    launch.signal.addEventListener('abort', onStartupAbort, { once: true })
    try {
      await toolBridge.refresh()
      launch.signal.throwIfAborted()
      await toolBridge.start()
      launch.signal.throwIfAborted()
      mountedSkill = await mountSharedSkill(readSharedSkill())
      launch.signal.throwIfAborted()
      server = await openCodexAppServer(runtime, {
        executable,
        env: instanceEnvironment(instance),
        cwd: launch.cwd,
        warn,
      }, launch.signal)
      server.onServerRequest(async ({ method, params, signal }) =>
        await handleCodexServerRequest(launch, method, params, signal))
      await server.request('skills/extraRoots/set', { extraRoots: [mountedSkill.path] })
      launch.signal.throwIfAborted()
      const { rawModels, defaults: configDefaults } = await queryCodexModels(server, launch.cwd)
      const parsedCatalog = parseModelCatalog(rawModels, configDefaults.model)
      const prepared = prepareModelCatalog(parsedCatalog, {
        defaultModel: instance.defaultModel,
        defaultReasoningEfforts: instance.defaultReasoningEfforts,
      })
      let modelCatalog = prepared.catalog
      const modelDefaults = prepared.defaults
      const explicitModels = new Set<string>()
      let explicitModelsChanged = false
      if (!parsedCatalog.models.some(model => model.id === modelDefaults.defaultModel)) {
        explicitModels.add(modelDefaults.defaultModel)
        explicitModelsChanged = true
      }
      for (const storedModel of preservedModels) {
        const resolved = resolveCodexModelId(parsedCatalog, storedModel)
        if (resolved === undefined) {
          if (storedModel === 'default') {
            explicitModelsChanged = true
            continue
          }
          explicitModels.add(storedModel)
          modelCatalog = withExplicitModel(modelCatalog, storedModel)
          continue
        }
        if (resolved !== storedModel) explicitModelsChanged = true
        explicitModels.add(resolved)
        modelCatalog = withExplicitModel(modelCatalog, resolved)
      }
      const addExplicitModel = (modelId: string): void => {
        const next = withExplicitModel(modelCatalog, modelId)
        if (next === modelCatalog) return
        modelCatalog = next
        if (!explicitModels.has(modelId)) {
          explicitModels.add(modelId)
          explicitModelsChanged = true
        }
      }
      let requestedEffective: string | undefined
      if (launch.model !== undefined) {
        requestedEffective = resolveRequestedModel(modelCatalog, launch.model)
        addExplicitModel(requestedEffective)
      } else if (origin.kind !== 'resume' && origin.kind !== 'import') {
        requestedEffective = modelDefaults.defaultModel
        addExplicitModel(requestedEffective)
      }
      if (requestedEffective !== undefined) {
        const target = modelCatalog.models.find(model => model.id === requestedEffective)
        if (target === undefined) {
          throw new Error('Codex model ' + JSON.stringify(requestedEffective) + ' is missing from the catalog')
        }
        if (launch.reasoningEffort !== undefined) {
          if (!target.reasoningEfforts.includes(launch.reasoningEffort)) {
            throw new TypeError('unknown Codex reasoning effort ' + JSON.stringify(launch.reasoningEffort) + ' for model ' + JSON.stringify(requestedEffective))
          }
        } else {
          defaultReasoningEffortOf(modelDefaults, target)
        }
      }
      const sharedConfig = { mcp_servers: { dsh: toolBridge.mcpServerConfig() } }
      let nativeThreadId: string
      let nativeModel: string | undefined
      switch (origin.kind) {
        case 'create': {
          const response = await server.request('thread/start', {
            cwd: launch.cwd,
            ...(requestedEffective === undefined ? {} : { model: requestedEffective }),
            approvalPolicy: modeDef.approvalPolicy,
            sandbox: modeDef.sandbox,
            config: sharedConfig,
          })
          nativeThreadId = threadIdOfResponse(response)
          nativeModel = stringValue(asRecord(response) ?? {}, 'model')
          break
        }
        case 'resume':
        case 'import': {
          const response = await server.request('thread/resume', {
            threadId: parentThreadId,
            cwd: launch.cwd,
            ...(requestedEffective === undefined ? {} : { model: requestedEffective }),
            approvalPolicy: modeDef.approvalPolicy,
            sandbox: modeDef.sandbox,
            config: sharedConfig,
            excludeTurns: true,
          })
          nativeThreadId = threadIdOfResponse(response)
          nativeModel = stringValue(asRecord(response) ?? {}, 'model')
          break
        }
        case 'fork': {
          const response = await server.request('thread/fork', {
            threadId: parentThreadId,
            cwd: launch.cwd,
            ...(requestedEffective === undefined ? {} : { model: requestedEffective }),
            approvalPolicy: modeDef.approvalPolicy,
            sandbox: modeDef.sandbox,
            config: sharedConfig,
          })
          nativeThreadId = threadIdOfResponse(response)
          nativeModel = stringValue(asRecord(response) ?? {}, 'model')
          break
        }
        case 'revert': {
          const response = await server.request('thread/fork', {
            threadId: parentThreadId,
            cwd: launch.cwd,
            ...(requestedEffective === undefined ? {} : { model: requestedEffective }),
            approvalPolicy: modeDef.approvalPolicy,
            sandbox: modeDef.sandbox,
            config: sharedConfig,
            ...(lastTurnId === undefined ? {} : { lastTurnId }),
          })
          nativeThreadId = threadIdOfResponse(response)
          nativeModel = stringValue(asRecord(response) ?? {}, 'model')
          break
        }
        default: {
          const exhaustive: never = origin
          throw new Error('unknown Codex launch origin ' + String(exhaustive))
        }
      }
      if (writeHandle) createdThreadId = nativeThreadId
      let effectiveModel = requestedEffective ?? nativeModel ?? modelDefaults.defaultModel
      effectiveModel = resolveRequestedModel(modelCatalog, effectiveModel)
      addExplicitModel(effectiveModel)
      const catalog = buildHubCatalog(modelCatalog, modelDefaults)
      const chosen = catalog.models.find(model => model.id === effectiveModel)
      if (chosen === undefined) throw new Error('Codex model ' + JSON.stringify(effectiveModel) + ' is missing from the catalog')
      let reasoningEffort: string | null
      if (launch.reasoningEffort !== undefined) {
        const supported = chosen.reasoningEfforts.some(effort => effort.id === launch.reasoningEffort)
        if (!supported) {
          throw new TypeError('unknown Codex reasoning effort ' + JSON.stringify(launch.reasoningEffort) + ' for model ' + JSON.stringify(effectiveModel))
        }
        reasoningEffort = launch.reasoningEffort
      } else {
        reasoningEffort = chosen.defaultReasoningEffort
      }
      const config = buildConfig(effectiveModel, reasoningEffort, initialMode)
      if (writeHandle || explicitModelsChanged) {
        await launch.persistence.write(nativePersistence(nativeThreadId, [...explicitModels]))
      }
      const disposeSharedSkill = mountedSkill.dispose
      session = new CodexSession({
        launch,
        server,
        toolBridge,
        warn,
        disposeSharedSkill,
        nativeThreadId,
        catalog,
        config,
        defaultMode: instance.defaultMode,
      })
      mountedSkill = undefined
      launch.signal.removeEventListener('abort', onStartupAbort)
      if (launch.signal.aborted) {
        if (createdThreadId !== undefined) await archiveCreatedThread(server, warn, createdThreadId)
        await session.dispose()
        throw new Error('Codex session start was aborted')
      }
      server = undefined
      createdThreadId = undefined
      return session
    } catch (error: unknown) {
      launch.signal.removeEventListener('abort', onStartupAbort)
      if (session !== undefined) {
        if (createdThreadId !== undefined && server !== undefined) {
          await archiveCreatedThread(server, warn, createdThreadId)
        }
        await session.dispose().catch((cleanupError: unknown) => {
          warn('codex: session cleanup failed: ' + messageOfError(cleanupError))
        })
      } else {
        if (createdThreadId !== undefined && server !== undefined) {
          await archiveCreatedThread(server, warn, createdThreadId)
        }
        try { await server?.close() } catch (cleanupError: unknown) {
          warn('codex: app-server cleanup failed: ' + messageOfError(cleanupError))
        }
      }
      await toolBridge.close().catch((cleanupError: unknown) => {
        warn('codex: MCP bridge cleanup failed: ' + messageOfError(cleanupError))
      })
      if (mountedSkill !== undefined) {
        await mountedSkill.dispose().catch((cleanupError: unknown) => {
          warn('codex: shared skill cleanup failed: ' + messageOfError(cleanupError))
        })
      }
      const tail = serverStderr(server)
      const diagnostic = messageOfError(error) + (tail.length === 0 ? '' : '\nCodex stderr:\n' + tail.slice(-2000))
      throw new Error(`Codex session startup failed (${executable}, ${version}): ${diagnostic}`, { cause: error })
    }
  }

  async describe(): Promise<HarnessSessionInfo> {
    return {
      config: { ...this.configValue, providerOptions: { ...this.configValue.providerOptions } },
      catalog: this.catalog,
    }
  }

  async send(input: HarnessInput, mode: HarnessInputMode, context: HarnessSendContext): Promise<void> {
    if (this.disposed) throw new Error('Codex session is disposed')
    if (input.type !== 'message') throw new Error('Codex adapter does not support commands')
    const active = this.activeTurn
    if (mode === 'followup' && active !== undefined) throw new Error('a Codex turn is already active')
    if (mode === 'steer') {
      if (active === undefined) throw new Error('Codex steer input requires an active turn')
      if (active.turnId !== context.turnId) throw new Error('Codex steer input belongs to another turn')
    }
    if (mode === 'inject' && active !== undefined && active.turnId !== context.turnId) {
      throw new Error('Codex inject input belongs to another turn')
    }
    const blocks = input.messages.flatMap(message => [...message.content])
    if (blocks.length === 0) {
      if (mode === 'inject') return
      throw new TypeError('Codex input contains no deliverable content')
    }
    const userInputs = await this.buildUserInputs(blocks, this.launch.signal)
    if (this.disposed) throw new Error('Codex session is disposed')
    if (mode === 'inject') {
      this.pendingInject.push(...userInputs)
      return
    }
    const buffered = this.pendingInject.splice(0)
    const combined = [...buffered, ...userInputs]
    if (combined.length === 0) throw new TypeError('Codex input contains no deliverable content')
    if (mode === 'followup') {
      await this.toolBridge.refresh()
      const turn: ActiveTurn = {
        turnId: context.turnId,
        model: this.configValue.model,
        nativeTurnId: undefined,
        turnWaiters: [],
        cancelRequested: false,
        pendingAssistant: undefined,
        pendingReasoning: [],
        pendingUsage: undefined,
        emittedFinalAnswer: false,
        planText: undefined,
        externalToolCalls: new Map(),
        dshToolCallIds: new Set(),
        streamBlocks: new Map(),
        nextStreamIndex: 0,
      }
      this.activeTurn = turn
      const params = this.turnStartParams(turn, combined)
      try {
        const response = await this.server.request('turn/start', params)
        const turnRecord = asRecord(asRecord(response)?.['turn'])
        const id = turnRecord === undefined ? undefined : stringValue(turnRecord, 'id')
        if (id !== undefined) this.setNativeTurnId(turn, id)
      } catch (error: unknown) {
        if (this.activeTurn === turn) this.clearActiveTurn(turn)
        this.pendingInject.unshift(...buffered)
        throw error
      }
      return
    }
    if (active === undefined) throw new Error('Codex steer input requires an active turn')
    try {
      const nativeTurnId = await this.waitNativeTurnId(active)
      if (this.disposed) throw new Error('Codex session is disposed')
      if (nativeTurnId === undefined || this.activeTurn !== active) {
        throw new Error('Codex active turn ended before steer was delivered')
      }
      const response = await this.server.request('turn/steer', {
        threadId: this.nativeThreadId,
        input: combined,
        expectedTurnId: nativeTurnId,
      })
      const acknowledged = stringValue(asRecord(response) ?? {}, 'turnId')
      if (acknowledged !== undefined && acknowledged !== nativeTurnId) {
        throw new Error('Codex returned an invalid steer acknowledgement')
      }
    } catch (error: unknown) {
      this.pendingInject.unshift(...buffered)
      throw error
    }
  }

  async setModel(model: string, reasoningEffort?: string): Promise<HarnessSessionInfo> {
    const target = this.catalog.models.find(candidate => candidate.id === model)
    if (target === undefined) throw new Error('unknown Codex model ' + JSON.stringify(model))
    if (reasoningEffort !== undefined
      && !target.reasoningEfforts.some(effort => effort.id === reasoningEffort)) {
      throw new Error('unknown Codex reasoning effort ' + JSON.stringify(reasoningEffort))
    }
    const nextEffort = reasoningEffort ?? target.defaultReasoningEffort
    this.configValue = buildConfig(model, nextEffort, this.configValue.mode)
    return await this.describe()
  }

  async configure(changes: HarnessConfigChanges): Promise<HarnessSessionInfo> {
    if (changes.providerOptions !== undefined && Object.keys(changes.providerOptions).length > 0) {
      throw new TypeError('Codex adapter does not support provider options')
    }
    if (changes.mode !== undefined) {
      const next = changes.mode === null
        ? this.defaultMode
        : resolveModeId(changes.mode, this.defaultMode)
      this.configValue = buildConfig(this.configValue.model, this.configValue.reasoningEffort, next)
    }
    return await this.describe()
  }

  async interrupt(): Promise<void> {
    const turn = this.activeTurn
    if (turn === undefined) return
    if (turn.cancelRequested) {
      await turn.cancelSettled
      if (turn.cancelError !== undefined) throw turn.cancelError
      return
    }
    turn.cancelRequested = true
    const settled = Promise.withResolvers<void>()
    turn.cancelSettled = settled.promise
    turn.resolveCancel = settled.resolve
    const nativeTurnId = await this.waitNativeTurnId(turn)
    if (this.activeTurn !== turn) {
      await settled.promise
      if (turn.cancelError !== undefined) throw turn.cancelError
      return
    }
    if (nativeTurnId === undefined) {
      const error = new Error('Codex turn ended before interrupt was sent')
      turn.cancelError = error
      this.clearActiveTurn(turn)
      throw error
    }
    try {
      await this.server.request('turn/interrupt', { threadId: this.nativeThreadId, turnId: nativeTurnId })
    } catch (error: unknown) {
      turn.cancelError = error
      if (this.activeTurn === turn) {
        this.flushPendingAssistant(turn, { interrupted: true })
        this.settleExternalToolCalls(turn, { status: 'cancelled', output: null, error: null, truncated: false })
        this.eventQueue.push({ type: 'turn-end', turnId: turn.turnId, reason: 'aborted' })
        this.clearActiveTurn(turn)
      } else {
        turn.resolveCancel?.()
      }
      this.eventQueue.close()
      throw error
    }
    await settled.promise
    if (turn.cancelError !== undefined) throw turn.cancelError
  }

  async activity(): Promise<readonly HarnessActivity[]> {
    return []
  }

  async stopActivity(): Promise<void> {
    // Codex app-server 没有可枚举的后台任务；dispose() 会结束整个进程。
  }

  events(): AsyncIterable<HarnessEvent> {
    return this.eventQueue
  }

  dispose(): Promise<void> {
    return this.disposePromise ??= this.disposeNow()
  }

  private async disposeNow(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.launch.signal.removeEventListener('abort', this.lifetimeAbort)
    const turn = this.activeTurn
    if (turn !== undefined) {
      this.activeTurn = undefined
      this.resolveTurnWaiters(turn, undefined)
      if (turn.cancelRequested) turn.resolveCancel?.()
    }
    try { await this.server.close() } catch (error: unknown) {
      this.warn('codex: app-server close failed: ' + messageOfError(error))
    }
    try { await this.toolBridge.close() } catch (error: unknown) {
      this.warn('codex: MCP bridge close failed: ' + messageOfError(error))
    }
    this.eventQueue.close()
    try { await this.disposeSharedSkill() } catch (error: unknown) {
      this.warn('codex: shared skill cleanup failed: ' + messageOfError(error))
    }
    let mediaDir = this.mediaDir
    if (mediaDir === undefined && this.mediaDirPromise !== undefined) {
      try {
        mediaDir = await this.mediaDirPromise
      } catch (error: unknown) {
        this.warn('codex: media directory creation failed: ' + messageOfError(error))
      }
    }
    if (mediaDir !== undefined) {
      try { await rm(mediaDir, { recursive: true, force: true }) } catch (error: unknown) {
        this.warn('codex: media cleanup failed: ' + messageOfError(error))
      }
    }
  }

  private async ensureMediaDir(): Promise<string> {
    if (this.disposed) throw new Error('Codex session is disposed')
    if (this.mediaDir !== undefined) return this.mediaDir
    this.mediaDirPromise ??= mkdtemp(join(tmpdir(), 'dsh-agent-codex-media-')).then(dir => {
      this.mediaDir = dir
      return dir
    })
    return await this.mediaDirPromise
  }

  private async buildUserInputs(blocks: readonly ContentBlock[], signal: AbortSignal): Promise<Record<string, unknown>[]> {
    const inputs: Record<string, unknown>[] = []
    for (const block of blocks) {
      switch (block.type) {
        case 'text':
          inputs.push({ type: 'text', text: block.text, text_elements: [] })
          break
        case 'image': {
          const image = await this.launch.attachments.readImage(block.attachment, signal)
          if (this.disposed) throw new Error('Codex session is disposed')
          const dir = await this.ensureMediaDir()
          if (this.disposed) throw new Error('Codex session is disposed')
          const path = join(dir, randomUUID() + '.' + extensionOfMediaType(image.attachment.mediaType))
          await writeFile(path, image.data)
          if (this.disposed) {
            await rm(path, { force: true }).catch(() => undefined)
            throw new Error('Codex session is disposed')
          }
          inputs.push({ type: 'localImage', path })
          break
        }
        case 'file':
          throw new TypeError('Codex adapter does not support file input')
        default:
          throw new TypeError('Codex adapter only accepts text and image input')
      }
    }
    return inputs
  }

  private turnStartParams(turn: ActiveTurn, input: readonly Record<string, unknown>[]): Record<string, unknown> {
    const modeDef = modeDefinitionOf(this.configValue.mode)
    return {
      threadId: this.nativeThreadId,
      input,
      model: turn.model,
      effort: this.configValue.reasoningEffort,
      approvalPolicy: modeDef.approvalPolicy,
      sandboxPolicy: sandboxPolicyFor(modeDef),
      ...(modeDef.collaborationMode === 'plan'
        ? {
          collaborationMode: {
            mode: 'plan',
            settings: {
              model: turn.model,
              reasoning_effort: this.configValue.reasoningEffort,
              developer_instructions: null,
            },
          },
        }
        : {}),
    }
  }

  private async handleDshToolCall(call: DshToolCall): Promise<void> {
    if (this.disposed) throw new Error('Codex session is disposed')
    const turn = this.activeTurn
    if (turn === undefined) throw new Error('Codex DSH tool call arrived outside an active turn')
    if (turn.cancelRequested) throw new Error('Codex turn was cancelled')
    if (call.signal.aborted) throw new Error('Codex DSH tool call aborted')
    if (turn.dshToolCallIds.has(call.callId)) {
      throw new Error('duplicate Codex DSH tool call id ' + JSON.stringify(call.callId))
    }
    this.flushPendingAssistant(turn)
    turn.dshToolCallIds.add(call.callId)
    this.eventQueue.push({
      type: 'assistant',
      turnId: turn.turnId,
      content: [toolCallBlockOf(call.callId, call.name, call.arguments)],
      model: turn.model,
    })
    this.resetStreamState(turn)
  }

  private setNativeTurnId(turn: ActiveTurn, turnId: string): void {
    if (turn.nativeTurnId === turnId) return
    if (turn.nativeTurnId !== undefined) return
    turn.nativeTurnId = turnId
    for (const waiter of turn.turnWaiters.splice(0)) waiter(turnId)
  }

  private resolveTurnWaiters(turn: ActiveTurn, turnId: string | undefined): void {
    for (const waiter of turn.turnWaiters.splice(0)) waiter(turnId)
  }

  private waitNativeTurnId(turn: ActiveTurn): Promise<string | undefined> {
    if (turn.nativeTurnId !== undefined) return Promise.resolve(turn.nativeTurnId)
    if (this.activeTurn !== turn) return Promise.resolve(undefined)
    return new Promise(resolve => { turn.turnWaiters.push(resolve) })
  }

  private clearActiveTurn(turn: ActiveTurn): void {
    if (this.activeTurn === turn) this.activeTurn = undefined
    this.resolveTurnWaiters(turn, undefined)
    if (turn.cancelRequested) turn.resolveCancel?.()
  }

  private resetStreamState(turn: ActiveTurn): void {
    turn.streamBlocks = new Map()
    turn.nextStreamIndex = 0
  }

  private pushDelta(turn: ActiveTurn, block: 'text' | 'reasoning', key: string, text: string): void {
    if (text.length === 0) return
    const mapKey = block + '|' + key
    let index = turn.streamBlocks.get(mapKey)
    if (index === undefined) {
      index = turn.nextStreamIndex
      turn.nextStreamIndex += 1
      turn.streamBlocks.set(mapKey, index)
    }
    this.eventQueue.push({ type: 'assistant-delta', turnId: turn.turnId, block, index, text })
  }

  private flushPendingAssistant(turn: ActiveTurn, options?: {
    readonly interrupted?: boolean
    readonly revertToken?: RevertToken
    readonly includeReasoning?: boolean
  }): boolean {
    const pending = turn.pendingAssistant
    const reasoning = options?.includeReasoning === false ? [] : turn.pendingReasoning.splice(0)
    if (pending === undefined && reasoning.length === 0) return false
    const blocks: ContentBlock[] = [...reasoning]
    if (pending !== undefined && pending.text.length > 0) blocks.push({ type: 'text', text: pending.text })
    turn.pendingAssistant = undefined
    if (blocks.length === 0) return false
    if (pending !== undefined && pending.phase !== 'commentary') turn.emittedFinalAnswer = true
    const usage = turn.pendingUsage
    turn.pendingUsage = undefined
    const event: HarnessEvent = {
      type: 'assistant',
      turnId: turn.turnId,
      content: blocks,
      model: turn.model,
      ...(usage === undefined ? {} : { usage }),
      ...(options?.interrupted === true ? { interrupted: true } : {}),
      ...(options?.interrupted !== true && options?.revertToken !== undefined ? { revertToken: options.revertToken } : {}),
    }
    this.eventQueue.push(event)
    this.resetStreamState(turn)
    return true
  }

  private ensureExternalToolCall(turn: ActiveTurn, item: Readonly<Record<string, unknown>>): ExternalToolCallState | undefined {
    const id = stringValue(item, 'id')
    if (id === undefined) return undefined
    const existing = turn.externalToolCalls.get(id)
    if (existing !== undefined) return existing
    const call = toolCallFromItem(item)
    if (call === undefined) return undefined
    const state: ExternalToolCallState = { call, finished: false }
    turn.externalToolCalls.set(id, state)
    this.flushPendingAssistant(turn)
    this.eventQueue.push({ type: 'external-tool-call', turnId: turn.turnId, call })
    return state
  }

  private settleExternalToolCalls(turn: ActiveTurn, outcome: ExternalToolOutcome): void {
    for (const state of turn.externalToolCalls.values()) {
      if (state.finished) continue
      state.finished = true
      this.eventQueue.push({
        type: 'external-tool-result',
        turnId: turn.turnId,
        result: externalToolResultFor(state.call, outcome),
      })
    }
  }

  private handleNotification(method: string, rawParams: unknown): void {
    if (this.disposed) return
    const params = asRecord(rawParams) ?? {}
    switch (method) {
      case 'warning': {
        const message = stringValue(params, 'message')
        if (message !== undefined && !this.warnedMessages.has(message)) {
          this.warnedMessages.add(message)
          this.warn('codex: ' + message)
        }
        return
      }
      case 'mcpServer/startupStatus/updated': {
        const status = stringValue(params, 'status')
        if (status === 'failed') {
          const name = stringValue(params, 'name') ?? 'mcp'
          const error = stringValue(params, 'error') ?? stringValue(params, 'failureReason') ?? 'startup failed'
          const key = 'mcp:' + name + ':' + error
          if (!this.warnedMessages.has(key)) {
            this.warnedMessages.add(key)
            this.warn('codex: MCP server ' + name + ' failed to start: ' + error)
          }
        }
        return
      }
      case 'turn/started': {
        if (stringValue(params, 'threadId') !== this.nativeThreadId) return
        const turn = asRecord(params['turn'])
        const id = turn === undefined ? undefined : stringValue(turn, 'id')
        if (id !== undefined && this.activeTurn !== undefined) this.setNativeTurnId(this.activeTurn, id)
        return
      }
      case 'turn/completed': {
        this.handleTurnCompleted(params)
        return
      }
      case 'item/started': {
        const turn = this.matchingTurn(params)
        if (turn === undefined) return
        const item = asRecord(params['item'])
        if (item !== undefined) this.handleItemStarted(turn, item)
        return
      }
      case 'item/completed': {
        const turn = this.matchingTurn(params)
        if (turn === undefined) return
        const item = asRecord(params['item'])
        if (item !== undefined) this.handleItemCompleted(turn, item)
        return
      }
      case 'item/agentMessage/delta': {
        const turn = this.matchingTurn(params)
        if (turn === undefined || turn.cancelRequested) return
        const itemId = stringValue(params, 'itemId')
        const delta = stringValue(params, 'delta')
        if (itemId === undefined || delta === undefined) return
        this.pushDelta(turn, 'text', itemId, delta)
        return
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        const turn = this.matchingTurn(params)
        if (turn === undefined || turn.cancelRequested) return
        const itemId = stringValue(params, 'itemId')
        const delta = stringValue(params, 'delta')
        if (itemId === undefined || delta === undefined) return
        const index = method === 'item/reasoning/summaryTextDelta'
          ? (typeof params['summaryIndex'] === 'number' ? String(params['summaryIndex']) : '0')
          : (typeof params['contentIndex'] === 'number' ? String(params['contentIndex']) : '0')
        const kind = method === 'item/reasoning/summaryTextDelta' ? 'summary' : 'content'
        this.pushDelta(turn, 'reasoning', itemId + '|' + kind + '|' + index, delta)
        return
      }
      case 'thread/tokenUsage/updated': {
        const turn = this.matchingTurn(params)
        if (turn === undefined || turn.cancelRequested) return
        const tokenUsage = asRecord(params['tokenUsage'])
        const rawUsage = tokenUsage === undefined ? undefined : (tokenUsage['last'] ?? tokenUsage['total'])
        const usage = parseTokenUsage(rawUsage)
        if (usage !== undefined) turn.pendingUsage = addUsage(turn.pendingUsage, usage)
        return
      }
      case 'thread/settings/updated': {
        if (stringValue(params, 'threadId') !== this.nativeThreadId) return
        const settings = asRecord(params['threadSettings'])
        const cwd = settings === undefined ? undefined : stringValue(settings, 'cwd')
        if (cwd !== undefined) this.reportCwd(cwd)
        return
      }
      default:
        return
    }
  }

  private matchingTurn(params: Readonly<Record<string, unknown>>): ActiveTurn | undefined {
    const turn = this.activeTurn
    if (turn === undefined) return undefined
    const threadId = params['threadId']
    if (typeof threadId === 'string' && threadId !== this.nativeThreadId) return undefined
    const turnId = params['turnId']
    if (typeof turnId === 'string' && turnId.length > 0) {
      if (turn.nativeTurnId === undefined) this.setNativeTurnId(turn, turnId)
      else if (turn.nativeTurnId !== turnId) return undefined
    }
    return turn
  }

  private handleItemStarted(turn: ActiveTurn, item: Readonly<Record<string, unknown>>): void {
    const type = stringValue(item, 'type')
    if (type === undefined) return
    if (type === 'agentMessage' || type === 'plan') {
      if (turn.pendingAssistant !== undefined) this.flushPendingAssistant(turn, { includeReasoning: false })
    } else if (turn.pendingAssistant !== undefined || turn.pendingReasoning.length > 0) {
      this.flushPendingAssistant(turn)
    }
    if (type === 'commandExecution' || type === 'fileChange' || type === 'mcpToolCall'
      || type === 'webSearch' || type === 'dynamicToolCall') {
      const id = stringValue(item, 'id')
      if (id !== undefined && !turn.externalToolCalls.has(id)) {
        this.ensureExternalToolCall(turn, item)
      }
    }
  }

  private handleItemCompleted(turn: ActiveTurn, item: Readonly<Record<string, unknown>>): void {
    const type = stringValue(item, 'type')
    if (type === undefined) return
    if (type === 'agentMessage') {
      const text = agentMessageText(item)
      const itemId = stringValue(item, 'id')
      if (itemId === undefined) throw new TypeError('Codex agentMessage item has no id')
      if (text !== undefined && text.length > 0) {
        if (turn.pendingAssistant !== undefined && turn.pendingAssistant.itemId !== itemId) {
          this.flushPendingAssistant(turn)
        }
        turn.pendingAssistant = { itemId, text, phase: agentMessagePhase(item) }
      }
      return
    }
    if (type === 'reasoning') {
      const text = reasoningText(item)
      if (text !== undefined) turn.pendingReasoning.push({ type: 'reasoning', text })
      return
    }
    if (type === 'plan') {
      const text = item['text']
      if (typeof text !== 'string') throw new TypeError('Codex plan item text must be a string')
      if (text.length > 0) turn.planText = text
      return
    }
    if (type === 'commandExecution' || type === 'fileChange' || type === 'mcpToolCall'
      || type === 'webSearch' || type === 'dynamicToolCall') {
      const state = this.ensureExternalToolCall(turn, item)
      if (state === undefined || state.finished) return
      const result = toolResultFromItem(state.call, item)
      if (result === undefined) return
      state.finished = true
      this.eventQueue.push({ type: 'external-tool-result', turnId: turn.turnId, result })
    }
  }

  private handleTurnCompleted(params: Readonly<Record<string, unknown>>): void {
    if (stringValue(params, 'threadId') !== this.nativeThreadId) return
    const turn = this.activeTurn
    if (turn === undefined) return
    const turnRecord = asRecord(params['turn'])
    if (turnRecord === undefined) return
    const nativeTurnId = stringValue(turnRecord, 'id')
    if (nativeTurnId !== undefined) {
      if (turn.nativeTurnId === undefined) this.setNativeTurnId(turn, nativeTurnId)
      else if (turn.nativeTurnId !== nativeTurnId) return
    }
    const outcome = translateTurnEnd(turnRecord)
    if (outcome === undefined) return
    if (turn.cancelRequested) {
      this.flushPendingAssistant(turn, { interrupted: true })
      this.settleExternalToolCalls(turn, { status: 'cancelled', output: null, error: null, truncated: false })
      this.eventQueue.push({ type: 'turn-end', turnId: turn.turnId, reason: 'aborted' })
      this.clearActiveTurn(turn)
      return
    }
    if (outcome.reason === 'completed') {
      if (!turn.emittedFinalAnswer) {
        const pendingIsFinal = turn.pendingAssistant !== undefined && turn.pendingAssistant.phase !== 'commentary'
        if (!pendingIsFinal && turn.planText !== undefined) {
          if (turn.pendingAssistant !== undefined) this.flushPendingAssistant(turn, { includeReasoning: false })
          turn.pendingAssistant = { itemId: 'plan', text: turn.planText, phase: 'final_answer' }
        }
      }
      const revertToken: RevertToken | undefined = nativeTurnId === undefined
        ? undefined
        : { version: 1, lastTurnId: nativeTurnId }
      if (revertToken !== undefined) {
        const flushed = this.flushPendingAssistant(turn, { revertToken })
        if (!flushed) {
          this.eventQueue.push({
            type: 'assistant',
            turnId: turn.turnId,
            content: [],
            model: turn.model,
            revertToken,
          })
          this.resetStreamState(turn)
        }
      } else {
        this.flushPendingAssistant(turn)
      }
    } else {
      this.flushPendingAssistant(turn)
    }
    this.settleExternalToolCalls(turn, outcome.reason === 'aborted'
      ? { status: 'cancelled', output: null, error: null, truncated: false }
      : { status: 'failed', output: null, error: 'Tool result was not reported', truncated: false })
    this.eventQueue.push(outcome.reason === 'error'
      ? { type: 'turn-end', turnId: turn.turnId, reason: 'error', error: outcome.error }
      : { type: 'turn-end', turnId: turn.turnId, reason: outcome.reason })
    this.clearActiveTurn(turn)
  }

  private handleServerExit(info: CodexExitInfo): void {
    if (this.disposed) return
    const tail = this.server.stderrTail().trim()
    const reason = info.error !== undefined
      ? 'Codex app-server process failed: ' + messageOfError(info.error)
      : 'Codex app-server exited before the turn completed (code ' + String(info.code) + ', signal ' + String(info.signal) + ')'
    const message = tail.length === 0 ? reason : reason + '\nCodex stderr:\n' + tail.slice(-2000)
    const turn = this.activeTurn
    if (turn === undefined) {
      this.eventQueue.close()
      return
    }
    if (turn.cancelRequested) {
      this.flushPendingAssistant(turn, { interrupted: true })
      this.settleExternalToolCalls(turn, { status: 'cancelled', output: null, error: null, truncated: false })
      this.eventQueue.push({ type: 'turn-end', turnId: turn.turnId, reason: 'aborted' })
      this.clearActiveTurn(turn)
      this.eventQueue.close()
      return
    }
    this.flushPendingAssistant(turn)
    this.settleExternalToolCalls(turn, { status: 'failed', output: null, error: 'Codex process failed', truncated: false })
    this.eventQueue.push({
      type: 'turn-end',
      turnId: turn.turnId,
      reason: 'error',
      error: { message, code: 'CODEX_PROCESS' },
    })
    this.clearActiveTurn(turn)
    this.eventQueue.close()
  }

  private reportCwd(cwd: string): void {
    if (this.disposed || cwd === this.reportedCwd) return
    this.reportedCwd = cwd
    this.eventQueue.push({ type: 'cwd', cwd })
  }
}

function threadIdOfResponse(response: unknown): string {
  const record = asRecord(response)
  const thread = record === undefined ? undefined : asRecord(record['thread'])
  const id = thread === undefined ? undefined : stringValue(thread, 'id')
  if (id === undefined) throw new Error('Codex app-server did not return a thread id')
  return id
}

function serverStderr(server: CodexAppServer | undefined): string {
  return server === undefined ? '' : server.stderrTail().trim()
}

async function archiveCreatedThread(server: CodexAppServer, warn: (message: string) => void, threadId: string): Promise<void> {
  try {
    await server.request('thread/archive', { threadId })
  } catch (error: unknown) {
    warn('codex: failed to archive orphan thread ' + threadId + ': ' + messageOfError(error))
  }
}