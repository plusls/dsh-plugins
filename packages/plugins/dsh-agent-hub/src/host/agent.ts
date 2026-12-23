/** 外部 harness 驱动、但完全作为普通 DSH Session 存在的 Agent。 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import {
  agentEvents,
  assembleContextFor,
  type Agent,
  type AgentCancelCause,
  type AgentEventDispatch,
  type AgentOptions,
  type AgentStatus,
  type CancelOptions,
  type InboxTarget,
  type ModelSelection,
} from '@deepseek-ai/dsh-agent'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { type Session, type SessionEvent, type UserMessage } from '@deepseek-ai/dsh-session'
import {
  renderContextSections,
  renderContextSnapshot,
  renderPrompt,
} from '@deepseek-ai/dsh-system-prompt'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { HubCommandHost } from './command-host.ts'
import { HubInbox } from './inbox.ts'
import { HubInteractions } from './interactions.ts'
import { HubModel } from './model.ts'
import {
  validateCatalogInfo,
  validateConfigChanges,
  validateConfigAgainstCatalog,
  resolveModelSelection,
  selectModel,
  type RegisteredAdapterInfo,
} from './models.ts'
import { HubPersistence } from './persistence.ts'
import { HubRecords } from './records.ts'
import type { HubRelations } from './relations.ts'
import type { SessionAdapterConfig, SessionOrigin } from '../shared/schema/storage.ts'
import { liveSessionDirectory } from './session-directory.ts'
import { HubToolClaims } from './tool-claims.ts'
import { HubToolHost } from './tool-host.ts'
import { HubTurnStream } from './turn-stream.ts'
import { HubTurnDriver } from './turn-driver.ts'
import { HarnessConnection } from './harness-connection.ts'
import {
  type HarnessAdapter,
  type HarnessAttachments,
  type HarnessCapabilities,
  type HarnessCatalog,
  type HarnessCatalogInfo,
  type HarnessConfigChanges,
  type HarnessConfigState,
  type HarnessInput,
  type HarnessLaunchConfig,
  type HarnessLaunchOrigin,
  type HarnessPersistence,
  type HarnessSessionInfo,
  type HarnessToolCall,
  type HarnessToolDefinition,
  type HarnessToolResult,
  type HarnessToolServer,
} from '../shared/contract.ts'
import { errorText } from '../shared/error-text.ts'
import type { JsonValue } from '../shared/schema/common.ts'

export { TOOL_CLAIM_TIMEOUT_MS } from './tool-claims.ts'

export type HubCheckoutBinding =
  { readonly kind: 'checkout'; readonly checkoutId: string } | { readonly kind: 'draft' }

export interface HubRuntimeChangeRequest {
  readonly modelChange?: {
    readonly model?: string
    readonly reasoningEffort?: string
  }
  readonly configChanges?: HarnessConfigChanges
}

interface DraftHubAgentState {
  readonly adapterType: string
  readonly adapterId: string
  readonly origin: SessionOrigin
  readonly createdAt: number
  config: SessionAdapterConfig
  resumeHandle: HarnessPersistence | null
}

interface LaunchPrompt {
  readonly prompt: string
  readonly context?: string
  readonly toolStep: ToolStep
}

export interface HubAgentInit {
  readonly loopCtx: Context
  readonly session: Session
  readonly options: AgentOptions
  readonly adapter: HarnessAdapter
  readonly adapterInfo: RegisteredAdapterInfo
  readonly origin: HarnessLaunchOrigin
  readonly relations: HubRelations
  readonly binding: HubCheckoutBinding
  readonly ensureCheckout: (sessionId: string, session: Session) => Promise<void>
  /** 仅新建 Session 时提供；恢复已有 Session 时状态已在 SQLite 中。 */
  readonly sessionOrigin?: SessionOrigin
  readonly initialConfig?: SessionAdapterConfig
  readonly initialLaunchConfig?: HarnessLaunchConfig
  readonly initialCatalog?: HarnessCatalogInfo
  readonly initialPersistence?: HarnessPersistence
  /** fork/revert 时只供握手读取的父句柄，不写入子会话的恢复句柄。 */
  readonly handshakePersistence?: HarnessPersistence
  /** 主记录提交前的回调：回退点等附属数据必须在 Checkout 与配置写入后、sessions 主记录前完成。 */
  readonly beforeCommit?: () => Promise<void>
  /** 与整组归档共享的写临界区。 */
  readonly serializeCheckoutWrite?: <T>(task: () => Promise<T>) => Promise<T>
  readonly providerId: string
  readonly tools: HarnessToolServer
  readonly attachments: HarnessAttachments
  readonly initialEvents: readonly SessionEvent[]
  readonly requestedSelection?: { readonly model?: string; readonly reasoningEffort?: string }
}

export class HubAgent implements Agent {
  readonly id
  readonly options: AgentOptions
  readonly session: Session
  readonly model: HubModel
  readonly inbox: HubInbox
  readonly scope: Scope
  readonly ctx: Context

  private readonly adapter: HarnessAdapter
  private readonly adapterInfo: RegisteredAdapterInfo
  private readonly records: HubRecords
  private readonly persistence: HubPersistence
  private readonly relations: HubRelations
  private binding: HubCheckoutBinding
  private draftState: DraftHubAgentState | undefined
  private readonly ensureCheckout: (sessionId: string, session: Session) => Promise<void>
  private stateTail: Promise<void> = Promise.resolve()
  private readonly sessionOrigin: SessionOrigin | undefined
  private readonly origin: HarnessLaunchOrigin
  private readonly initialConfig: SessionAdapterConfig | undefined
  private initialLaunchConfig: HarnessLaunchConfig | undefined
  private initialCatalog: HarnessCatalogInfo | undefined
  private readonly initialPersistence: HarnessPersistence | undefined
  private readonly handshakePersistence: HarnessPersistence | undefined
  private handshakePersistenceReadable = true
  private readonly beforeCommit: (() => Promise<void>) | undefined
  private readonly serializeCheckoutWrite: <T>(task: () => Promise<T>) => Promise<T>
  private sessionConfig: HarnessConfigState | undefined
  private sessionCatalog: HarnessCatalog | undefined
  private appliedSelection: ModelSelection | undefined
  private readonly requestedSelection: HubAgentInit['requestedSelection']
  private readonly providerId: string
  private readonly dispatch: AgentEventDispatch
  private readonly lifetime = new AbortController()
  private lastRestoreToken: JsonValue | undefined
  private revertPointTail: Promise<void> = Promise.resolve()
  private revertPointQueued = 0
  private revertPointChanged = false
  readonly tools: HarnessToolServer
  private readonly connection: HarnessConnection
  private readonly turnStream: HubTurnStream
  private readonly toolHost: HubToolHost
  private readonly commands: HubCommandHost
  private readonly toolClaims: HubToolClaims
  private readonly turnDriver: HubTurnDriver
  private disposed = false
  private disposedInternal = false
  /** workingDirectory.set 会向 Agent inject 目录变更通知；外部 harness 已自己切换目录，不需要再通知它。 */
  private suppressWorkingDirectoryNotice = false

  constructor(init: HubAgentInit) {
    this.id = init.session.id
    this.options = init.options
    this.session = init.session
    this.adapter = init.adapter
    this.adapterInfo = init.adapterInfo
    this.relations = init.relations
    this.binding = init.binding
    this.ensureCheckout = init.ensureCheckout
    this.sessionOrigin = init.sessionOrigin
    this.origin = init.origin
    this.initialConfig = init.initialConfig
    this.initialLaunchConfig = init.initialLaunchConfig
    this.initialCatalog = init.initialCatalog
    this.initialPersistence = init.initialPersistence
    this.handshakePersistence = init.handshakePersistence
    this.beforeCommit = init.beforeCommit
    this.serializeCheckoutWrite = init.serializeCheckoutWrite ?? (async (task) => await task())
    this.requestedSelection = init.requestedSelection
    this.providerId = init.providerId
    this.dispatch = agentEvents(init.loopCtx, this)
    this.scope = createScope(init.loopCtx, this)
    this.ctx = this.scope.ctx
    this.toolClaims = new HubToolClaims(this.lifetime.signal, init.initialEvents)
    this.model = new HubModel(init.session, init.initialEvents, init.options, (selection) =>
      this.normalizeModelSelection(selection),
    )
    this.inbox = new HubInbox(init.session, init.initialEvents, this.dispatch)
    this.records = new HubRecords(init.session, init.initialEvents)
    this.lastRestoreToken = this.latestStoredRestoreToken(init.initialEvents)
    this.persistence = new HubPersistence({
      read: async () => await this.readResumeHandle(),
      write: async (state) => {
        await this.writeResumeHandle(state)
      },
    })
    this.tools = init.tools
    const interactions = new HubInteractions(
      this,
      this.ctx,
      () => this.turnDriver.activeSignal(),
      this.lifetime.signal,
    )
    this.connection = new HarnessConnection({
      adapter: this.adapter,
      adapterInfo: this.adapterInfo,
      agentId: String(this.id),
      sessionId: String(this.id),
      origin: this.origin,
      tools: this.tools,
      attachments: init.attachments,
      persistence: this.persistence,
      interactions,
      signal: this.lifetime.signal,
      warn: (message) => {
        this.ctx.logger.warn(message)
      },
      isDisposed: () => this.disposed,
      readLaunchConfig: () => this.adapterLaunchConfig(),
      readCwd: () => this.currentCwd(),
      acceptSessionInfo: async (info) => {
        await this.acceptSessionInfo(info)
      },
      handleEvent: async (event) => {
        await this.turnDriver.handleHarnessEvent(event)
      },
      handleEventValidationFailure: (failure) =>
        this.turnDriver.handleEventValidationFailure(failure),
      handleDeliveryFailure: (turnId, message) => {
        this.turnDriver.handleDeliveryFailure(turnId, message)
      },
      handleSessionEnded: () => {
        this.turnDriver.handleSessionEnded()
      },
    })
    this.turnStream = new HubTurnStream({
      session: this.session,
      dispatch: this.dispatch,
      providerId: this.providerId,
      streaming: this.connection.capabilities.streaming,
    })
    this.turnDriver = new HubTurnDriver({
      ctx: this.ctx,
      agent: this,
      session: this.session,
      dispatch: this.dispatch,
      inbox: this.inbox,
      connection: this.connection,
      turnStream: this.turnStream,
      records: this.records,
      model: this.model,
      toolClaims: this.toolClaims,
      initialEvents: init.initialEvents,
      providerId: this.providerId,
      adapterId: this.adapter.id,
      isDisposed: () => this.disposed,
      validateSelectedRoute: (selection) => {
        this.validateSelectedRoute(selection)
      },
      applySessionSelection: async (selection, operation) => {
        await this.applySessionSelection(selection, operation)
      },
      acceptSessionInfo: async (info) => {
        await this.acceptSessionInfo(info, true)
      },
      emitAgentsChanged: () => {
        this.ctx.emit('agent-hub/agents-changed', String(this.id))
      },
      recordAssistantRevertPoint: (messageId, restoreToken) => {
        this.recordAssistantRevertPoint(messageId, restoreToken)
      },
      recordUserRevertPoint: (messageId) => {
        this.recordUserRevertPoint(messageId)
      },
      applyHarnessWorkingDirectory: async (cwd) => {
        await this.applyHarnessWorkingDirectory(cwd)
      },
      currentWorkingDirectory: () => this.currentWorkingDirectory(),
      ensureDraftSession: async () => {
        await this.ensureDraftSession()
      },
      prepareFirstTurnHarness: async (signal) => await this.prepareFirstTurnHarness(signal),
      takeCommandInput: (messages) => this.takeCommandInput(messages),
      refreshCommands: async () => {
        await this.refreshCommands()
      },
    })
    this.toolHost = new HubToolHost({
      ctx: this.ctx,
      agent: this,
      lifetimeSignal: this.lifetime.signal,
      currentTurn: () => this.turnDriver.toolTurn(),
      claimToolCall: (request) => this.turnDriver.claimToolCall(request),
      injectContext: (message) => {
        this.turnDriver.injectContextMessage(message)
      },
    })
    this.commands = new HubCommandHost({
      ctx: this.ctx,
      agentId: String(this.id),
      capabilities: this.connection.capabilities,
      currentSession: () => this.connection.current(),
      followup: (message) => {
        this.followup(message)
      },
      cancel: (cause) => {
        this.cancel(cause)
      },
      whenIdle: async () => {
        await this.whenIdle()
      },
      lastTurnReason: () => this.turnDriver.lastTurnReason,
    })
  }

  private takeCommandInput(messages: readonly UserMessage[]): HarnessInput {
    return this.commands.takeInput(messages)
  }

  private async refreshCommands(): Promise<void> {
    await this.commands.refresh()
  }

  get adapterId(): string {
    return this.adapter.id
  }

  get adapterType(): string {
    return this.adapter.type
  }

  /** 判断名称是否来自 adapter 自己声明的命令或 skill，而不是 DSH 宿主命令。 */
  ownsAdapterCommand(name: string): boolean {
    return this.commands.ownsCommand(name)
  }

  get harnessCapabilities(): HarnessCapabilities {
    return this.adapterInfo.capabilities
  }

  isDraftSession(): boolean {
    return this.binding.kind === 'draft'
  }

  private serializeState<T>(task: () => Promise<T>): Promise<T> {
    const next = this.stateTail.then(task, task)
    this.stateTail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private adapterConfig(): SessionAdapterConfig {
    if (this.draftState !== undefined) return this.draftState.config
    if (this.binding.kind === 'draft') return { mode: null, providerOptions: {} }
    return this.relations.adapterConfigOf(String(this.id))
  }

  /** 首次打开按调用方原始 launch config；之后按 adapter 返回并保存的实际配置。 */
  private adapterLaunchConfig(): HarnessLaunchConfig {
    if (this.initialLaunchConfig !== undefined) return this.initialLaunchConfig
    const record = this.adapterConfig()
    return {
      mode: record.mode,
      providerOptions: record.providerOptions,
    }
  }

  private async writeAdapterConfig(config: SessionAdapterConfig): Promise<void> {
    await this.serializeState(async () => {
      if (this.draftState !== undefined) {
        this.draftState.config = config
        return
      }
      if (this.binding.kind === 'draft')
        throw new Error('draft Hub Session has no in-memory state: ' + String(this.id))
      await this.relations.writeAdapterConfig(String(this.id), config)
    })
  }

  private async readResumeHandle(): Promise<HarnessPersistence | null> {
    if (this.draftState !== undefined) {
      return (
        this.draftState.resumeHandle ??
        (this.handshakePersistenceReadable ? (this.handshakePersistence ?? null) : null)
      )
    }
    if (this.binding.kind === 'draft') return this.initialPersistence ?? null
    return this.relations.resumeHandleOf(String(this.id)) ?? null
  }

  private async writeResumeHandle(state: HarnessPersistence): Promise<void> {
    await this.serializeState(async () => {
      if (this.draftState !== undefined) {
        this.draftState.resumeHandle = state
        this.handshakePersistenceReadable = false
        return
      }
      if (this.binding.kind === 'draft')
        throw new Error('draft Hub Session has no in-memory state: ' + String(this.id))
      await this.relations.writeResumeHandle(String(this.id), state)
    })
  }

  private async clearResumeHandle(): Promise<void> {
    await this.serializeState(async () => {
      if (this.draftState !== undefined) {
        this.draftState.resumeHandle = null
        this.handshakePersistenceReadable = false
        return
      }
      if (this.binding.kind === 'draft') return
      await this.relations.deleteResumeHandle(String(this.id))
    })
  }

  async initializeSessionRecord(): Promise<void> {
    await this.serializeState(async () => {
      if (this.sessionOrigin !== undefined) {
        const config = this.initialConfig ?? { mode: null, providerOptions: {} }
        this.draftState = {
          adapterType: this.adapter.type,
          adapterId: this.adapter.id,
          origin: this.sessionOrigin,
          createdAt: this.session.header.createdAt,
          config,
          resumeHandle: this.initialPersistence ?? null,
        }
      }
    })
  }

  /** 已绑定已有 Checkout 的 adapter 会话在握手成功后提交：配置、恢复句柄、最后写主记录。 */
  async commitSessionRecord(): Promise<void> {
    await this.serializeState(async () => {
      if (this.binding.kind !== 'checkout') return
      const state = this.draftState
      if (state === undefined) return
      if (this.relations.sessionRecord(String(this.id)) !== undefined) {
        throw new Error(
          'session ' + String(this.id) + ' already belongs to checkout ' + this.binding.checkoutId,
        )
      }
      const checkoutId = this.binding.checkoutId
      await this.serializeCheckoutWrite(async () => {
        const checkout = this.relations.checkout(checkoutId)
        if (checkout === undefined || checkout.archived)
          throw new Error('checkout is unavailable: ' + checkoutId)
        const openedDirectory = this.connection.openedDirectory()
        const dropResumeHandle =
          openedDirectory !== undefined && openedDirectory !== this.currentCwd()
        if (dropResumeHandle) state.resumeHandle = null
        await this.relations.writeAdapterConfig(String(this.id), state.config)
        if (!dropResumeHandle && state.resumeHandle !== null) {
          await this.relations.writeResumeHandle(String(this.id), state.resumeHandle)
        }
        await this.beforeCommit?.()
        await this.relations.writeAdapterSession(String(this.id), {
          checkoutId,
          adapterType: state.adapterType,
          adapterId: state.adapterId,
          origin: state.origin,
          createdAt: state.createdAt,
        })
        this.draftState = undefined
      })
    })
  }

  /** 草稿会话在首轮开始前按目标完成成员提交；成功后 binding 变为 checkout，重复调用为空操作。 */
  async ensureDraftSession(): Promise<void> {
    if (this.binding.kind === 'draft') await this.ensureCheckout(String(this.id), this.session)
  }

  /** 首轮提交前完成建组入库；目录变化时释放旧空壳，让后续 ensure 以 create 语义重新打开。 */
  async prepareFirstTurnHarness(signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted()
    await this.ensureDraftSession()
    const openedDirectory = this.connection.openedDirectory()
    if (openedDirectory === undefined || openedDirectory === this.currentCwd()) return false
    await this.connection.reopenForReconnect()
    this.appliedSelection = undefined
    await this.clearResumeHandle()
    return true
  }

  /** 将草稿会话连同配置与初始句柄一次性写入 SQLite；必须已有真实 Checkout。 */
  async bindCheckout(checkoutId: string): Promise<void> {
    await this.serializeState(async () => {
      if (this.binding.kind === 'checkout') {
        if (this.binding.checkoutId === checkoutId && this.draftState === undefined) return
        throw new Error(
          'session ' + String(this.id) + ' already belongs to checkout ' + this.binding.checkoutId,
        )
      }
      const state = this.draftState
      if (state === undefined)
        throw new Error('draft Hub Session has no in-memory state: ' + String(this.id))
      await this.serializeCheckoutWrite(async () => {
        const checkout = this.relations.checkout(checkoutId)
        if (checkout === undefined || checkout.archived)
          throw new Error('checkout is unavailable: ' + checkoutId)
        const openedDirectory = this.connection.openedDirectory()
        const dropResumeHandle =
          openedDirectory !== undefined && openedDirectory !== this.currentCwd()
        if (dropResumeHandle) state.resumeHandle = null
        try {
          await this.relations.writeAdapterConfig(String(this.id), state.config)
          if (!dropResumeHandle && state.resumeHandle !== null) {
            await this.relations.writeResumeHandle(String(this.id), state.resumeHandle)
          }
          await this.beforeCommit?.()
          await this.relations.writeAdapterSession(String(this.id), {
            checkoutId,
            adapterType: state.adapterType,
            adapterId: state.adapterId,
            origin: state.origin,
            createdAt: state.createdAt,
          })
          this.binding = { kind: 'checkout', checkoutId }
          this.draftState = undefined
        } catch (error: unknown) {
          if (this.relations.sessionRecord(String(this.id)) === undefined) {
            try {
              await this.relations.deleteUncommittedSessionArtifacts(String(this.id))
            } catch (caught: unknown) {
              throw new AggregateError(
                [error, caught],
                'failed to bind checkout and clean partial session state',
                { cause: caught },
              )
            }
          }
          throw error
        }
      })
    })
  }

  /** 打开原生会话，读取当前配置与目录，并让 Session 的选择记录与目录自洽。 */
  async initializeHarness(signal: AbortSignal = this.lifetime.signal): Promise<void> {
    if (this.connection.current() !== undefined) return
    const selection = await this.resolveLaunchSelection(signal)
    const prepared = await this.assembleLaunchPrompt(selection, signal)
    this.toolHost.setFallbackStep(prepared.toolStep)
    const launchSelection =
      this.requestedSelection ??
      (this.adapterInfo.capabilities.modelSwitch ? undefined : this.model.current())
    await this.connection.ensure(prepared.prompt, launchSelection)
    await this.reconcileModelSelection(true)
    const capabilities = this.connection.capabilities
    if (capabilities.commands || capabilities.skills) await this.commands.refresh()
  }

  /** 在打开原生 runtime 前确定 prompt 所需的模型变量；目录只在 adapter 支持创建前查询时使用。 */
  private async resolveLaunchSelection(
    signal: AbortSignal,
  ): Promise<Readonly<ModelSelection> | undefined> {
    const recorded = this.model.current()
    if (recorded !== undefined) return recorded
    const requested = this.requestedSelection
    if (requested?.model !== undefined) {
      return {
        provider: this.providerId,
        model: requested.model,
        ...(requested.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: brandString<ReasoningEffortId>(requested.reasoningEffort) }),
      }
    }
    const config = this.adapterLaunchConfig()
    if (this.initialCatalog !== undefined) {
      const info = this.initialCatalog
      this.initialCatalog = undefined
      return {
        provider: this.providerId,
        model: info.config.model,
        ...(info.config.reasoningEffort === null
          ? {}
          : { reasoningEffort: brandString<ReasoningEffortId>(info.config.reasoningEffort) }),
      }
    }
    const info = validateCatalogInfo(
      await this.adapter.describeCatalog(
        {
          cwd: this.currentCwd(),
          config,
          ...(requested?.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: requested.reasoningEffort }),
        },
        signal,
      ),
      this.adapterInfo.capabilities,
    )
    return {
      provider: this.providerId,
      model: info.config.model,
      ...(info.config.reasoningEffort === null
        ? {}
        : { reasoningEffort: brandString<ReasoningEffortId>(info.config.reasoningEffort) }),
    }
  }

  private async assembleLaunchPrompt(
    selection: Readonly<ModelSelection> | undefined,
    signal: AbortSignal,
  ): Promise<LaunchPrompt> {
    signal.throwIfAborted()
    const toolStep = ToolStep.capture(this.ctx.tools, this)
    const assembly = await this.ctx.systemPrompt.assemble({
      ...assembleContextFor(this, signal),
      ...(selection === undefined ? {} : { modelSelection: selection }),
      toolStep,
    })
    signal.throwIfAborted()
    const sections = renderContextSections(assembly)
    return {
      prompt: renderPrompt(assembly),
      toolStep,
      ...(sections.length === 0 ? {} : { context: renderContextSnapshot(assembly) }),
    }
  }

  private async reconcileModelSelection(useStartupSelection: boolean): Promise<void> {
    const config = this.sessionConfig
    const catalog = this.sessionCatalog
    if (config === undefined || catalog === undefined)
      throw new Error('harness session info is unavailable')
    const requestedSelection = useStartupSelection ? this.requestedSelection : undefined
    const recorded = this.model.current()
    if (recorded === undefined) {
      const requested = requestedSelection
      if (requested?.model !== undefined && config.model !== requested.model) {
        throw new Error('session config model does not match the requested model')
      }
      if (requested?.reasoningEffort !== undefined) {
        if ((config.reasoningEffort ?? null) !== requested.reasoningEffort) {
          throw new Error('session config reasoning effort does not match the requested effort')
        }
      } else if (requested?.model !== undefined || this.origin.kind === 'create') {
        const expected = resolveModelSelection(catalog, config.model, undefined)
        if ((config.reasoningEffort ?? null) !== (expected.reasoningEffort ?? null)) {
          throw new Error('session config reasoning effort does not match the model default')
        }
      }
      const model = config.model
      const reasoningEffort = config.reasoningEffort ?? requested?.reasoningEffort
      const selection: ModelSelection = {
        provider: this.providerId,
        model,
        ...(reasoningEffort === undefined
          ? {}
          : { reasoningEffort: brandString<ReasoningEffortId>(reasoningEffort) }),
      }
      this.validateSelectedRoute(selection, catalog)
      this.model.recordInitial(selection)
      this.appliedSelection = selection
      return
    }
    if (recorded.provider !== this.providerId) {
      throw new Error('session model provider does not match the harness adapter')
    }
    if (requestedSelection !== undefined) {
      const resolved = resolveModelSelection(
        catalog,
        requestedSelection.model ?? recorded.model,
        requestedSelection.reasoningEffort ??
          (requestedSelection.model === undefined ? recorded.reasoningEffort : undefined),
      )
      const desired: ModelSelection = {
        provider: this.providerId,
        model: resolved.model,
        ...(resolved.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: brandString<ReasoningEffortId>(resolved.reasoningEffort) }),
      }
      await this.applySessionSelection(desired, 'applying the requested startup model')
      this.model.recordReported(desired)
      return
    }
    if (recorded.reasoningEffort === undefined && recorded.model === config.model) {
      const restoring: ModelSelection = {
        provider: this.providerId,
        model: config.model,
        ...(config.reasoningEffort === null
          ? {}
          : { reasoningEffort: brandString<ReasoningEffortId>(config.reasoningEffort) }),
      }
      this.validateSelectedRoute(restoring, catalog)
      this.model.recordReported(restoring)
      return
    }
    let restoring: ModelSelection
    try {
      const resolved = resolveModelSelection(catalog, recorded.model, recorded.reasoningEffort)
      restoring = {
        provider: this.providerId,
        model: resolved.model,
        ...(resolved.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: brandString<ReasoningEffortId>(resolved.reasoningEffort) }),
      }
    } catch (error: unknown) {
      // 保存的选择可能已从目录消失；保留历史选择，下一次选择或 turn 时会明确失败。
      this.ctx.logger.warn(
        'agent ' + String(this.id) + ': saved model selection is unavailable: ' + errorText(error),
      )
      return
    }
    await this.applySessionSelection(restoring, 'restoring the model selection')
    this.model.recordReported(restoring)
  }

  /** 将目录中仍有效的选择应用到刚打开的原生会话。 */
  private async applySessionSelection(selection: ModelSelection, operation: string): Promise<void> {
    if (this.isSelectionApplied(selection)) return
    this.connection.requireCapability('modelSwitch', operation)
    const info = await this.connection.setModel(selection.model, selection.reasoningEffort)
    this.assertSelectionMatchesConfig(selection, info.config)
    await this.acceptSessionInfo(info)
    this.appliedSelection = { ...selection }
    this.model.recordReported(selection)
  }

  private assertSelectionMatchesConfig(
    selection: { model: string; reasoningEffort?: string | undefined },
    config: HarnessConfigState,
  ): void {
    if (config.model !== selection.model) {
      throw new Error('session config model does not match the active model selection')
    }
    if ((selection.reasoningEffort ?? null) !== config.reasoningEffort) {
      throw new Error('session config reasoning effort does not match the active selection')
    }
  }

  async refreshSessionInfo(): Promise<HarnessSessionInfo> {
    const info = await this.connection.describe()
    await this.acceptSessionInfo(info)
    return info
  }

  private latestStoredRestoreToken(events: readonly SessionEvent[]): JsonValue | undefined {
    const points = new Map(
      this.relations
        .listRevertPoints(String(this.id))
        .map((point) => [point.messageId, point.restoreToken] as const),
    )
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]
      if (event?.type !== 'assistant/message') continue
      const token = points.get(String(event.data.message.id))
      if (token !== undefined) return token
    }
    return undefined
  }

  private enqueueRevertPoint(task: () => Promise<void>): void {
    this.revertPointQueued += 1
    this.revertPointTail = this.revertPointTail.then(async () => {
      try {
        await task()
        this.revertPointChanged = true
      } catch (error: unknown) {
        this.ctx.logger.error(
          `agent ${String(this.id)}: failed to persist session revert point`,
          error,
        )
      } finally {
        this.revertPointQueued -= 1
        if (this.revertPointQueued === 0 && this.revertPointChanged) {
          this.revertPointChanged = false
          this.ctx.emit('agent-hub/agents-changed', String(this.id))
        }
      }
    })
  }

  private recordAssistantRevertPoint(messageId: string, restoreToken: JsonValue): void {
    this.lastRestoreToken = restoreToken
    this.enqueueRevertPoint(async () => {
      await this.relations.writeRevertPoint({ sessionId: String(this.id), messageId, restoreToken })
    })
  }

  private recordUserRevertPoint(messageId: string): void {
    const restoreToken = this.lastRestoreToken
    if (restoreToken === undefined) return
    this.enqueueRevertPoint(async () => {
      await this.relations.writeRevertPoint({ sessionId: String(this.id), messageId, restoreToken })
    })
  }

  /** 等待当前已排队的恢复点写入完成；单条写入失败已记录日志，不影响读取已落库的恢复点。 */
  async flushRevertPoints(): Promise<void> {
    await this.revertPointTail
  }

  /** 子会话复制恢复点后从当前日志重新定位最近可恢复 token。 */
  async reloadRevertPoints(): Promise<void> {
    await this.flushRevertPoints()
    this.lastRestoreToken = this.latestStoredRestoreToken(this.session.snapshotEvents())
  }

  /** 单次前置 describe 完成模型与配置校验，再依次应用并复用各自返回的最新 Session 信息。 */
  async applyRuntimeChanges(request: HubRuntimeChangeRequest): Promise<HarnessSessionInfo> {
    if (request.modelChange !== undefined)
      this.connection.requireCapability('modelSwitch', 'model switching')
    if (request.configChanges !== undefined)
      this.connection.requireCapability('configure', 'configuration changes')
    const before = await this.refreshSessionInfo()
    let nextSelection: ModelSelection | undefined
    if (request.modelChange !== undefined) {
      const resolved = resolveModelSelection(
        before.catalog,
        request.modelChange.model ?? before.config.model,
        request.modelChange.reasoningEffort ??
          (request.modelChange.model === undefined
            ? (before.config.reasoningEffort ?? undefined)
            : undefined),
      )
      nextSelection = {
        provider: this.providerId,
        model: resolved.model,
        ...(resolved.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: brandString<ReasoningEffortId>(resolved.reasoningEffort) }),
      }
    }
    const normalized =
      request.configChanges === undefined
        ? undefined
        : validateConfigChanges(
            before.catalog,
            request.configChanges,
            this.adapterInfo.capabilities,
          )
    let info = before
    if (nextSelection !== undefined) {
      info = await this.connection.setModel(nextSelection.model, nextSelection.reasoningEffort)
      this.assertSelectionMatchesConfig(nextSelection, info.config)
      await this.acceptSessionInfo(info)
      this.appliedSelection = { ...nextSelection }
      this.model.recordReported(nextSelection)
    }
    if (normalized !== undefined) {
      info = await this.connection.configure(normalized)
      await this.acceptSessionInfo(info, true)
    }
    return info
  }

  private async acceptSessionInfo(
    info: HarnessSessionInfo,
    syncModelSelection = false,
  ): Promise<void> {
    const previous = this.sessionConfig
    validateConfigAgainstCatalog(
      info.config,
      info.catalog,
      'session config',
      this.adapterInfo.capabilities,
    )
    if (syncModelSelection) {
      const reported = this.selectionFromConfig(info.config)
      const recorded = this.model.current()
      const configChanged =
        previous === undefined ||
        previous.model !== info.config.model ||
        previous.reasoningEffort !== info.config.reasoningEffort
      const recordedDiffers =
        recorded === undefined ||
        recorded.model !== reported.model ||
        recorded.reasoningEffort !== reported.reasoningEffort
      if (configChanged || (recordedDiffers && !this.model.hasPendingSelection)) {
        this.model.recordReported(reported)
      }
    }
    this.sessionConfig = info.config
    this.sessionCatalog = info.catalog
    this.appliedSelection = this.selectionFromConfig(info.config)
    const next: SessionAdapterConfig = {
      mode: info.config.mode ?? null,
      providerOptions: info.config.providerOptions,
    }
    const current = this.adapterConfig()
    if (
      current.mode !== next.mode ||
      JSON.stringify(current.providerOptions) !== JSON.stringify(next.providerOptions)
    ) {
      await this.writeAdapterConfig(next)
    }
    this.initialLaunchConfig = undefined
    this.initialCatalog = undefined
  }

  private selectionFromConfig(config: HarnessConfigState): ModelSelection {
    return {
      provider: this.providerId,
      model: config.model,
      ...(config.reasoningEffort === null
        ? {}
        : { reasoningEffort: brandString<ReasoningEffortId>(config.reasoningEffort) }),
    }
  }

  private isSelectionApplied(selection: ModelSelection): boolean {
    const applied = this.appliedSelection
    if (
      applied === undefined ||
      applied.model !== selection.model ||
      applied.provider !== selection.provider
    )
      return false
    return (
      selection.reasoningEffort === undefined ||
      applied.reasoningEffort === selection.reasoningEffort
    )
  }

  get status(): AgentStatus {
    return this.turnDriver.status
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    this.turnDriver.send(message, target, wakeup)
  }

  followup(message: UserMessage): void {
    this.send(message, 'next-turn', true)
  }

  wake(): void {
    this.turnDriver.wake()
  }

  canSteer(): boolean {
    return this.adapterInfo.capabilities.steer
  }

  steer(message: UserMessage): void {
    this.connection.requireCapability('steer', 'steer input')
    this.send(message, 'next-step', true)
  }

  inject(message: UserMessage): void {
    if (this.suppressWorkingDirectoryNotice && message.source.kind === 'working-directory') return
    this.send(message, 'next-step', false)
  }

  /** 当前工作目录以 DSH workingDirectory 投影为准，投影缺失时重放 workspace-root/change，最后回退 header。 */
  currentWorkingDirectory(): string {
    return liveSessionDirectory(this.ctx.get('workingDirectory'), this.session, process.cwd())
  }

  private currentCwd(): string {
    return this.currentWorkingDirectory()
  }

  /** 由 Hub 设置会话当前目录；不向外部 harness 注入 working-directory 通知。 */
  async syncWorkingDirectory(cwd: string): Promise<void> {
    if (this.currentCwd() === cwd) return
    const service = this.ctx.get('workingDirectory')
    if (service === undefined) {
      this.session.append('workspace-root/change', { cwd })
      return
    }
    this.suppressWorkingDirectoryNotice = true
    try {
      await service.set(this, cwd)
    } finally {
      this.suppressWorkingDirectoryNotice = false
    }
  }

  /** 外部 harness 已经切换自己的目录，这里只把它同步进 DSH 的 workingDirectory 状态。 */
  private async applyHarnessWorkingDirectory(cwd: string): Promise<void> {
    try {
      await this.syncWorkingDirectory(cwd)
    } catch (error: unknown) {
      this.ctx.logger.warn(
        `agent ${String(this.id)}: rejected reported working directory ${JSON.stringify(cwd)}: ${errorText(error)}`,
      )
    }
  }

  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    this.turnDriver.cancel(cause, options)
  }

  async whenIdle(): Promise<void> {
    await this.turnDriver.whenIdle()
    await this.revertPointTail
  }

  runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.turnDriver.runMaintenance(job)
  }

  /** 卸载驱动：停止活动工作并释放 harness 与 agent scope。 */
  async disposeInternal(): Promise<void> {
    if (this.disposedInternal) return
    this.disposedInternal = true
    this.disposed = true
    this.commands.dispose()
    this.lifetime.abort(new Error('agent hub agent disposed'))
    await this.revertPointTail
    await this.connection.dispose()
    await this.scope.dispose()
  }

  async harnessActivity(): Promise<readonly import('../shared/contract.ts').HarnessActivity[]> {
    return await this.connection.activity()
  }

  /** 归档停止：取消 turn，停止原生后台工作，再释放 harness 进程。 */
  async stopForArchive(): Promise<void> {
    if (this.status === 'running') this.cancel({ kind: 'user' })
    await this.connection.stopActivityAndDispose(async () => {
      await this.whenIdle()
    })
  }

  async listTools(): Promise<readonly HarnessToolDefinition[]> {
    return await this.toolHost.listTools()
  }

  async executeTool(request: HarnessToolCall): Promise<HarnessToolResult> {
    return await this.toolHost.executeTool(request)
  }

  private normalizeModelSelection(selection: ModelSelection): ModelSelection {
    this.connection.requireCapability('modelSwitch', 'model switching')
    if (selection.provider !== this.providerId) {
      throw new TypeError('session model provider does not match the harness adapter')
    }
    if (this.sessionCatalog === undefined) {
      return selection
    }
    const resolved = resolveModelSelection(
      this.sessionCatalog,
      selection.model,
      selection.reasoningEffort,
    )
    return {
      provider: this.providerId,
      model: resolved.model,
      ...(resolved.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: brandString<ReasoningEffortId>(resolved.reasoningEffort) }),
    }
  }

  private validateSelectedRoute(
    selection: { provider?: string; model: string; reasoningEffort?: string | undefined },
    catalog = this.sessionCatalog,
  ): void {
    if (selection.provider !== undefined && selection.provider !== this.providerId) {
      throw new TypeError('session model provider does not match the harness adapter')
    }
    if (catalog === undefined) throw new Error('harness session catalog is unavailable')
    try {
      selectModel(catalog, selection.model, selection.reasoningEffort)
    } catch (error: unknown) {
      throw new TypeError(errorText(error), { cause: error })
    }
  }
}
