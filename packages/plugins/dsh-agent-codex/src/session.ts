/** Codex HarnessSession：app-server 进程、事件翻译与 DSH 会话契约；协议输入在边界用 zod 解析。 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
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
  catalogFromModelEntries,
  codexModeIdSchema,
  defaultReasoningEffortOf,
  modeDefinitionOf,
  prepareModelCatalog,
  resolveCodexModelId,
  resolveRequestedModel,
  sandboxPolicyFor,
  withExplicitModel,
  type CodexApprovalPolicy,
  type CodexApprovalsReviewer,
  type CodexCollaborationMode,
  type CodexModeId,
  type CodexModelCatalog,
  type CodexSandboxPolicy,
  type ReasoningDefaults,
} from './catalog.ts'
import { instanceEnvironment, type CodexInstance } from './instances.ts'
import { handleCodexServerRequest } from './permissions.ts'
import {
  agentMessageDeltaNotificationSchema,
  itemNotificationSchema,
  mcpServerStatusUpdatedNotificationSchema,
  parseKnownItem,
  reasoningSummaryDeltaNotificationSchema,
  reasoningTextDeltaNotificationSchema,
  threadForkResponseSchema,
  threadResumeResponseSchema,
  threadSettingsUpdatedNotificationSchema,
  threadStartResponseSchema,
  tokenUsageUpdatedNotificationSchema,
  turnCompletedNotificationSchema,
  turnStartedNotificationSchema,
  turnStartResponseSchema,
  turnSteerResponseSchema,
  warningNotificationSchema,
  type AgentMessagePhase,
  type CodexThreadItem,
  type ThreadSettingsUpdatedNotification,
  type TokenUsageUpdatedNotification,
  type TurnCompletedNotification,
} from './protocol.ts'
import { queryCodexModels } from './query.ts'
import {
  openCodexAppServer,
  type CodexAppServer,
  type CodexExitInfo,
  type CodexRuntime,
} from './runtime.ts'
import { LaunchToolBridge, type DshToolCall } from './tools.ts'
import {
  addUsage,
  agentMessageText,
  externalToolResultFor,
  hubUsage,
  messageOfError,
  parseTokenUsage,
  reasoningText,
  toolCallBlockOf,
  toolCallFromItem,
  toolResultFromItem,
  translateTurnEnd,
  type TokenUsageTotals,
} from './translate.ts'

const PERSISTENCE_VERSION = 2

const legacyNativePersistenceSchema = z
  .object({
    version: z.literal(1),
    data: z.object({
      threadId: z.string().min(1),
      models: z.array(z.string().min(1)).optional(),
    }),
  })
  .transform((state) => ({
    threadId: state.data.threadId,
    /** 旧版 v1 句柄缺失 models 表示无额外模型；'default' 是旧版默认模型别名，迁移时丢弃。 */
    explicitModels: (state.data.models ?? []).filter((model) => model !== 'default'),
  }))

const nativePersistenceSchema = z
  .object({
    version: z.literal(PERSISTENCE_VERSION),
    data: z.strictObject({
      threadId: z.string().min(1),
      models: z.array(z.string().min(1)),
    }),
  })
  .transform((state) => ({
    threadId: state.data.threadId,
    explicitModels: state.data.models,
  }))

const nativePersistenceSchemaUnion = z.union([
  legacyNativePersistenceSchema,
  nativePersistenceSchema,
])

const revertTokenSchema = z.strictObject({
  version: z.literal(1),
  lastTurnId: z.string().min(1),
})

type RevertToken = z.infer<typeof revertTokenSchema>

export interface MountedSharedSkill {
  readonly path: string
  dispose: () => Promise<void>
}

async function mountSharedSkill(skill: HarnessSharedSkill): Promise<MountedSharedSkill> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(skill.name)) {
    throw new TypeError('invalid shared DSH skill name: ' + JSON.stringify(skill.name))
  }
  const root = await mkdtemp(join(tmpdir(), 'dsh-agent-codex-skill-'))
  const dispose = async (): Promise<void> => {
    await rm(root, { recursive: true, force: true })
  }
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

/** 写入 Hub 持久化句柄；models 始终为数组，空数组表示没有额外的目录外模型。 */
export function nativePersistence(
  threadId: string,
  explicitModels: readonly string[] = [],
): HarnessPersistence {
  return {
    version: PERSISTENCE_VERSION,
    data: { threadId, models: [...explicitModels] },
  }
}

export function readNativeSession(state: HarnessPersistence | null): NativeSessionHandle {
  if (state === null) {
    throw new Error('Codex native session handle is missing; the Session cannot be resumed')
  }
  const parsed = nativePersistenceSchemaUnion.safeParse(state)
  if (!parsed.success) {
    throw new TypeError('invalid Codex native session handle: ' + parsed.error.message, {
      cause: parsed.error,
    })
  }
  return parsed.data
}

export function readNativeThreadId(state: HarnessPersistence | null): string {
  return readNativeSession(state).threadId
}

function readRevertToken(raw: unknown): RevertToken {
  const parsed = revertTokenSchema.safeParse(raw)
  if (!parsed.success) {
    throw new TypeError('invalid Codex revert token: ' + parsed.error.message, {
      cause: parsed.error,
    })
  }
  return parsed.data
}

export function resolveModeId(value: string | null, fallback: CodexModeId): CodexModeId {
  if (value === null) return fallback
  const parsed = codexModeIdSchema.safeParse(value)
  if (!parsed.success) {
    throw new TypeError('unknown Codex mode ' + JSON.stringify(value), { cause: parsed.error })
  }
  return parsed.data
}

export interface CodexConfigState extends HarnessConfigState {
  readonly mode: CodexModeId
}

export function buildConfig(
  model: string,
  reasoningEffort: string | null,
  mode: CodexModeId,
): CodexConfigState {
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
  /** 基础环境变量，由组合根注入。 */
  readonly baseEnv: NodeJS.ProcessEnv
  /** id 生成器，由组合根注入。 */
  readonly newId: () => string
  /** 时钟，由组合根注入。 */
  readonly now: () => number
  /** 测试可注入的 bridge token；省略时由 LaunchToolBridge 随机生成。 */
  readonly bridgeToken?: string
}

interface PendingAssistant {
  readonly itemId: string
  readonly text: string
  /** null 表示 Codex 未提供 phase。 */
  readonly phase: AgentMessagePhase | null
}

interface CancelState {
  readonly settled: Promise<void>
  readonly resolve: () => void
  /** null 表示尚未记录中断失败；包装对象用于保留 undefined 错误值。 */
  error: { readonly value: unknown } | null
}

interface ActiveTurn {
  readonly turnId: string
  readonly model: string
  /** null 表示 turn/start 尚未返回原生 turn id。 */
  nativeTurnId: string | null
  readonly turnWaiters: ((turnId: string | null) => void)[]
  /** null 表示当前轮尚未请求取消。 */
  cancel: CancelState | null
  /** null 表示当前没有待提交的 assistant 消息。 */
  pendingAssistant: PendingAssistant | null
  pendingReasoning: ContentBlock[]
  /** null 表示当前轮尚未收到 token 用量。 */
  pendingUsage: TokenUsageTotals | null
  emittedFinalAnswer: boolean
  /** null 表示当前轮未收到 plan item。 */
  planText: string | null
  externalToolCalls: Map<string, ExternalToolCallState>
  dshToolCallIds: Set<string>
  streamBlocks: Map<string, number>
  nextStreamIndex: number
}

interface ExternalToolCallState {
  readonly call: ExternalToolCall
  finished: boolean
}

type CodexUserInput =
  | { readonly type: 'text'; readonly text: string; readonly text_elements: readonly [] }
  | { readonly type: 'localImage'; readonly path: string }

interface CodexTurnStartParams {
  readonly threadId: string
  readonly input: readonly CodexUserInput[]
  readonly model: string
  readonly effort: string | null
  readonly approvalPolicy: CodexApprovalPolicy
  readonly approvalsReviewer: CodexApprovalsReviewer
  readonly sandboxPolicy: CodexSandboxPolicy
  readonly collaborationMode: {
    readonly mode: CodexCollaborationMode
    readonly settings: {
      readonly model: string
      readonly reasoning_effort: string | null
      readonly developer_instructions: null
    }
  }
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
    return new Promise((resolve) => {
      this.waiters.push(resolve)
    })
  }

  return(): Promise<IteratorResult<T>> {
    this.close()
    return Promise.resolve({ value: undefined, done: true })
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<T> {
    return this
  }
}

function extensionOfMediaType(mediaType: string): string {
  switch (mediaType.toLowerCase()) {
    case 'image/png':
      return 'png'
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpg'
    case 'image/gif':
      return 'gif'
    case 'image/webp':
      return 'webp'
    default:
      return 'img'
  }
}

type OriginSource =
  | { readonly kind: 'create' }
  | { readonly kind: 'resume' | 'import' | 'fork'; readonly handle: NativeSessionHandle }
  | { readonly kind: 'revert'; readonly handle: NativeSessionHandle; readonly lastTurnId: string }

function resolveOriginSource(
  origin: HarnessLaunch['origin'],
  stored: HarnessPersistence | null,
): OriginSource {
  switch (origin.kind) {
    case 'create':
      return { kind: 'create' }
    case 'resume':
      return { kind: 'resume', handle: readNativeSession(stored) }
    case 'import':
      return { kind: 'import', handle: readNativeSession(stored) }
    case 'fork':
      return { kind: 'fork', handle: readNativeSession(stored) }
    case 'revert':
      return {
        kind: 'revert',
        handle: readNativeSession(stored),
        lastTurnId: readRevertToken(origin.token).lastTurnId,
      }
    default: {
      const exhaustive: never = origin
      throw new Error('unknown Codex launch origin ' + JSON.stringify(exhaustive))
    }
  }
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
  private readonly newId: () => string
  private readonly lifetimeAbort = (): void => {
    void this.dispose()
  }
  private readonly warnedMessages = new Set<string>()
  private catalog: HarnessSessionInfo['catalog']
  private configValue: CodexConfigState
  private reportedCwd: string
  /** null 表示当前没有活动轮次。 */
  private activeTurn: ActiveTurn | null = null
  private pendingInject: CodexUserInput[] = []
  /** null 表示尚未创建临时图片目录。 */
  private mediaDirPromise: Promise<string> | null = null
  private disposed = false
  /** true 表示收到不可恢复的协议错误，已关闭事件流。 */
  private protocolFailed = false
  /** null 表示尚未开始 dispose。 */
  private disposePromise: Promise<void> | null = null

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
    readonly newId: () => string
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
    this.newId = init.newId
    this.reportedCwd = init.launch.cwd
    this.server.onNotification((method, params) => {
      this.handleNotification(method, params)
    })
    this.server.onExit((info) => {
      this.handleServerExit(info)
    })
    this.toolBridge.setDshToolCallHandler(async (call) => {
      await this.handleDshToolCall(call)
    })
    if (this.launch.signal.aborted) void this.dispose()
    else this.launch.signal.addEventListener('abort', this.lifetimeAbort, { once: true })
  }

  /** 打开一个原生 Codex thread，读取目录并应用 launch 的选择。 */
  static async open(init: CodexSessionStart): Promise<CodexSession> {
    const { launch, runtime, executable, version, instance, warn } = init
    if (
      launch.config.providerOptions !== undefined &&
      Object.keys(launch.config.providerOptions).length > 0
    ) {
      throw new TypeError('Codex adapter does not support provider options')
    }
    const initialMode = resolveModeId(launch.config.mode, instance.defaultMode)
    const modeDef = modeDefinitionOf(initialMode)
    const stored = await launch.persistence.read()
    const source = resolveOriginSource(launch.origin, stored)
    const writeHandle =
      source.kind === 'create' || source.kind === 'fork' || source.kind === 'revert'
    const preservedModels: readonly string[] =
      source.kind === 'create' ? [] : source.handle.explicitModels
    if (launch.signal.aborted) {
      throw new Error('Codex session start was aborted', { cause: launch.signal.reason })
    }

    const baseEnv = init.baseEnv
    const newId = init.newId
    const now = init.now
    const toolBridge = new LaunchToolBridge(launch, warn, init.bridgeToken)
    let mountedSkill: MountedSharedSkill | null = null
    let server: CodexAppServer | null = null
    let session: CodexSession | null = null
    /** null 表示本次启动尚未创建原生 thread。 */
    let createdThreadId: string | null = null
    const onStartupAbort = (): void => {
      if (server !== null) void server.close()
      else void toolBridge.close()
    }
    launch.signal.addEventListener('abort', onStartupAbort, { once: true })
    try {
      await toolBridge.refresh()
      launch.signal.throwIfAborted()
      await toolBridge.start()
      launch.signal.throwIfAborted()
      const skill = await mountSharedSkill(readSharedSkill())
      mountedSkill = skill
      launch.signal.throwIfAborted()
      const appServer = await openCodexAppServer(
        runtime,
        {
          executable,
          env: instanceEnvironment(instance, baseEnv),
          cwd: launch.cwd,
          warn,
        },
        launch.signal,
      )
      server = appServer
      appServer.onServerRequest(
        async ({ method, params, signal }) =>
          await handleCodexServerRequest(launch, method, params, signal, now),
      )
      await appServer.request('skills/extraRoots/set', { extraRoots: [skill.path] })
      launch.signal.throwIfAborted()
      const { entries, defaults: configDefaults } = await queryCodexModels(appServer, launch.cwd)
      const parsedCatalog = catalogFromModelEntries(entries, configDefaults)
      const prepared = prepareModelCatalog(parsedCatalog, {
        defaultModel: instance.defaultModel,
        defaultReasoningEfforts: instance.defaultReasoningEfforts,
      })
      let modelCatalog: CodexModelCatalog = prepared.catalog
      const modelDefaults: ReasoningDefaults = prepared.defaults
      const explicitModels = new Set<string>()
      let explicitModelsChanged = false
      if (!parsedCatalog.models.some((model) => model.id === modelDefaults.defaultModel)) {
        explicitModels.add(modelDefaults.defaultModel)
        explicitModelsChanged = true
      }
      for (const storedModel of preservedModels) {
        const resolved = resolveCodexModelId(parsedCatalog, storedModel)
        if (resolved === null) explicitModelsChanged = true
        const modelId = resolved ?? storedModel
        explicitModels.add(modelId)
        modelCatalog = withExplicitModel(modelCatalog, modelId)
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
      let requestedEffective: string | null = null
      if (launch.model !== undefined) {
        requestedEffective = resolveRequestedModel(modelCatalog, launch.model)
        addExplicitModel(requestedEffective)
      } else if (source.kind !== 'resume' && source.kind !== 'import') {
        requestedEffective = modelDefaults.defaultModel
        addExplicitModel(requestedEffective)
      }
      if (requestedEffective !== null) {
        const target = modelCatalog.models.find((model) => model.id === requestedEffective)
        if (target === undefined) {
          throw new Error(
            'Codex model ' + JSON.stringify(requestedEffective) + ' is missing from the catalog',
          )
        }
        if (launch.reasoningEffort !== undefined) {
          if (!target.reasoningEfforts.includes(launch.reasoningEffort)) {
            throw new TypeError(
              'unknown Codex reasoning effort ' +
                JSON.stringify(launch.reasoningEffort) +
                ' for model ' +
                JSON.stringify(requestedEffective),
            )
          }
        } else {
          defaultReasoningEffortOf(modelDefaults, target)
        }
      }
      const sharedConfig = {
        mcp_servers: { dsh: toolBridge.mcpServerConfig() },
        ...(instance.disableNativeSubagents
          ? {
              agents: { enabled: false },
              features: { multi_agent_v2: false },
            }
          : {}),
      }
      let nativeThreadId: string
      let nativeModel: string
      switch (source.kind) {
        case 'create': {
          const response = threadStartResponseSchema.parse(
            await appServer.request('thread/start', {
              cwd: launch.cwd,
              ...(requestedEffective === null ? {} : { model: requestedEffective }),
              approvalPolicy: modeDef.approvalPolicy,
              approvalsReviewer: modeDef.approvalsReviewer,
              sandbox: modeDef.sandbox,
              config: sharedConfig,
            }),
          )
          nativeThreadId = response.thread.id
          nativeModel = response.model
          break
        }
        case 'resume':
        case 'import': {
          const response = threadResumeResponseSchema.parse(
            await appServer.request('thread/resume', {
              threadId: source.handle.threadId,
              cwd: launch.cwd,
              ...(requestedEffective === null ? {} : { model: requestedEffective }),
              approvalPolicy: modeDef.approvalPolicy,
              approvalsReviewer: modeDef.approvalsReviewer,
              sandbox: modeDef.sandbox,
              config: sharedConfig,
              excludeTurns: true,
            }),
          )
          nativeThreadId = response.thread.id
          nativeModel = response.model
          break
        }
        case 'fork': {
          const response = threadForkResponseSchema.parse(
            await appServer.request('thread/fork', {
              threadId: source.handle.threadId,
              cwd: launch.cwd,
              ...(requestedEffective === null ? {} : { model: requestedEffective }),
              approvalPolicy: modeDef.approvalPolicy,
              approvalsReviewer: modeDef.approvalsReviewer,
              sandbox: modeDef.sandbox,
              config: sharedConfig,
            }),
          )
          nativeThreadId = response.thread.id
          nativeModel = response.model
          break
        }
        case 'revert': {
          const response = threadForkResponseSchema.parse(
            await appServer.request('thread/fork', {
              threadId: source.handle.threadId,
              cwd: launch.cwd,
              ...(requestedEffective === null ? {} : { model: requestedEffective }),
              approvalPolicy: modeDef.approvalPolicy,
              approvalsReviewer: modeDef.approvalsReviewer,
              sandbox: modeDef.sandbox,
              config: sharedConfig,
              lastTurnId: source.lastTurnId,
            }),
          )
          nativeThreadId = response.thread.id
          nativeModel = response.model
          break
        }
        default: {
          const exhaustive: never = source
          throw new Error('unknown Codex launch source ' + JSON.stringify(exhaustive))
        }
      }
      if (writeHandle) createdThreadId = nativeThreadId
      let effectiveModel = requestedEffective ?? nativeModel
      effectiveModel = resolveRequestedModel(modelCatalog, effectiveModel)
      addExplicitModel(effectiveModel)
      const catalog = buildHubCatalog(modelCatalog, modelDefaults)
      const chosen = catalog.models.find((model) => model.id === effectiveModel)
      if (chosen === undefined)
        throw new Error(
          'Codex model ' + JSON.stringify(effectiveModel) + ' is missing from the catalog',
        )
      let reasoningEffort: string | null
      if (launch.reasoningEffort !== undefined) {
        const supported = chosen.reasoningEfforts.some(
          (effort) => effort.id === launch.reasoningEffort,
        )
        if (!supported) {
          throw new TypeError(
            'unknown Codex reasoning effort ' +
              JSON.stringify(launch.reasoningEffort) +
              ' for model ' +
              JSON.stringify(effectiveModel),
          )
        }
        reasoningEffort = launch.reasoningEffort
      } else {
        reasoningEffort = chosen.defaultReasoningEffort
      }
      const config = buildConfig(effectiveModel, reasoningEffort, initialMode)
      if (writeHandle || explicitModelsChanged) {
        await launch.persistence.write(nativePersistence(nativeThreadId, [...explicitModels]))
      }
      const disposeSharedSkill = skill.dispose
      const createdSession = new CodexSession({
        launch,
        server: appServer,
        toolBridge,
        warn,
        disposeSharedSkill,
        nativeThreadId,
        catalog,
        config,
        defaultMode: instance.defaultMode,
        newId,
      })
      session = createdSession
      mountedSkill = null
      launch.signal.removeEventListener('abort', onStartupAbort)
      if (launch.signal.aborted) {
        if (createdThreadId !== null) await archiveCreatedThread(appServer, warn, createdThreadId)
        await createdSession.dispose()
        throw new Error('Codex session start was aborted', { cause: launch.signal.reason })
      }
      server = null
      createdThreadId = null
      return createdSession
    } catch (error: unknown) {
      launch.signal.removeEventListener('abort', onStartupAbort)
      if (session !== null) {
        if (createdThreadId !== null && server !== null) {
          await archiveCreatedThread(server, warn, createdThreadId)
        }
        try {
          await session.dispose()
        } catch (cleanupError: unknown) {
          warn('codex: session cleanup failed: ' + messageOfError(cleanupError))
        }
      } else {
        if (createdThreadId !== null && server !== null) {
          await archiveCreatedThread(server, warn, createdThreadId)
        }
        if (server !== null) {
          try {
            await server.close()
          } catch (cleanupError: unknown) {
            warn('codex: app-server cleanup failed: ' + messageOfError(cleanupError))
          }
        }
      }
      try {
        await toolBridge.close()
      } catch (cleanupError: unknown) {
        warn('codex: MCP bridge cleanup failed: ' + messageOfError(cleanupError))
      }
      if (mountedSkill !== null) {
        try {
          await mountedSkill.dispose()
        } catch (cleanupError: unknown) {
          warn('codex: shared skill cleanup failed: ' + messageOfError(cleanupError))
        }
      }
      const tail = serverStderr(server)
      const diagnostic =
        messageOfError(error) + (tail.length === 0 ? '' : '\nCodex stderr:\n' + tail.slice(-2000))
      throw new Error(`Codex session startup failed (${executable}, ${version}): ${diagnostic}`, {
        cause: error,
      })
    }
  }

  async describe(): Promise<HarnessSessionInfo> {
    return {
      config: { ...this.configValue, providerOptions: { ...this.configValue.providerOptions } },
      catalog: this.catalog,
    }
  }

  async send(
    input: HarnessInput,
    mode: HarnessInputMode,
    context: HarnessSendContext,
  ): Promise<void> {
    if (this.disposed) throw new Error('Codex session is disposed')
    if (input.type !== 'message') throw new Error('Codex adapter does not support commands')
    const active = this.activeTurn
    if (mode === 'followup' && active !== null) throw new Error('a Codex turn is already active')
    if (mode === 'steer') {
      if (active === null) throw new Error('Codex steer input requires an active turn')
      if (active.turnId !== context.turnId)
        throw new Error('Codex steer input belongs to another turn')
    }
    if (mode === 'inject' && active !== null && active.turnId !== context.turnId) {
      throw new Error('Codex inject input belongs to another turn')
    }
    const blocks = input.messages.flatMap((message) => [...message.content])
    const userInputs = await this.buildUserInputs(blocks, this.launch.signal)
    if (this.disposed) throw new Error('Codex session is disposed')
    if (mode === 'inject') {
      this.pendingInject.push(...userInputs)
      return
    }
    if (mode === 'followup') {
      await this.toolBridge.refresh()
      const buffered = this.pendingInject.splice(0)
      const combined = [...buffered, ...userInputs]
      const turn: ActiveTurn = {
        turnId: context.turnId,
        model: this.configValue.model,
        nativeTurnId: null,
        turnWaiters: [],
        cancel: null,
        pendingAssistant: null,
        pendingReasoning: [],
        pendingUsage: null,
        emittedFinalAnswer: false,
        planText: null,
        externalToolCalls: new Map(),
        dshToolCallIds: new Set(),
        streamBlocks: new Map(),
        nextStreamIndex: 0,
      }
      this.activeTurn = turn
      const params = this.turnStartParams(turn, combined)
      try {
        const response = turnStartResponseSchema.parse(
          await this.server.request('turn/start', params),
        )
        this.setNativeTurnId(turn, response.turn.id)
      } catch (error: unknown) {
        if (this.activeTurn === turn) this.clearActiveTurn(turn)
        this.pendingInject.unshift(...buffered)
        throw error
      }
      return
    }
    if (active === null) throw new Error('Codex steer input requires an active turn')
    const buffered = this.pendingInject.splice(0)
    const combined = [...buffered, ...userInputs]
    try {
      const nativeTurnId = await this.waitNativeTurnId(active)
      if (this.disposed) throw new Error('Codex session is disposed')
      if (nativeTurnId === null || this.activeTurn !== active) {
        throw new Error('Codex active turn ended before steer was delivered')
      }
      const response = turnSteerResponseSchema.parse(
        await this.server.request('turn/steer', {
          threadId: this.nativeThreadId,
          input: combined,
          expectedTurnId: nativeTurnId,
        }),
      )
      if (response.turnId !== nativeTurnId) {
        throw new Error('Codex returned an invalid steer acknowledgement')
      }
    } catch (error: unknown) {
      this.pendingInject.unshift(...buffered)
      throw error
    }
  }

  async setModel(model: string, reasoningEffort?: string): Promise<HarnessSessionInfo> {
    const target = this.catalog.models.find((candidate) => candidate.id === model)
    if (target === undefined) throw new Error('unknown Codex model ' + JSON.stringify(model))
    if (
      reasoningEffort !== undefined &&
      !target.reasoningEfforts.some((effort) => effort.id === reasoningEffort)
    ) {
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
      const next = resolveModeId(changes.mode, this.defaultMode)
      this.configValue = buildConfig(this.configValue.model, this.configValue.reasoningEffort, next)
    }
    return await this.describe()
  }

  async interrupt(): Promise<void> {
    const turn = this.activeTurn
    if (turn === null) return
    if (turn.cancel !== null) {
      await turn.cancel.settled
      if (turn.cancel.error !== null) throw turn.cancel.error.value
      return
    }
    const deferred = Promise.withResolvers<void>()
    const cancel: CancelState = {
      settled: deferred.promise,
      resolve: deferred.resolve,
      error: null,
    }
    turn.cancel = cancel
    const nativeTurnId = await this.waitNativeTurnId(turn)
    if (this.activeTurn !== turn) {
      await cancel.settled
      if (cancel.error !== null) throw cancel.error.value
      return
    }
    if (nativeTurnId === null) {
      const error = new Error('Codex turn ended before interrupt was sent')
      cancel.error = { value: error }
      this.clearActiveTurn(turn)
      throw error
    }
    try {
      await this.server.request('turn/interrupt', {
        threadId: this.nativeThreadId,
        turnId: nativeTurnId,
      })
    } catch (error: unknown) {
      cancel.error = { value: error }
      if (this.activeTurn === turn) {
        this.flushPendingAssistant(turn, { interrupted: true })
        this.settleExternalToolCalls(turn, {
          status: 'cancelled',
          output: null,
          error: null,
          truncated: false,
        })
        this.eventQueue.push({ type: 'turn-end', turnId: turn.turnId, reason: 'aborted' })
        this.clearActiveTurn(turn)
      } else {
        cancel.resolve()
      }
      this.eventQueue.close()
      throw error
    }
    await cancel.settled
    if (cancel.error !== null) throw cancel.error.value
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
    if (this.disposePromise === null) this.disposePromise = this.disposeNow()
    return this.disposePromise
  }

  private async disposeNow(): Promise<void> {
    this.disposed = true
    this.launch.signal.removeEventListener('abort', this.lifetimeAbort)
    const turn = this.activeTurn
    if (turn !== null) this.clearActiveTurn(turn)
    try {
      await this.server.close()
    } catch (error: unknown) {
      this.warn('codex: app-server close failed: ' + messageOfError(error))
    }
    try {
      await this.toolBridge.close()
    } catch (error: unknown) {
      this.warn('codex: MCP bridge close failed: ' + messageOfError(error))
    }
    this.eventQueue.close()
    try {
      await this.disposeSharedSkill()
    } catch (error: unknown) {
      this.warn('codex: shared skill cleanup failed: ' + messageOfError(error))
    }
    if (this.mediaDirPromise !== null) {
      try {
        const dir = await this.mediaDirPromise
        await rm(dir, { recursive: true, force: true })
      } catch (error: unknown) {
        this.warn('codex: media cleanup failed: ' + messageOfError(error))
      }
    }
  }

  private async ensureMediaDir(): Promise<string> {
    if (this.disposed) throw new Error('Codex session is disposed')
    if (this.mediaDirPromise === null) {
      this.mediaDirPromise = mkdtemp(join(tmpdir(), 'dsh-agent-codex-media-'))
    }
    return await this.mediaDirPromise
  }

  private async buildUserInputs(
    blocks: readonly ContentBlock[],
    signal: AbortSignal,
  ): Promise<CodexUserInput[]> {
    const inputs: CodexUserInput[] = []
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
          const path = join(
            dir,
            this.newId() + '.' + extensionOfMediaType(image.attachment.mediaType),
          )
          await writeFile(path, image.data)
          if (this.disposed) {
            await rm(path, { force: true })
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

  private turnStartParams(
    turn: ActiveTurn,
    input: readonly CodexUserInput[],
  ): CodexTurnStartParams {
    const modeDef = modeDefinitionOf(this.configValue.mode)
    return {
      threadId: this.nativeThreadId,
      input,
      model: turn.model,
      effort: this.configValue.reasoningEffort,
      approvalPolicy: modeDef.approvalPolicy,
      approvalsReviewer: modeDef.approvalsReviewer,
      sandboxPolicy: sandboxPolicyFor(modeDef),
      collaborationMode: {
        mode: modeDef.collaborationMode,
        settings: {
          model: turn.model,
          reasoning_effort: this.configValue.reasoningEffort,
          developer_instructions: null,
        },
      },
    }
  }

  private async handleDshToolCall(call: DshToolCall): Promise<void> {
    if (this.disposed) throw new Error('Codex session is disposed')
    const turn = this.activeTurn
    if (turn === null) throw new Error('Codex DSH tool call arrived outside an active turn')
    if (turn.cancel !== null) throw new Error('Codex turn was cancelled')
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
    if (turn.nativeTurnId !== null) return
    turn.nativeTurnId = turnId
    for (const waiter of turn.turnWaiters.splice(0)) waiter(turnId)
  }

  private resolveTurnWaiters(turn: ActiveTurn, turnId: string | null): void {
    for (const waiter of turn.turnWaiters.splice(0)) waiter(turnId)
  }

  private waitNativeTurnId(turn: ActiveTurn): Promise<string | null> {
    if (turn.nativeTurnId !== null) return Promise.resolve(turn.nativeTurnId)
    if (this.activeTurn !== turn) return Promise.resolve(null)
    return new Promise((resolve) => {
      turn.turnWaiters.push(resolve)
    })
  }

  private clearActiveTurn(turn: ActiveTurn): void {
    if (this.activeTurn === turn) this.activeTurn = null
    this.resolveTurnWaiters(turn, null)
    if (turn.cancel !== null) turn.cancel.resolve()
  }

  private resetStreamState(turn: ActiveTurn): void {
    turn.streamBlocks = new Map()
    turn.nextStreamIndex = 0
  }

  private pushDelta(
    turn: ActiveTurn,
    block: 'text' | 'reasoning',
    key: string,
    text: string,
  ): void {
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

  private flushPendingAssistant(
    turn: ActiveTurn,
    options?: {
      readonly interrupted?: boolean
      readonly revertToken?: RevertToken
      readonly includeReasoning?: boolean
    },
  ): boolean {
    const pending = turn.pendingAssistant
    const reasoning = options?.includeReasoning === false ? [] : turn.pendingReasoning.splice(0)
    if (pending === null && reasoning.length === 0) return false
    const blocks: ContentBlock[] = [...reasoning]
    if (pending !== null && pending.text.length > 0)
      blocks.push({ type: 'text', text: pending.text })
    turn.pendingAssistant = null
    if (blocks.length === 0) return false
    if (pending !== null && pending.phase !== 'commentary') turn.emittedFinalAnswer = true
    const usage = turn.pendingUsage
    turn.pendingUsage = null
    const event: HarnessEvent = {
      type: 'assistant',
      turnId: turn.turnId,
      content: blocks,
      model: turn.model,
      ...(usage === null ? {} : { usage: hubUsage(usage) }),
      ...(options?.interrupted === true ? { interrupted: true } : {}),
      ...(options?.interrupted !== true && options?.revertToken !== undefined
        ? { revertToken: options.revertToken }
        : {}),
    }
    this.eventQueue.push(event)
    this.resetStreamState(turn)
    return true
  }

  private ensureExternalToolCall(
    turn: ActiveTurn,
    item: CodexThreadItem,
  ): ExternalToolCallState | null {
    const existing = turn.externalToolCalls.get(item.id)
    if (existing !== undefined) return existing
    const call = toolCallFromItem(item)
    if (call === null) return null
    const state: ExternalToolCallState = { call, finished: false }
    turn.externalToolCalls.set(item.id, state)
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
    if (this.disposed || this.protocolFailed) return
    try {
      this.dispatchNotification(method, rawParams)
    } catch (error: unknown) {
      this.handleProtocolFailure(error)
    }
  }

  private dispatchNotification(method: string, rawParams: unknown): void {
    switch (method) {
      case 'warning': {
        const params = warningNotificationSchema.parse(rawParams)
        this.warnOnce('warning:' + params.message, 'codex: ' + params.message)
        return
      }
      case 'mcpServer/startupStatus/updated': {
        const params = mcpServerStatusUpdatedNotificationSchema.parse(rawParams)
        if (params.status === 'failed') {
          const error = params.error ?? params.failureReason ?? 'startup failed'
          this.warnOnce(
            'mcp:' + params.name + ':' + error,
            'codex: MCP server ' + params.name + ' failed to start: ' + error,
          )
        }
        return
      }
      case 'turn/started': {
        const params = turnStartedNotificationSchema.parse(rawParams)
        if (params.threadId !== this.nativeThreadId) return
        const turn = this.activeTurn
        if (turn !== null) this.setNativeTurnId(turn, params.turn.id)
        return
      }
      case 'turn/completed':
        this.handleTurnCompleted(turnCompletedNotificationSchema.parse(rawParams))
        return
      case 'item/started':
      case 'item/completed': {
        const params = itemNotificationSchema.parse(rawParams)
        const turn = this.matchingTurn(params)
        if (turn === null) return
        const item = parseKnownItem(params.item)
        if (item === null) return
        if (method === 'item/started') this.handleItemStarted(turn, item)
        else this.handleItemCompleted(turn, item)
        return
      }
      case 'item/agentMessage/delta': {
        const params = agentMessageDeltaNotificationSchema.parse(rawParams)
        const turn = this.matchingTurn(params)
        if (turn === null || turn.cancel !== null) return
        this.pushDelta(turn, 'text', params.itemId, params.delta)
        return
      }
      case 'item/reasoning/summaryTextDelta': {
        const params = reasoningSummaryDeltaNotificationSchema.parse(rawParams)
        const turn = this.matchingTurn(params)
        if (turn === null || turn.cancel !== null) return
        this.pushDelta(
          turn,
          'reasoning',
          params.itemId + '|summary|' + String(params.summaryIndex),
          params.delta,
        )
        return
      }
      case 'item/reasoning/textDelta': {
        const params = reasoningTextDeltaNotificationSchema.parse(rawParams)
        const turn = this.matchingTurn(params)
        if (turn === null || turn.cancel !== null) return
        this.pushDelta(
          turn,
          'reasoning',
          params.itemId + '|content|' + String(params.contentIndex),
          params.delta,
        )
        return
      }
      case 'thread/tokenUsage/updated':
        this.handleTokenUsage(tokenUsageUpdatedNotificationSchema.parse(rawParams))
        return
      case 'thread/settings/updated':
        this.handleThreadSettings(threadSettingsUpdatedNotificationSchema.parse(rawParams))
        return
      default:
        return
    }
  }

  private handleProtocolFailure(error: unknown): void {
    if (this.protocolFailed || this.disposed) return
    this.protocolFailed = true
    const message = 'Codex app-server protocol error: ' + messageOfError(error)
    this.warnOnce('protocol:' + message, 'codex: ' + message)
    const turn = this.activeTurn
    if (turn !== null) {
      if (turn.cancel !== null) {
        this.flushPendingAssistant(turn, { interrupted: true })
        this.settleExternalToolCalls(turn, {
          status: 'cancelled',
          output: null,
          error: null,
          truncated: false,
        })
        this.eventQueue.push({ type: 'turn-end', turnId: turn.turnId, reason: 'aborted' })
      } else {
        this.flushPendingAssistant(turn)
        this.settleExternalToolCalls(turn, {
          status: 'failed',
          output: null,
          error: 'Codex protocol error',
          truncated: false,
        })
        this.eventQueue.push({
          type: 'turn-end',
          turnId: turn.turnId,
          reason: 'error',
          error: { message, code: 'CODEX_PROTOCOL' },
        })
      }
      this.clearActiveTurn(turn)
    }
    this.eventQueue.close()
    void this.server.close().catch((closeError: unknown) => {
      this.warn('codex: app-server close failed: ' + messageOfError(closeError))
    })
  }

  private warnOnce(key: string, message: string): void {
    if (this.warnedMessages.has(key)) return
    this.warnedMessages.add(key)
    this.warn(message)
  }

  private handleTokenUsage(params: TokenUsageUpdatedNotification): void {
    const turn = this.matchingTurn(params)
    if (turn === null || turn.cancel !== null) return
    const usage = parseTokenUsage(params.tokenUsage.last)
    turn.pendingUsage = addUsage(turn.pendingUsage, usage)
  }

  private handleThreadSettings(params: ThreadSettingsUpdatedNotification): void {
    if (params.threadId !== this.nativeThreadId) return
    this.reportCwd(params.threadSettings.cwd)
  }

  private matchingTurn(params: {
    readonly threadId: string
    readonly turnId: string
  }): ActiveTurn | null {
    if (params.threadId !== this.nativeThreadId) return null
    const turn = this.activeTurn
    if (turn === null) return null
    if (turn.nativeTurnId === null) this.setNativeTurnId(turn, params.turnId)
    else if (turn.nativeTurnId !== params.turnId) return null
    return turn
  }

  private handleItemStarted(turn: ActiveTurn, item: CodexThreadItem): void {
    switch (item.type) {
      case 'agentMessage':
      case 'plan':
        if (turn.pendingAssistant !== null)
          this.flushPendingAssistant(turn, { includeReasoning: false })
        return
      case 'commandExecution':
      case 'fileChange':
      case 'mcpToolCall':
      case 'webSearch':
      case 'dynamicToolCall':
        if (turn.pendingAssistant !== null || turn.pendingReasoning.length > 0)
          this.flushPendingAssistant(turn)
        this.ensureExternalToolCall(turn, item)
        return
      case 'reasoning':
      case 'userMessage':
        if (turn.pendingAssistant !== null || turn.pendingReasoning.length > 0)
          this.flushPendingAssistant(turn)
        return
      default: {
        const exhaustive: never = item
        throw new TypeError('unexpected Codex item ' + JSON.stringify(exhaustive))
      }
    }
  }

  private handleItemCompleted(turn: ActiveTurn, item: CodexThreadItem): void {
    switch (item.type) {
      case 'agentMessage': {
        const text = agentMessageText(item)
        if (text.length > 0) {
          if (turn.pendingAssistant !== null && turn.pendingAssistant.itemId !== item.id) {
            this.flushPendingAssistant(turn)
          }
          turn.pendingAssistant = { itemId: item.id, text, phase: item.phase }
        }
        return
      }
      case 'reasoning': {
        const text = reasoningText(item)
        if (text !== null) turn.pendingReasoning.push({ type: 'reasoning', text })
        return
      }
      case 'plan':
        if (item.text.length > 0) turn.planText = item.text
        return
      case 'commandExecution':
      case 'fileChange':
      case 'mcpToolCall':
      case 'webSearch':
      case 'dynamicToolCall': {
        const state = this.ensureExternalToolCall(turn, item)
        if (state === null || state.finished) return
        const result = toolResultFromItem(state.call, item)
        if (result === null) return
        state.finished = true
        this.eventQueue.push({ type: 'external-tool-result', turnId: turn.turnId, result })
        return
      }
      case 'userMessage':
        return
      default: {
        const exhaustive: never = item
        throw new TypeError('unexpected Codex item ' + JSON.stringify(exhaustive))
      }
    }
  }

  private handleTurnCompleted(params: TurnCompletedNotification): void {
    if (params.threadId !== this.nativeThreadId) return
    const turn = this.activeTurn
    if (turn === null) return
    const nativeTurnId = params.turn.id
    if (turn.nativeTurnId === null) this.setNativeTurnId(turn, nativeTurnId)
    else if (turn.nativeTurnId !== nativeTurnId) return
    const outcome = translateTurnEnd(params.turn)
    if (outcome === null) return
    if (turn.cancel !== null) {
      this.flushPendingAssistant(turn, { interrupted: true })
      this.settleExternalToolCalls(turn, {
        status: 'cancelled',
        output: null,
        error: null,
        truncated: false,
      })
      this.eventQueue.push({ type: 'turn-end', turnId: turn.turnId, reason: 'aborted' })
      this.clearActiveTurn(turn)
      return
    }
    if (outcome.reason === 'completed') {
      if (!turn.emittedFinalAnswer) {
        const pendingIsFinal =
          turn.pendingAssistant !== null && turn.pendingAssistant.phase !== 'commentary'
        if (!pendingIsFinal && turn.planText !== null) {
          if (turn.pendingAssistant !== null)
            this.flushPendingAssistant(turn, { includeReasoning: false })
          turn.pendingAssistant = { itemId: 'plan', text: turn.planText, phase: 'final_answer' }
        }
      }
      const revertToken: RevertToken = { version: 1, lastTurnId: nativeTurnId }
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
    this.settleExternalToolCalls(
      turn,
      outcome.reason === 'aborted'
        ? { status: 'cancelled', output: null, error: null, truncated: false }
        : {
            status: 'failed',
            output: null,
            error: 'Tool result was not reported',
            truncated: false,
          },
    )
    this.eventQueue.push(
      outcome.reason === 'error'
        ? { type: 'turn-end', turnId: turn.turnId, reason: 'error', error: outcome.error }
        : { type: 'turn-end', turnId: turn.turnId, reason: outcome.reason },
    )
    this.clearActiveTurn(turn)
  }

  private handleServerExit(info: CodexExitInfo): void {
    if (this.disposed) return
    const tail = this.server.stderrTail().trim()
    const reason =
      info.kind === 'error'
        ? 'Codex app-server process failed: ' + messageOfError(info.error)
        : 'Codex app-server exited before the turn completed (code ' +
          String(info.code) +
          ', signal ' +
          String(info.signal) +
          ')'
    const message = tail.length === 0 ? reason : reason + '\nCodex stderr:\n' + tail.slice(-2000)
    const turn = this.activeTurn
    if (turn === null) {
      this.eventQueue.close()
      return
    }
    if (turn.cancel !== null) {
      this.flushPendingAssistant(turn, { interrupted: true })
      this.settleExternalToolCalls(turn, {
        status: 'cancelled',
        output: null,
        error: null,
        truncated: false,
      })
      this.eventQueue.push({ type: 'turn-end', turnId: turn.turnId, reason: 'aborted' })
      this.clearActiveTurn(turn)
      this.eventQueue.close()
      return
    }
    this.flushPendingAssistant(turn)
    this.settleExternalToolCalls(turn, {
      status: 'failed',
      output: null,
      error: 'Codex process failed',
      truncated: false,
    })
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

function serverStderr(server: CodexAppServer | null): string {
  return server === null ? '' : server.stderrTail().trim()
}

async function archiveCreatedThread(
  server: CodexAppServer,
  warn: (message: string) => void,
  threadId: string,
): Promise<void> {
  try {
    await server.request('thread/archive', { threadId })
  } catch (error: unknown) {
    warn('codex: failed to archive orphan thread ' + threadId + ': ' + messageOfError(error))
  }
}
