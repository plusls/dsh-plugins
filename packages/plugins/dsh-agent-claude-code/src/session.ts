/** Claude Code HarnessSession：官方 Agent SDK 进程、事件翻译与 DSH 会话契约。 */

import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  EffortLevel,
  HookInput,
  HookJSONOutput,
  Options,
  PostModelSwitchHookInput,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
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
import type { ClaudeQuery, ClaudeRuntime } from './runtime.ts'
import {
  buildHubCatalog,
  isEffortLevel,
  isModeId,
  modelIdForSwitch,
  parseModelCatalog,
  prepareModelCatalog,
  resolveClaudeModelId,
  resolveRequestedModel,
  withExplicitModel,
  type ClaudeModeId,
  type ClaudeModelCatalog,
  type ReasoningDefaults,
} from './catalog.ts'
import { instanceEnvironment, type ClaudeInstance } from './instances.ts'
import { asRecord } from './record.ts'
import { createCanUseTool } from './permissions.ts'
import { LaunchToolBridge, TOOL_SERVER_NAME } from './tools.ts'
import {
  containsToolCall,
  externalToolResultFor,
  messageOfError,
  queuedTurnCount,
  translateAssistant,
  translateResult,
  translateStreamDelta,
  translateStreamMessageStart,
  translateToolResults,
  type TranslatedAssistant,
} from './translate.ts'

const PERSISTENCE_VERSION = 1
// 外部 harness 自己执行与审批；只禁用原生子代理创建/控制入口，旧名由 SDK 别名映射。
const DISALLOWED_CLAUDE_NATIVE_TOOLS = [
  'Agent',
  'Workflow',
  'ListAgents',
  'SendMessage',
  'SubagentHandback',
]
// Claude Code 自带时间和工作区上下文机制，DSH 的 time-context 会重复；其余来源按顺序
// 转发，保留工作区指令、runtime context、Agent Hub 快照与插件提醒（如任务板）。
const SKIPPED_INPUT_SOURCE_KINDS = new Set(['time-context'])

interface MountedSharedSkill {
  readonly path: string
  dispose: () => Promise<void>
}

async function mountSharedSkill(skill: HarnessSharedSkill): Promise<MountedSharedSkill> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(skill.name)) {
    throw new TypeError('invalid shared DSH skill name: ' + JSON.stringify(skill.name))
  }
  const root = await mkdtemp(join(tmpdir(), 'dsh-agent-claude-code-skill-'))
  const dispose = async (): Promise<void> => {
    await rm(root, { recursive: true, force: true })
  }
  try {
    await mkdir(join(root, '.claude-plugin'))
    await mkdir(join(root, 'skills', skill.name), { recursive: true })
    await writeFile(
      join(root, '.claude-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'dsh-agent-hub',
        version: '0.1.0',
        description: 'DeepSeek Harness shared skill provided by Agent Hub',
      }) + '\n',
    )
    await writeFile(join(root, 'skills', skill.name, 'SKILL.md'), skill.content)
    return { path: root, dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}

export interface ClaudeSessionStart {
  readonly launch: HarnessLaunch
  readonly runtime: ClaudeRuntime
  readonly executable: string
  readonly version: string
  readonly instance: ClaudeInstance
  readonly warn: (message: string) => void
}

interface ActiveTurn {
  readonly turnId: string
  cancelRequested: boolean
  cancelSettled?: Promise<void>
  resolveCancel?: () => void
  rejectCancel?: (error: unknown) => void
  pendingAssistant: PendingAssistant | undefined
  // 原生 Claude Code 工具不进入 DSH tool-call；按 Hub externalTools 契约记录主线调用与结果。
  externalToolCalls: Map<string, ExternalToolCallState>
  // Hub 的流式 attempt 以 step 为单位并要求同一 index 的类型稳定；Claude API 消息内的
  // content block index 在每条消息独立从 0 开始，因此按消息+块重新编码为连续 index。
  streamBlocks: Map<string, number>
  nextStreamIndex: number
  streamMessageId: string | undefined
}

interface PendingAssistant {
  readonly messageId: string
  readonly content: ContentBlock[]
  usage: TranslatedAssistant['usage']
  model: string | undefined
  uuid: string | undefined
}

interface ExternalToolCallState {
  readonly call: ExternalToolCall
  finished: boolean
}

interface EventQueue extends AsyncIterableIterator<HarnessEvent> {
  push: (event: HarnessEvent) => void
  close: () => void
}

interface InputQueue extends AsyncIterableIterator<SDKUserMessage> {
  push: (message: SDKUserMessage) => void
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

export interface NativeSessionHandle {
  readonly sessionId: string
  readonly explicitModels: readonly string[]
}

export function nativePersistence(
  sessionId: string,
  explicitModels: readonly string[] = [],
): HarnessPersistence {
  return {
    version: PERSISTENCE_VERSION,
    data: explicitModels.length === 0 ? { sessionId } : { sessionId, models: [...explicitModels] },
  }
}

export function readNativeSession(
  state: HarnessPersistence | null | undefined,
): NativeSessionHandle {
  if (state === undefined || state === null) {
    throw new Error('Claude Code native session handle is missing; the Session cannot be resumed')
  }
  if (state.version !== PERSISTENCE_VERSION) {
    throw new Error(
      'unsupported Claude Code native session handle version ' + String(state.version),
    )
  }
  const data = asRecord(state.data)
  const sessionId = data === undefined ? undefined : data['sessionId']
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new TypeError('Claude Code native session handle has no sessionId')
  }
  const rawModels = data?.['models']
  if (
    rawModels !== undefined &&
    (!Array.isArray(rawModels) ||
      rawModels.some((value) => typeof value !== 'string' || value.length === 0))
  ) {
    throw new TypeError('Claude Code native session handle has invalid models')
  }
  return { sessionId, explicitModels: rawModels === undefined ? [] : [...new Set(rawModels)] }
}

export function readNativeSessionId(state: HarnessPersistence | null | undefined): string {
  return readNativeSession(state).sessionId
}

export function resolveMode(
  value: string | null | undefined,
  fallback: ClaudeModeId,
): ClaudeModeId {
  if (value === undefined || value === null) return fallback
  if (!isModeId(value)) throw new TypeError('unknown Claude Code mode ' + JSON.stringify(value))
  return value
}

export interface ClaudeConfigState extends HarnessConfigState {
  readonly mode: ClaudeModeId
}

export function buildConfig(
  model: string,
  reasoningEffort: string | null,
  mode: ClaudeModeId,
): ClaudeConfigState {
  return {
    model,
    providerOptions: {},
    reasoningEffort,
    mode,
  }
}

export function effortLevelOf(value: string): EffortLevel {
  if (!isEffortLevel(value))
    throw new TypeError('unknown Claude Code reasoning effort ' + JSON.stringify(value))
  return value
}

type UserContent = Exclude<SDKUserMessage['message']['content'], string>

async function userContent(
  launch: HarnessLaunch,
  blocks: readonly ContentBlock[],
  signal: AbortSignal,
): Promise<UserContent> {
  const content: UserContent = []
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        content.push({ type: 'text', text: block.text })
        break
      case 'image': {
        const image = await launch.attachments.readImage(block.attachment, signal)
        content.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: image.attachment.mediaType,
            data: Buffer.from(image.data).toString('base64'),
          },
        })
        break
      }
      case 'file':
        throw new TypeError('Claude Code adapter does not support file input')
      default:
        throw new TypeError('Claude Code adapter only accepts text and image input')
    }
  }
  if (content.length === 0) throw new TypeError('Claude Code input content must not be empty')
  return content
}

export class ClaudeCodeSession implements HarnessSession {
  private readonly query: ClaudeQuery
  private readonly inputQueue: InputQueue
  private readonly eventQueue: EventQueue = new AsyncQueue<HarnessEvent>()
  private readonly controller: AbortController
  private readonly signal: AbortSignal
  private readonly warn: (message: string) => void
  private readonly stderrTail: { value: string }
  private readonly launch: HarnessLaunch
  private readonly toolBridge: LaunchToolBridge
  private catalog: HarnessSessionInfo['catalog']
  private modelCatalog: ClaudeModelCatalog
  private readonly modelDefaults: ReasoningDefaults
  private readonly acceptResumedModel: boolean
  private readonly explicitModels: Set<string>
  private readonly nativeSessionId: string
  private readonly defaultMode: ClaudeModeId
  private readonly lifetimeAbort = (): void => {
    void this.dispose()
  }
  private configValue: ClaudeConfigState
  private activeTurn: ActiveTurn | undefined
  private readonly disposeSharedSkill: () => Promise<void>
  private reportedCwd: string
  private disposed = false
  private disposePromise: Promise<void> | undefined
  private readonly pumpDone: Promise<void>

  private constructor(init: {
    readonly launch: HarnessLaunch
    readonly query: ClaudeQuery
    readonly inputQueue: InputQueue
    readonly controller: AbortController
    readonly warn: (message: string) => void
    readonly stderrTail: { value: string }
    readonly toolBridge: LaunchToolBridge
    readonly nativeSessionId: string
    readonly catalog: HarnessSessionInfo['catalog']
    readonly modelCatalog: ClaudeModelCatalog
    readonly modelDefaults: ReasoningDefaults
    readonly acceptResumedModel: boolean
    readonly explicitModels: readonly string[]
    readonly config: ClaudeConfigState
    readonly defaultMode: ClaudeModeId
    readonly disposeSharedSkill: () => Promise<void>
  }) {
    this.launch = init.launch
    this.query = init.query
    this.inputQueue = init.inputQueue
    this.controller = init.controller
    this.signal = init.launch.signal
    this.warn = init.warn
    this.stderrTail = init.stderrTail
    this.toolBridge = init.toolBridge
    this.nativeSessionId = init.nativeSessionId
    this.catalog = init.catalog
    this.modelCatalog = init.modelCatalog
    this.modelDefaults = init.modelDefaults
    this.acceptResumedModel = init.acceptResumedModel
    this.explicitModels = new Set(init.explicitModels)
    this.configValue = init.config
    this.defaultMode = init.defaultMode
    this.disposeSharedSkill = init.disposeSharedSkill
    this.reportedCwd = init.launch.cwd
    this.pumpDone = this.runPump()
    if (this.signal.aborted) void this.dispose()
    else this.signal.addEventListener('abort', this.lifetimeAbort, { once: true })
  }

  /** 打开一个原生 Claude Code 会话，读取目录并应用 launch 的选择。 */
  static async open(init: ClaudeSessionStart): Promise<ClaudeCodeSession> {
    const { launch, runtime, executable, version, instance, warn } = init
    if (
      launch.config.providerOptions !== undefined &&
      Object.keys(launch.config.providerOptions).length > 0
    ) {
      throw new TypeError('Claude Code adapter does not support provider options')
    }
    const initialMode = resolveMode(launch.config.mode, instance.defaultMode)
    const stored = await launch.persistence.read()
    const origin = launch.origin
    let nativeSessionId: string
    let writeHandle = false
    let resume: string | undefined
    let forkSession = false
    let resumeSessionAt: string | undefined
    let preservedModels: readonly string[] = []
    switch (origin.kind) {
      case 'create':
        nativeSessionId = randomUUID()
        writeHandle = true
        break
      case 'resume':
      case 'import': {
        const handle = readNativeSession(stored)
        nativeSessionId = handle.sessionId
        preservedModels = handle.explicitModels
        resume = nativeSessionId
        break
      }
      case 'fork': {
        const handle = readNativeSession(stored)
        const parent = handle.sessionId
        preservedModels = handle.explicitModels
        nativeSessionId = randomUUID()
        resume = parent
        forkSession = true
        writeHandle = true
        break
      }
      case 'revert': {
        const handle = readNativeSession(stored)
        const parent = handle.sessionId
        preservedModels = handle.explicitModels
        if (typeof origin.token !== 'string' || origin.token.length === 0) {
          throw new TypeError('Claude Code revert token must be a non-empty string')
        }
        nativeSessionId = randomUUID()
        resume = parent
        forkSession = true
        resumeSessionAt = origin.token
        writeHandle = true
        break
      }
      default: {
        const exhaustive: never = origin
        throw new Error('unknown Claude Code launch origin ' + String(exhaustive))
      }
    }
    if (launch.signal.aborted) throw new Error('Claude Code session start was aborted')
    const controller = new AbortController()
    const stderrTail = { value: '' }
    const appendStderr = (data: string): void => {
      stderrTail.value = (stderrTail.value + data).slice(-4000)
    }
    const toolBridge = new LaunchToolBridge(launch, warn)
    const inputQueue: InputQueue = new AsyncQueue<SDKUserMessage>()
    const abortInitializing = (): void => {
      controller.abort(launch.signal.reason)
      inputQueue.close()
    }
    let query: ClaudeQuery | undefined
    let session: ClaudeCodeSession | undefined
    let mountedSkill: MountedSharedSkill | undefined
    let pendingCwd: string | undefined
    let pendingModelSwitch: PostModelSwitchHookInput | undefined
    const canUseTool = createCanUseTool(launch, {
      onPlanApproved: async () => {
        if (session === undefined) throw new Error('Claude Code session is not initialized yet')
        await session.planApproved()
      },
    })
    launch.signal.addEventListener('abort', abortInitializing, { once: true })
    try {
      await toolBridge.refresh()
      const sharedSkill = await mountSharedSkill(readSharedSkill())
      mountedSkill = sharedSkill
      const options: Options = {
        abortController: controller,
        pathToClaudeCodeExecutable: executable,
        cwd: launch.cwd,
        env: instanceEnvironment(instance),
        settingSources: ['user', 'project', 'local'],
        // 外部 harness 保留 Claude Code 原生 preset，不追加 Hub 组装的完整 DSH system prompt；
        // DSH 原语说明应由 Hub 统一提供共享 skill，工具说明来自 MCP 工具 schema。
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          ...(resume === undefined ? {} : { snapshot: false }),
        },
        mcpServers: {
          [TOOL_SERVER_NAME]: { type: 'sdk', name: TOOL_SERVER_NAME, instance: toolBridge.server },
        },
        plugins: [{ type: 'local', path: sharedSkill.path }],
        tools: { type: 'preset', preset: 'claude_code' },
        disallowedTools: [...DISALLOWED_CLAUDE_NATIVE_TOOLS],
        permissionMode: initialMode,
        includePartialMessages: true,
        canUseTool,
        hooks: {
          CwdChanged: [
            {
              hooks: [
                async (input: HookInput): Promise<HookJSONOutput> => {
                  if (input.hook_event_name === 'CwdChanged' && input.new_cwd.length > 0) {
                    if (session === undefined) pendingCwd = input.new_cwd
                    else session.reportCwd(input.new_cwd)
                  }
                  return { continue: true }
                },
              ],
            },
          ],
          PostModelSwitch: [
            {
              hooks: [
                async (input: HookInput): Promise<HookJSONOutput> => {
                  if (input.hook_event_name === 'PostModelSwitch' && input.source !== 'sdk') {
                    if (session === undefined) pendingModelSwitch = input
                    else await session.reportModelSwitch(input)
                  }
                  return { continue: true }
                },
              ],
            },
          ],
        },
        stderr: appendStderr,
        persistSession: true,
        ...(writeHandle ? { sessionId: nativeSessionId } : {}),
        ...(resume === undefined ? {} : { resume }),
        ...(forkSession ? { forkSession: true } : {}),
        ...(resumeSessionAt === undefined ? {} : { resumeSessionAt }),
      }
      query = runtime.query({ prompt: inputQueue, options })
      const initialization = await query.initializationResult()
      const initRecord = asRecord(initialization)
      const parsedCatalog = parseModelCatalog(initRecord?.['models'])
      const prepared = prepareModelCatalog(parsedCatalog, {
        defaultModel: instance.defaultModel,
        defaultReasoningEfforts: instance.defaultReasoningEfforts,
      })
      let modelCatalog = prepared.catalog
      const modelDefaults = prepared.defaults
      const explicitModels = new Set<string>()
      let explicitModelsChanged = false
      if (!parsedCatalog.models.some((model) => model.id === modelDefaults.defaultModel)) {
        explicitModels.add(modelDefaults.defaultModel)
        explicitModelsChanged = true
      }
      for (const storedModel of preservedModels) {
        const resolved = resolveClaudeModelId(parsedCatalog, storedModel)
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
      let effectiveModel: string
      let resumedModel: string | undefined
      let consumedPendingModelSwitch = false
      if (launch.model !== undefined) {
        effectiveModel = resolveRequestedModel(modelCatalog, launch.model)
        addExplicitModel(effectiveModel)
      } else {
        effectiveModel = modelDefaults.defaultModel
        if (pendingModelSwitch?.source === 'resume') {
          effectiveModel = modelIdForSwitch(
            modelCatalog,
            pendingModelSwitch.requested_model,
            pendingModelSwitch.to_model,
          )
          addExplicitModel(effectiveModel)
          resumedModel = effectiveModel
          consumedPendingModelSwitch = true
        }
      }
      if (!modelCatalog.models.some((model) => model.id === effectiveModel))
        addExplicitModel(effectiveModel)
      if (launch.model !== undefined || resumedModel === undefined) {
        await query.setModel(effectiveModel)
      }
      const catalog = buildHubCatalog(modelCatalog, modelDefaults)
      const chosen = catalog.models.find((model) => model.id === effectiveModel)
      if (chosen === undefined)
        throw new Error(
          'Claude Code model ' + JSON.stringify(effectiveModel) + ' is missing from the catalog',
        )
      let reasoningEffort: string | null
      if (launch.reasoningEffort !== undefined) {
        const supported = chosen.reasoningEfforts.some(
          (effort) => effort.id === launch.reasoningEffort,
        )
        if (!isEffortLevel(launch.reasoningEffort) || !supported) {
          throw new TypeError(
            'unknown Claude Code reasoning effort ' +
              JSON.stringify(launch.reasoningEffort) +
              ' for model ' +
              JSON.stringify(effectiveModel),
          )
        }
        reasoningEffort = launch.reasoningEffort
      } else {
        reasoningEffort = chosen.defaultReasoningEffort
      }
      if (reasoningEffort !== null) {
        await query.applyFlagSettings({ effortLevel: effortLevelOf(reasoningEffort) })
      }
      const config = buildConfig(effectiveModel, reasoningEffort, initialMode)
      if (writeHandle || explicitModelsChanged) {
        await launch.persistence.write(nativePersistence(nativeSessionId, [...explicitModels]))
      }
      session = new ClaudeCodeSession({
        launch,
        query,
        inputQueue,
        controller,
        warn,
        stderrTail,
        toolBridge,
        nativeSessionId,
        catalog,
        modelCatalog,
        modelDefaults,
        acceptResumedModel: launch.model === undefined,
        explicitModels: [...explicitModels],
        config,
        defaultMode: instance.defaultMode,
        disposeSharedSkill: () => sharedSkill.dispose(),
      })
      mountedSkill = undefined
      launch.signal.removeEventListener('abort', abortInitializing)
      if (pendingCwd !== undefined) session.reportCwd(pendingCwd)
      if (pendingModelSwitch !== undefined && !consumedPendingModelSwitch) {
        await session.reportModelSwitch(pendingModelSwitch)
      }
      return session
    } catch (error: unknown) {
      launch.signal.removeEventListener('abort', abortInitializing)
      inputQueue.close()
      controller.abort(error)
      try {
        query?.close()
      } catch {
        /* 关闭失败不覆盖启动错误 */
      }
      await toolBridge.close()
      if (mountedSkill !== undefined) {
        await mountedSkill.dispose().catch((cleanupError: unknown) => {
          warn('claude-code: shared skill cleanup failed: ' + messageOfError(cleanupError))
        })
      }
      const tail = stderrTail.value.trim()
      const diagnostic =
        messageOfError(error) +
        (tail.length === 0 ? '' : '\nClaude Code stderr:\n' + tail.slice(-2000))
      throw new Error(
        `Claude Code session startup failed (${executable}, ${version}): ${diagnostic}`,
        { cause: error },
      )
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
    if (this.disposed) throw new Error('Claude Code session is disposed')
    if (input.type !== 'message') throw new Error('Claude Code adapter does not support commands')
    const active = this.activeTurn
    if (mode === 'followup' && active !== undefined)
      throw new Error('a Claude Code turn is already active')
    if (mode === 'steer') {
      if (active === undefined) throw new Error('Claude Code steer input requires an active turn')
      if (active.turnId !== context.turnId)
        throw new Error('Claude Code steer input belongs to another turn')
    }
    if (mode === 'inject' && active !== undefined && active.turnId !== context.turnId) {
      throw new Error('Claude Code inject input belongs to another turn')
    }
    const blocks = input.messages
      .filter((message) => !SKIPPED_INPUT_SOURCE_KINDS.has(message.source.kind))
      .flatMap((message) => [...message.content])
    if (blocks.length === 0) {
      if (mode === 'inject') return
      throw new TypeError(
        'Claude Code input contains no deliverable content after source filtering',
      )
    }
    if (mode === 'followup') await this.toolBridge.refresh()
    const content = await userContent(this.launch, blocks, this.signal)
    const id = randomUUID()
    const message: SDKUserMessage = {
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      uuid: id,
      session_id: this.nativeSessionId,
      origin: mode === 'inject' ? { kind: 'unclassified' } : { kind: 'human' },
      ...(mode === 'inject' ? { shouldQuery: false } : {}),
      ...(mode === 'steer' ? { priority: 'next' } : {}),
    }
    if (mode === 'followup') {
      this.activeTurn = {
        turnId: context.turnId,
        cancelRequested: false,
        pendingAssistant: undefined,
        externalToolCalls: new Map(),
        streamBlocks: new Map(),
        nextStreamIndex: 0,
        streamMessageId: undefined,
      }
    }
    this.inputQueue.push(message)
  }

  async setModel(model: string, reasoningEffort?: string): Promise<HarnessSessionInfo> {
    const target = this.catalog.models.find((candidate) => candidate.id === model)
    if (target === undefined) throw new Error('unknown Claude Code model ' + JSON.stringify(model))
    if (
      reasoningEffort !== undefined &&
      (!isEffortLevel(reasoningEffort) ||
        !target.reasoningEfforts.some((effort) => effort.id === reasoningEffort))
    ) {
      throw new Error('unknown Claude Code reasoning effort ' + JSON.stringify(reasoningEffort))
    }
    const nextEffort = reasoningEffort ?? target.defaultReasoningEffort
    const modelChanged = this.configValue.model !== model
    const effortChanged = this.configValue.reasoningEffort !== nextEffort
    if (modelChanged) await this.query.setModel(model)
    if (modelChanged || effortChanged) {
      if (nextEffort !== null) {
        await this.query.applyFlagSettings({ effortLevel: effortLevelOf(nextEffort) })
      } else if (this.configValue.reasoningEffort !== null) {
        await this.query.applyFlagSettings({ effortLevel: null })
      }
    }
    this.configValue = buildConfig(model, nextEffort, this.configValue.mode)
    return await this.describe()
  }

  /** 计划在原生 ExitPlanMode 中被批准后离开 plan 模式，与 Claude Code 的默认流程一致。 */
  async planApproved(): Promise<void> {
    if (this.configValue.mode !== 'plan') return
    await this.query.setPermissionMode('acceptEdits')
    this.configValue = buildConfig(
      this.configValue.model,
      this.configValue.reasoningEffort,
      'acceptEdits',
    )
    this.eventQueue.push({ type: 'config', config: this.configValue, catalog: this.catalog })
  }

  async configure(changes: HarnessConfigChanges): Promise<HarnessSessionInfo> {
    if (changes.providerOptions !== undefined && Object.keys(changes.providerOptions).length > 0) {
      throw new TypeError('Claude Code adapter does not support provider options')
    }
    if (changes.mode !== undefined) {
      const next =
        changes.mode === null ? this.defaultMode : resolveMode(changes.mode, this.defaultMode)
      await this.query.setPermissionMode(next)
      this.configValue = buildConfig(this.configValue.model, this.configValue.reasoningEffort, next)
    }
    return await this.describe()
  }

  async interrupt(): Promise<void> {
    const turn = this.activeTurn
    if (turn === undefined) return
    if (turn.cancelRequested) {
      await turn.cancelSettled
      return
    }
    turn.cancelRequested = true
    const settled = Promise.withResolvers<void>()
    turn.cancelSettled = settled.promise
    turn.resolveCancel = settled.resolve
    turn.rejectCancel = settled.reject
    try {
      await this.query.interrupt()
    } catch (error: unknown) {
      if (this.activeTurn === turn) this.activeTurn = undefined
      turn.rejectCancel(error)
      throw error
    }
    await settled.promise
  }

  async activity(): Promise<readonly HarnessActivity[]> {
    return []
  }

  async stopActivity(): Promise<void> {
    // SDK 没有可枚举的后台任务；dispose() 关闭进程会终止它们。
  }

  events(): AsyncIterable<HarnessEvent> {
    return this.eventQueue
  }

  /** 向 Hub 上报 Claude Code 主动切换后的会话工作目录；与上次目录相同时不重复发送。 */
  reportCwd(cwd: string): void {
    if (this.disposed || cwd === this.reportedCwd) return
    this.reportedCwd = cwd
    this.eventQueue.push({ type: 'cwd', cwd })
  }

  /** 向 Hub 上报 Claude Code 原生切换后的模型；显式模型会补目录条目并写入恢复句柄。 */
  async reportModelSwitch(input: PostModelSwitchHookInput): Promise<void> {
    if (this.disposed) return
    if (input.source === 'resume' && !this.acceptResumedModel) return
    const model = modelIdForSwitch(this.modelCatalog, input.requested_model, input.to_model)
    const modelCatalog = withExplicitModel(this.modelCatalog, model)
    const catalog = buildHubCatalog(modelCatalog, this.modelDefaults)
    const chosen = catalog.models.find((candidate) => candidate.id === model)
    if (chosen === undefined)
      throw new Error('Claude Code model ' + JSON.stringify(model) + ' is missing from the catalog')
    const previousEffort = this.configValue.reasoningEffort
    const effort = chosen.defaultReasoningEffort
    const modelChanged = this.configValue.model !== model
    const effortChanged = previousEffort !== effort
    const configChanged = modelChanged || effortChanged
    const catalogChanged = modelCatalog !== this.modelCatalog
    if (!configChanged && !catalogChanged) return
    if (modelChanged || effortChanged) {
      if (effort !== null) {
        await this.query.applyFlagSettings({ effortLevel: effortLevelOf(effort) })
      } else if (previousEffort !== null) {
        try {
          await this.query.applyFlagSettings({ effortLevel: null })
        } catch (error: unknown) {
          this.warn(
            'claude-code: clearing reasoning effort after model switch failed: ' +
              messageOfError(error),
          )
        }
      }
    }
    if (this.disposed) return
    if (catalogChanged) {
      this.modelCatalog = modelCatalog
      this.catalog = catalog
      if (!this.explicitModels.has(model)) {
        this.explicitModels.add(model)
        try {
          await this.launch.persistence.write(
            nativePersistence(this.nativeSessionId, [...this.explicitModels]),
          )
        } catch (error: unknown) {
          this.warn('claude-code: persisting explicit model failed: ' + messageOfError(error))
        }
      }
    }
    this.configValue = buildConfig(model, effort, this.configValue.mode)
    this.eventQueue.push({ type: 'config', config: this.configValue, catalog: this.catalog })
  }

  dispose(): Promise<void> {
    return (this.disposePromise ??= this.disposeNow())
  }

  private async disposeNow(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.signal.removeEventListener('abort', this.lifetimeAbort)
    const turn = this.activeTurn
    this.activeTurn = undefined
    turn?.resolveCancel?.()
    this.inputQueue.close()
    this.controller.abort(new Error('Claude Code session disposed'))
    try {
      this.query.close()
    } catch (error: unknown) {
      this.warn('claude-code: query close failed: ' + messageOfError(error))
    }
    await this.pumpDone.catch(() => undefined)
    await this.toolBridge.close()
    this.eventQueue.close()
    try {
      await this.disposeSharedSkill()
    } catch (error: unknown) {
      this.warn('claude-code: shared skill cleanup failed: ' + messageOfError(error))
    }
  }

  private handleMessage(message: unknown): void {
    const record = asRecord(message)
    if (record === undefined) return
    const type = record['type']
    if (type === 'result') {
      this.handleResult(message)
      return
    }
    if (this.disposed) return
    const turn = this.activeTurn
    if (turn === undefined) return
    switch (type) {
      case 'assistant':
        this.handleAssistant(turn, message)
        return
      case 'user':
        this.handleUserMessage(turn, message)
        return
      case 'stream_event': {
        if (turn.cancelRequested) return
        const messageId = translateStreamMessageStart(message)
        if (messageId !== undefined) {
          if (
            turn.pendingAssistant !== undefined &&
            turn.pendingAssistant.messageId !== messageId
          ) {
            this.flushPendingAssistant(turn)
          }
          turn.streamMessageId = messageId
          return
        }
        const delta = translateStreamDelta(message)
        if (delta === undefined) return
        const key = (turn.streamMessageId ?? '') + '|' + String(delta.index) + '|' + delta.block
        let index = turn.streamBlocks.get(key)
        if (index === undefined) {
          index = turn.nextStreamIndex
          turn.nextStreamIndex += 1
          turn.streamBlocks.set(key, index)
        }
        this.eventQueue.push({
          type: 'assistant-delta',
          turnId: turn.turnId,
          block: delta.block,
          index,
          text: delta.text,
        })
        return
      }
      default:
        return
    }
  }

  private handleAssistant(turn: ActiveTurn, message: unknown): void {
    const translated = translateAssistant(message, (name) => this.toolBridge.resolveToolName(name))
    if (translated.synthetic) return
    // Claude Code 按 content block 拆发同一条 API 消息（共享 message.id）；Hub 把每条
    // assistant 事件当作新 step 并等待 prepareStep，所以同一消息必须先合并再提交。
    const messageId = translated.messageId
    if (messageId === undefined) {
      this.flushPendingAssistant(turn)
      if (translated.content.length > 0) this.emitAssistant(turn, translated)
    } else {
      if (turn.pendingAssistant !== undefined && turn.pendingAssistant.messageId !== messageId) {
        this.flushPendingAssistant(turn)
      }
      if (translated.content.length > 0) {
        let pending = turn.pendingAssistant
        if (pending === undefined) {
          pending = {
            messageId,
            content: [],
            usage: translated.usage,
            model: translated.model,
            uuid: translated.uuid,
          }
          turn.pendingAssistant = pending
        }
        pending.content.push(...translated.content)
        if (translated.usage !== undefined) pending.usage = translated.usage
        if (translated.model !== undefined) pending.model = translated.model
        if (translated.uuid !== undefined) pending.uuid = translated.uuid
        // tool_use 之后 Claude Code 会立即调用 MCP bridge 并等待结果，没有后续块可等。
        if (containsToolCall(pending.content) || turn.cancelRequested)
          this.flushPendingAssistant(turn)
      }
    }
    if (turn.cancelRequested || translated.externalToolCalls.length === 0) return
    // 原生工具调用按 Hub externalTools 协议上报调用，结果由后续 tool_result 结束。
    this.flushPendingAssistant(turn)
    for (const call of translated.externalToolCalls) {
      if (turn.externalToolCalls.has(call.id)) continue
      turn.externalToolCalls.set(call.id, { call, finished: false })
      this.eventQueue.push({ type: 'external-tool-call', turnId: turn.turnId, call })
    }
  }

  private handleUserMessage(turn: ActiveTurn, message: unknown): void {
    for (const entry of translateToolResults(message)) {
      const state = turn.externalToolCalls.get(entry.callId)
      if (state === undefined || state.finished) continue
      state.finished = true
      this.eventQueue.push({
        type: 'external-tool-result',
        turnId: turn.turnId,
        result: externalToolResultFor(state.call, entry.outcome),
      })
    }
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

  private flushPendingAssistant(turn: ActiveTurn): void {
    const pending = turn.pendingAssistant
    if (pending === undefined) return
    turn.pendingAssistant = undefined
    this.emitAssistant(turn, {
      content: pending.content,
      ...(pending.usage === undefined ? {} : { usage: pending.usage }),
      ...(pending.model === undefined ? {} : { model: pending.model }),
      ...(pending.uuid === undefined ? {} : { uuid: pending.uuid }),
    })
  }

  private emitAssistant(
    turn: ActiveTurn,
    translated: {
      readonly content: ContentBlock[]
      readonly usage?: TranslatedAssistant['usage']
      readonly model?: string
      readonly uuid?: string
    },
  ): void {
    const content = turn.cancelRequested
      ? translated.content.filter((block) => block.type !== 'tool-call')
      : translated.content
    if (content.length === 0) return
    const withToolCall = containsToolCall(content)
    const event: HarnessEvent = {
      type: 'assistant',
      turnId: turn.turnId,
      content,
      ...(translated.usage === undefined ? {} : { usage: translated.usage }),
      ...(translated.model === undefined ? {} : { model: translated.model }),
      ...(turn.cancelRequested ? { interrupted: true } : {}),
      ...(turn.cancelRequested || translated.uuid === undefined || withToolCall
        ? {}
        : { revertToken: translated.uuid }),
    }
    this.eventQueue.push(event)
    // assistant 事件提交后 Hub 结束当前流式 attempt，后续增量开启新的 attempt，index 重新编码。
    turn.streamBlocks = new Map()
    turn.nextStreamIndex = 0
    turn.streamMessageId = undefined
  }

  private handleResult(message: unknown): void {
    const turn = this.activeTurn
    if (turn === undefined || this.disposed) return
    this.flushPendingAssistant(turn)
    if (turn.cancelRequested) {
      this.activeTurn = undefined
      this.settleExternalToolCalls(turn, {
        status: 'cancelled',
        output: null,
        error: null,
        truncated: false,
      })
      this.eventQueue.push({ type: 'turn-end', turnId: turn.turnId, reason: 'aborted' })
      turn.resolveCancel?.()
      return
    }
    const outcome = translateResult(message)
    // Claude Code 可能把同一回合中排队的 steer 拆成多个 result；等队列排空再结束 DSH turn。
    if (outcome.reason === 'completed' && queuedTurnCount(message) > 0) return
    this.activeTurn = undefined
    this.settleExternalToolCalls(turn, {
      status: 'failed',
      output: null,
      error: 'Tool result was not reported',
      truncated: false,
    })
    this.eventQueue.push(
      outcome.reason === 'error'
        ? { type: 'turn-end', turnId: turn.turnId, reason: 'error', error: outcome.error }
        : { type: 'turn-end', turnId: turn.turnId, reason: outcome.reason },
    )
  }

  private async runPump(): Promise<void> {
    try {
      for await (const message of this.query) {
        if (this.disposed) break
        this.handleMessage(message)
      }
      if (!this.disposed) this.failActiveTurn('Claude Code process ended before the turn completed')
    } catch (error: unknown) {
      if (!this.disposed) {
        const message = 'Claude Code event stream failed: ' + messageOfError(error)
        this.warn(message)
        this.failActiveTurn(message)
      }
    } finally {
      this.eventQueue.close()
    }
  }

  private failActiveTurn(reason: string): void {
    const turn = this.activeTurn
    this.activeTurn = undefined
    if (turn === undefined || this.disposed) return
    this.flushPendingAssistant(turn)
    this.settleExternalToolCalls(turn, {
      status: 'failed',
      output: null,
      error: 'Claude Code process failed',
      truncated: false,
    })
    const tail = this.stderrTail.value.trim()
    const message =
      tail.length === 0 ? reason : reason + '\nClaude Code stderr:\n' + tail.slice(-2000)
    this.eventQueue.push({
      type: 'turn-end',
      turnId: turn.turnId,
      reason: 'error',
      error: { message, code: 'CLAUDE_CODE_PROCESS' },
    })
    turn.resolveCancel?.()
  }
}
