import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context, Service } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  LlmAdapter,
  createUserMessage,
  expandAssistantStream,
  type ContentBlock,
  type GenerateOptions,
  type ReasoningEffortId,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import {
  SessionSeq,
  type SessionEvent,
  type SessionHeaderMeta,
  type SessionId,
  type UserMessage,
} from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { EnvironmentId, SessionActivity, WorkspaceId } from '@deepseek-ai/dsh-workspace'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import {
  SessionQueryEngine,
  type SessionEventSearchPage,
  type SessionEventSearchRequest,
  type SessionSearchExecContext,
  type SessionSearchHit,
  type SessionSearchPage,
  type SessionSearchRequest,
} from '@deepseek-ai/dsh-session-query'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import * as PtcToolRegistry from '@deepseek-ai/dsh-tool-registry-ptc'
import AgentRegistry, { type Agent, type AgentHandle } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import '@deepseek-ai/dsh-working-directory'
import * as AgentHubPlugin from '../../src/host/index.ts'
import type { AgentHubService as HostAgentHubService } from '../../src/host/service.ts'
import { TOOL_CLAIM_TIMEOUT_MS } from '../../src/host/agent.ts'
import {
  checkoutRecordSchema,
  storedCheckoutRecordSchema,
  type CheckoutRecord,
} from '../../src/shared/schema/storage.ts'
import {
  DSH_SHARED_SKILL_NAME,
  HARNESS_MCP_SERVER_NAME,
  HARNESS_MCP_TOOL_PREFIX,
  HARNESS_PROTOCOL_VERSION,
  harnessMcpToolName,
  negotiateCapabilities,
} from '../../src/shared/contract.ts'
import { validateInput } from '../../src/host/models.ts'
import type {
  RouteRegistration,
  WorkspaceLike,
  WorkspaceRegistryLike,
} from '../../src/host/ambient.ts'
import { HUB_ACTION_PATH, HUB_EVENTS_PATH, HUB_STATE_PATH } from '../../src/shared/hub-paths.ts'
import {
  hubActionSchema,
  hubAdapterViewSchema,
  hubCheckoutSessionCreatedSchema,
  hubStateSchema,
} from '../../src/shared/schema/hub.ts'
import { timelineRecordSchema } from '../../src/shared/schema/timeline.ts'
import type {
  HarnessAdapter,
  HarnessAdapterInfo,
  HarnessCapabilityRequest,
  HarnessCatalogInfo,
  HarnessCatalogRequest,
  HarnessCommand,
  HarnessConfigChanges,
  HarnessConfigState,
  HarnessEvent,
  HarnessHistoryMessage,
  HarnessInput,
  HarnessInputMode,
  HarnessInteractionResponse,
  HarnessLaunch,
  HarnessListSessionsRequest,
  HarnessModel,
  HarnessMode,
  HarnessPersistence,
  ProviderOptionsSchema,
  HarnessSendContext,
  HarnessSession,
  HarnessSessionInfo,
  HarnessSessionSummary,
  HarnessSkill,
  HarnessStatus,
  HarnessToolResult,
  HarnessTurnEndReason,
  ExternalToolCall,
  ExternalToolResult,
  AdapterCustomTimelineEntry,
  TimelineRecord,
} from '../../src/shared/contract.ts'

export type HubTestTable =
  | 'sessions'
  | 'checkout_archive_batches'
  | 'session_adapter_configs'
  | 'session_adapter_resume_handles'
  | 'session_revert_points'
  | 'checkouts'
  | 'migrations'

/** 直接读取 Hub SQLite domain 的记录，用于验证元数据确实脱离 Session 日志。 */
export function hubTableRecords(root: string, table: HubTestTable): Map<string, unknown> {
  const db = new DatabaseSync(join(root, 'agent-hub.sqlite'))
  try {
    const rows = db.prepare('SELECT key, value FROM u_agent_hub_' + table).all()
    return new Map(
      rows.map((row) => {
        const key = row['key']
        const value = row['value']
        if (typeof key !== 'string' || typeof value !== 'string')
          throw new TypeError('unexpected hub table row')
        return [key, JSON.parse(value) as unknown]
      }),
    )
  } finally {
    db.close()
  }
}

export const SESSION_RECORD = 'plugin:agent-hub/session'
export const CONFIG_RECORD = 'plugin:agent-hub/config'
export const PERSISTENCE_RECORD = 'plugin:agent-hub/persistence'
export const TIMELINE_RECORD = 'plugin:agent-hub/timeline'

export class EventQueue implements AsyncIterable<HarnessEvent>, AsyncIterator<HarnessEvent> {
  private readonly items: HarnessEvent[] = []
  private readonly waiters: ((result: IteratorResult<HarnessEvent>) => void)[] = []
  private closed = false

  push(event: HarnessEvent): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter({ value: event, done: false })
    else this.items.push(event)
  }

  close(): void {
    this.closed = true
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true })
  }

  next(): Promise<IteratorResult<HarnessEvent>> {
    const item = this.items.shift()
    if (item !== undefined) return Promise.resolve({ value: item, done: false })
    if (this.closed) return Promise.resolve({ value: undefined, done: true })
    return new Promise((resolve) => {
      this.waiters.push(resolve)
    })
  }

  [Symbol.asyncIterator](): AsyncIterator<HarnessEvent> {
    return this
  }
}

export type TurnAssistant = Extract<HarnessEvent, { type: 'assistant' }>

/** 绑定单个 Hub turn 的事件发射器，确保 turn 级事件都携带同一个 turnId。 */
export class FakeTurn {
  constructor(
    private readonly owner: FakeSession,
    readonly turnId: string,
  ) {}

  assistant(
    content: readonly ContentBlock[],
    extra: Omit<TurnAssistant, 'type' | 'turnId' | 'content'> = {},
  ): void {
    this.owner.push({ type: 'assistant', turnId: this.turnId, content, ...extra })
  }

  delta(block: 'text' | 'reasoning', index: number, text: string): void {
    this.owner.push({ type: 'assistant-delta', turnId: this.turnId, block, index, text })
  }

  timeline(entry: AdapterCustomTimelineEntry): void {
    this.owner.push({ type: 'timeline', turnId: this.turnId, entry })
  }

  externalToolCall(call: ExternalToolCall): void {
    this.owner.push({ type: 'external-tool-call', turnId: this.turnId, call })
  }

  externalToolResult(result: ExternalToolResult): void {
    this.owner.push({ type: 'external-tool-result', turnId: this.turnId, result })
  }

  end(reason: Exclude<HarnessTurnEndReason, 'error'>): void
  end(reason: 'error', error: { message: string; code: string | null }): void
  end(reason: HarnessTurnEndReason, error?: { message: string; code: string | null }): void {
    if (reason === 'error') {
      if (error === undefined) throw new Error('error turn-end requires error')
      this.owner.push({ type: 'turn-end', turnId: this.turnId, reason, error })
      return
    }
    this.owner.push({ type: 'turn-end', turnId: this.turnId, reason })
  }
}

export interface FakeSentInput {
  readonly input: HarnessInput
  readonly mode: HarnessInputMode
  readonly context: HarnessSendContext
}

export interface FakeBehavior {
  (
    session: FakeSession,
    input: HarnessInput,
    mode: HarnessInputMode,
    context: HarnessSendContext,
  ): Promise<void> | void
}

export class FakeSession implements HarnessSession {
  readonly queue = new EventQueue()
  readonly sent: FakeSentInput[] = []
  readonly modelChanges: { model: string; reasoningEffort: string | undefined }[] = []
  config: HarnessConfigState
  disposed = false
  disposeCalls = 0
  interrupted = false
  interruptCalls = 0
  disposeImpl?: () => Promise<void>
  interruptImpl?: (session: FakeSession, turnId: string) => Promise<void> | void
  setModel?: (model: string, reasoningEffort?: string) => Promise<HarnessSessionInfo>
  configure?: (changes: HarnessConfigChanges) => Promise<HarnessSessionInfo>
  listCommands?: () => Promise<readonly HarnessCommand[]>
  listSkills?: () => Promise<readonly HarnessSkill[]>
  private latestTurnId: string | undefined

  constructor(
    readonly launch: HarnessLaunch,
    private readonly owner: FakeAdapter,
  ) {
    const providerOptions = launch.config.providerOptions
    const selectedModel = launch.model ?? owner.models[0]?.id ?? owner.defaultModel
    const mode =
      owner.modes.length === 0
        ? undefined
        : (launch.config.mode ?? owner.defaultMode ?? owner.modes[0]?.id)
    this.config = {
      providerOptions: { ...providerOptions },
      model: selectedModel,
      reasoningEffort: launch.reasoningEffort ?? owner.defaultEffortFor(selectedModel),
      ...(mode === undefined ? {} : { mode }),
    }
    if (owner.capabilities.modelSwitch === true && !owner.omitSessionMethods.includes('setModel')) {
      this.setModel = async (model, reasoningEffort) => {
        this.modelChanges.push({ model, reasoningEffort })
        this.config = {
          ...this.config,
          model,
          reasoningEffort: reasoningEffort ?? owner.defaultEffortFor(model),
        }
        return this.sessionInfo()
      }
    }
    if (owner.capabilities.configure === true && !owner.omitSessionMethods.includes('configure')) {
      this.configure = async (changes) => {
        owner.configureCalls.push(changes)
        this.config = this.configWith(changes)
        return this.sessionInfo()
      }
    }
    if (
      owner.capabilities.commands === true &&
      !owner.omitSessionMethods.includes('listCommands')
    ) {
      this.listCommands = async () => owner.commandList
    }
    if (owner.capabilities.skills === true && !owner.omitSessionMethods.includes('listSkills')) {
      this.listSkills = async () => owner.skillList
    }
  }

  configWith(changes: HarnessConfigChanges): HarnessConfigState {
    const mode =
      this.owner.modes.length === 0
        ? undefined
        : changes.mode === undefined
          ? this.config.mode
          : changes.mode === null
            ? (this.owner.defaultMode ?? this.owner.modes[0]?.id)
            : changes.mode
    return {
      ...this.config,
      providerOptions: changes.providerOptions ?? this.config.providerOptions,
      model: this.config.model,
      reasoningEffort: this.config.reasoningEffort,
      ...(mode === undefined ? {} : { mode }),
    }
  }

  private sessionInfo(): HarnessSessionInfo {
    const config =
      this.owner.describeConfigHook === undefined
        ? this.config
        : this.owner.describeConfigHook(this)
    const catalog =
      this.owner.describeCatalogHook === undefined
        ? {
            models: this.owner.models,
            modes: this.owner.modes,
            providerOptionsSchema: this.owner.providerOptionsSchema,
          }
        : this.owner.describeCatalogHook(this)
    return { config, catalog }
  }

  async describe(): Promise<HarnessSessionInfo> {
    return this.sessionInfo()
  }

  async send(
    input: HarnessInput,
    mode: HarnessInputMode,
    context: HarnessSendContext,
  ): Promise<void> {
    this.sent.push({ input, mode, context })
    this.latestTurnId = context.turnId
    if (mode === 'inject') return
    await this.owner.behavior?.(this, input, mode, context)
  }

  async interrupt(): Promise<void> {
    this.interruptCalls += 1
    this.interrupted = true
    const turnId = this.latestTurnId
    if (turnId === undefined) throw new Error('fake session has no turn to interrupt')
    if (this.interruptImpl !== undefined) {
      await this.interruptImpl(this, turnId)
      return
    }
    this.turn(turnId).end('aborted')
  }

  async activity(): Promise<readonly { id: string; label?: string }[]> {
    if (this.owner.activityError !== undefined) throw this.owner.activityError
    return this.owner.activities
  }

  async stopActivity(): Promise<void> {
    this.owner.stopCalls++
  }

  events(): AsyncIterable<HarnessEvent> {
    return this.queue
  }

  async dispose(): Promise<void> {
    this.disposeCalls += 1
    this.disposed = true
    try {
      if (this.disposeImpl !== undefined) await this.disposeImpl()
    } finally {
      this.queue.close()
    }
  }

  turn(turnId: string): FakeTurn {
    return new FakeTurn(this, turnId)
  }

  push(event: HarnessEvent): void {
    this.queue.push(event)
  }
}

export class FakeAdapter implements HarnessAdapter {
  constructor(
    readonly id: string = 'fake',
    readonly type: string = 'fake',
  ) {}
  protocolVersion: HarnessAdapterInfo['protocolVersion'] = HARNESS_PROTOCOL_VERSION
  statusValue: HarnessStatus = { available: true, warnings: [], info: [] }
  capabilities: HarnessCapabilityRequest = {
    steer: true,
    modelSwitch: true,
    resume: true,
    streaming: true,
    timeline: true,
    externalTools: true,
    describeCatalog: true,
  }
  models: HarnessModel[] = [
    { id: 'fake-model', reasoningEfforts: [], defaultReasoningEffort: null },
  ]
  defaultModel = 'fake-model'
  modes: HarnessMode[] = []
  defaultMode?: string
  providerOptionsSchema: ProviderOptionsSchema = { type: 'object', additionalProperties: true }
  commandList: HarnessCommand[] = []
  skillList: HarnessSkill[] = []
  omitSessionMethods: string[] = []
  describeConfigHook: ((session: FakeSession) => HarnessConfigState) | undefined
  describeCatalogHook: ((session: FakeSession) => HarnessSessionInfo['catalog']) | undefined
  behavior: FakeBehavior | undefined
  readonly launches: HarnessLaunch[] = []
  readonly sessions: FakeSession[] = []
  readonly persistenceReads: (HarnessPersistence | null)[] = []
  readonly configureCalls: HarnessConfigChanges[] = []
  readonly listSessionsRequests: HarnessListSessionsRequest[] = []
  readonly historyRequests: HarnessPersistence[] = []
  readonly archiveCalls: HarnessPersistence[] = []
  readonly unarchiveCalls: HarnessPersistence[] = []
  listSessionsImpl:
    ((request: HarnessListSessionsRequest) => Promise<readonly HarnessSessionSummary[]>) | undefined
  describeCatalogImpl:
    | ((request: HarnessCatalogRequest, signal: AbortSignal) => Promise<HarnessCatalogInfo>)
    | undefined
  readHistoryImpl:
    ((persistence: HarnessPersistence) => Promise<readonly HarnessHistoryMessage[]>) | undefined
  archiveImpl: ((persistence: HarnessPersistence) => Promise<void>) | undefined
  unarchiveImpl: ((persistence: HarnessPersistence) => Promise<void>) | undefined
  listSessions?: (request: HarnessListSessionsRequest) => Promise<readonly HarnessSessionSummary[]>
  readonly catalogRequests: HarnessCatalogRequest[] = []
  readonly catalogSignals: AbortSignal[] = []
  describeCatalog: (
    request: HarnessCatalogRequest,
    signal: AbortSignal,
  ) => Promise<HarnessCatalogInfo> = async (request) => {
    const modelId = request.model ?? this.defaultModel
    const model = this.models.find((candidate) => candidate.id === modelId) ?? this.models[0]
    const reasoningEffort = request.reasoningEffort ?? model?.defaultReasoningEffort ?? null
    const mode =
      request.config.mode === null ? (this.defaultMode ?? this.modes[0]?.id) : request.config.mode
    return {
      config: {
        model: model?.id ?? request.model ?? this.defaultModel,
        reasoningEffort,
        ...(mode === undefined ? {} : { mode }),
        providerOptions: request.config.providerOptions ?? {},
      },
      catalog: {
        models: this.models,
        modes: this.modes,
        providerOptionsSchema: this.providerOptionsSchema,
      },
      commands: this.commandList,
      skills: this.skillList,
    }
  }
  readHistory?: (persistence: HarnessPersistence) => Promise<readonly HarnessHistoryMessage[]>
  archive?: (persistence: HarnessPersistence) => Promise<void>
  unarchive?: (persistence: HarnessPersistence) => Promise<void>
  activities: readonly { id: string; label?: string }[] = []
  activityError: unknown
  stopCalls = 0

  private syncOptionalMethods(): void {
    if (this.listSessionsImpl !== undefined) {
      this.listSessions = async (request) => {
        const impl = this.listSessionsImpl
        if (impl === undefined) throw new Error('listSessions is not configured')
        this.listSessionsRequests.push(request)
        return await impl(request)
      }
    }
    if (this.readHistoryImpl !== undefined) {
      this.readHistory = async (persistence) => {
        const impl = this.readHistoryImpl
        if (impl === undefined) throw new Error('readHistory is not configured')
        this.historyRequests.push(persistence)
        return await impl(persistence)
      }
    }
    if (this.describeCatalogImpl !== undefined) {
      this.describeCatalog = async (request, signal) => {
        const impl = this.describeCatalogImpl
        if (impl === undefined) throw new Error('describeCatalog is not configured')
        this.catalogRequests.push(request)
        this.catalogSignals.push(signal)
        return await impl(request, signal)
      }
    }
    if (this.archiveImpl !== undefined) {
      this.archive = async (persistence) => {
        const impl = this.archiveImpl
        if (impl === undefined) throw new Error('archive is not configured')
        this.archiveCalls.push(persistence)
        await impl(persistence)
      }
    }
    if (this.unarchiveImpl !== undefined) {
      this.unarchive = async (persistence) => {
        const impl = this.unarchiveImpl
        if (impl === undefined) throw new Error('unarchive is not configured')
        this.unarchiveCalls.push(persistence)
        await impl(persistence)
      }
    }
  }

  async status(): Promise<HarnessStatus> {
    return this.statusValue
  }

  defaultEffortFor(modelId: string): string | null {
    return this.models.find((model) => model.id === modelId)?.defaultReasoningEffort ?? null
  }

  async describe(): Promise<HarnessAdapterInfo> {
    this.syncOptionalMethods()
    return {
      protocolVersion: this.protocolVersion,
      displayName: 'Fake',
      capabilities: {
        ...this.capabilities,
        modes: this.capabilities.modes ?? this.modes.length > 0,
      },
    }
  }

  async openSession(launch: HarnessLaunch): Promise<HarnessSession> {
    this.launches.push(launch)
    this.persistenceReads.push(await launch.persistence.read())
    const session = new FakeSession(launch, this)
    this.sessions.push(session)
    return session
  }
}

export const roots: string[] = []

export async function cleanupRoots(): Promise<void> {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
}

export async function withCtx(
  mounted: { readonly ctx: HostTestContext },
  run: (ctx: HostTestContext) => Promise<void>,
): Promise<void> {
  try {
    await run(mounted.ctx)
  } finally {
    await mounted.ctx.fiber.dispose()
  }
}

/** 测试上下文保留内部完整服务类型，同时兼容公开 Agent Hub 服务契约。 */
export interface HostTestContext extends Context {
  readonly agentHub: HostAgentHubService
}

function isHostTestContext(ctx: Context): ctx is HostTestContext {
  const hub: unknown = ctx.get('agentHub')
  return typeof hub === 'object' && hub !== null && 'describe' in hub
}

export interface MountOptions {
  readonly tools?: 'native' | 'ptc'
  readonly approvalPolicy?: 'ask' | 'never'
  readonly personaPrefix?: string
  readonly connection?: FakeConnection
  readonly workspaceRegistry?: WorkspaceRegistryLike
  readonly prepare?: (ctx: Context) => Promise<void>
}

export class FakeConnection {
  readonly routes = new Map<string, RouteRegistration>()
  readonly fetch = {
    register: (route: RouteRegistration): (() => void) => {
      this.routes.set(route.path, route)
      return () => {
        this.routes.delete(route.path)
      }
    },
  }
}

export interface TestWorkspaceEntity {
  readonly id: string
  readonly defaultEnvironmentId: EnvironmentId
  readonly path: string
  readonly title: string
  readonly sessionIds: SessionId[]
  attachSession: (sessionId: SessionId) => Promise<void>
}

export interface TestWorkspaceSeed {
  readonly id?: string
  readonly path: string
  readonly title?: string
  readonly sessionIds?: readonly (string | SessionId)[]
  readonly onAttach?: (sessionId: SessionId) => void | Promise<void>
}

export interface TestWorkspaceRegistryOptions {
  readonly workspaces?: readonly TestWorkspaceSeed[]
  readonly archived?: readonly (string | SessionId)[]
  /** 模拟启动早期首次读取归档名单尚未就绪，随后才可用的场景。 */
  readonly archivedProvider?: () => readonly SessionId[]
  readonly createId?: (path: string, index: number) => string
  readonly onAttachCreated?: (sessionId: SessionId) => void | Promise<void>
  readonly onCreated?: (workspace: TestWorkspaceEntity, path: string) => void
  readonly createError?: (path: string) => string | undefined
  readonly archiveError?: (sessionId: SessionId) => Error | undefined
  readonly unarchiveError?: (sessionId: SessionId) => Error | undefined
}

export interface TestWorkspaceRegistry extends WorkspaceRegistryLike {
  get: (id: string) => TestWorkspaceEntity | undefined
  readonly workspaces: TestWorkspaceEntity[]
  readonly created: TestWorkspaceEntity[]
  readonly createdPaths: string[]
  readonly archived: Set<SessionId>
  readonly archiveCalls: { readonly id: string; readonly stop: boolean }[]
  readonly unarchiveCalls: string[]
}

export function testWorkspaceRegistry(
  options: TestWorkspaceRegistryOptions = {},
): TestWorkspaceRegistry {
  const archived = new Set<SessionId>(
    (options.archived ?? []).map((id) => brandString<SessionId>(String(id))),
  )
  const archiveCalls: { readonly id: string; readonly stop: boolean }[] = []
  const unarchiveCalls: string[] = []
  const created: TestWorkspaceEntity[] = []
  const createdPaths: string[] = []
  const environmentDirectories = new Map<string, string>()
  const makeEntity = (
    seed: TestWorkspaceSeed,
    fallbackId: string,
    onAttach: ((sessionId: SessionId) => void | Promise<void>) | undefined,
  ): TestWorkspaceEntity => {
    const id = seed.id ?? fallbackId
    const defaultEnvironmentId = brandString<EnvironmentId>('environment-' + id)
    environmentDirectories.set(String(defaultEnvironmentId), seed.path)
    const workspace: TestWorkspaceEntity = {
      id,
      defaultEnvironmentId,
      path: seed.path,
      title: seed.title ?? seed.path,
      sessionIds: [...(seed.sessionIds ?? [])].map((sessionId) =>
        brandString<SessionId>(String(sessionId)),
      ),
      attachSession: async (sessionId: SessionId) => {
        if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.push(sessionId)
        await onAttach?.(sessionId)
      },
    }
    return workspace
  }
  const workspaces = (options.workspaces ?? []).map((seed, index) =>
    makeEntity(seed, 'workspace-test-' + String(index + 1), seed.onAttach),
  )
  const archivedProvider = options.archivedProvider
  return {
    get archivedSessionIds() {
      return archivedProvider === undefined ? [...archived] : archivedProvider()
    },
    archiveSession: async (sessionId, archiveOptions) => {
      const error = options.archiveError?.(sessionId)
      if (error !== undefined) throw error
      archiveCalls.push({ id: String(sessionId), stop: archiveOptions?.stopActivity === true })
      archived.add(sessionId)
    },
    unarchiveSession: async (sessionId) => {
      const error = options.unarchiveError?.(sessionId)
      if (error !== undefined) throw error
      unarchiveCalls.push(String(sessionId))
      archived.delete(sessionId)
    },
    get: (id: string) => workspaces.find((workspace) => workspace.id === id),
    list: () => workspaces,
    resolveByPath: async (path) => workspaces.find((workspace) => workspace.path === path),
    resolveBySession: (sessionId: SessionId) =>
      workspaces.find((workspace) => workspace.sessionIds.includes(sessionId)),
    environments: {
      mainDirectory: (id) => {
        const directory = environmentDirectories.get(String(id))
        if (directory === undefined) throw new Error('unknown environment ' + String(id))
        return directory
      },
    },
    create: async (path) => {
      const error = options.createError?.(path)
      if (error !== undefined) throw new Error(error)
      const index = created.length
      createdPaths.push(path)
      const id = options.createId?.(path, index) ?? 'workspace-test-' + String(index + 1)
      const workspace = makeEntity(
        { id, path, title: path },
        'workspace-created',
        options.onAttachCreated,
      )
      created.push(workspace)
      workspaces.push(workspace)
      options.onCreated?.(workspace, path)
      return workspace
    },
    workspaces,
    created,
    createdPaths,
    archived,
    archiveCalls,
    unarchiveCalls,
  }
}

export function defaultWorkspaceRegistry(): WorkspaceRegistryLike {
  return testWorkspaceRegistry()
}

/** 按生产 WorkspaceRegistry 的方式以 Cordis Service 提供注册表，让 ctx.get 返回重新追踪的 Proxy。 */
class TestWorkspaceRegistryService extends Service implements WorkspaceRegistryLike {
  constructor(
    ctx: Context,
    private readonly inner: WorkspaceRegistryLike,
  ) {
    super(ctx, 'workspaceRegistry')
  }

  static provide(ctx: Context, registry: WorkspaceRegistryLike): TestWorkspaceRegistryService {
    return new TestWorkspaceRegistryService(ctx, registry)
  }

  get archivedSessionIds(): WorkspaceRegistryLike['archivedSessionIds'] {
    return this.inner.archivedSessionIds
  }

  archiveSession(
    sessionId: SessionId,
    options?: { readonly stopActivity?: boolean },
  ): Promise<void> {
    return this.inner.archiveSession(sessionId, options)
  }

  unarchiveSession(sessionId: SessionId): Promise<void> {
    return this.inner.unarchiveSession(sessionId)
  }

  list(): readonly WorkspaceLike[] {
    return this.inner.list()
  }

  resolveByPath(path: string): Promise<WorkspaceLike | undefined> {
    return this.inner.resolveByPath(path)
  }

  resolveBySession(sessionId: SessionId): WorkspaceLike | undefined {
    return this.inner.resolveBySession(sessionId)
  }

  create(path: string): Promise<WorkspaceLike> {
    return this.inner.create(path)
  }

  get(id: string): WorkspaceLike | undefined {
    return this.inner.get?.(brandString<WorkspaceId>(id))
  }

  get environments(): WorkspaceRegistryLike['environments'] {
    return this.inner.environments
  }
}

export interface TestSessionControllerRequest {
  readonly sessionId?: SessionId | undefined
  readonly cwd?: string | undefined
  readonly workspaceId?: string | undefined
}

export interface TestSessionControllerOptions {
  readonly handles?: AgentHandle[]
  readonly onHandle?: (handle: AgentHandle) => void
  readonly requests?: {
    readonly sessionId: string
    readonly cwd?: string
    readonly workspaceId?: string
  }[]
  readonly workspacePaths?: Readonly<Record<string, string>>
  readonly cwdBySession?: Map<string, string>
  readonly createId?: (request: TestSessionControllerRequest) => SessionId
  readonly createError?: () => string | undefined
  readonly requireSessionId?: boolean
  readonly reuseExisting?: boolean
  readonly fork?: (request: { sessionId: SessionId }) => Promise<{ sessionId: SessionId }>
}

export interface TestSessionController {
  create: (request: TestSessionControllerRequest) => Promise<{ sessionId: SessionId }>
  fork?: (request: { sessionId: SessionId }) => Promise<{ sessionId: SessionId }>
  prompt?: (
    request: {
      readonly requestId: string
      readonly sessionId: SessionId
      readonly mode: 'queue' | 'steer'
      readonly content: readonly (
        | { readonly type: 'text'; readonly text: string }
        | {
            readonly type: 'image'
            readonly mediaType: string
            readonly data: string
            readonly name?: string
          }
        | { readonly type: 'file'; readonly receiptId: string }
      )[]
    },
    signal: AbortSignal,
  ) => Promise<{ readonly accepted: true }>
}

export function provideSessionController(
  ctx: Context,
  options: TestSessionControllerOptions = {},
): TestSessionController {
  const controller: TestSessionController = {
    prompt: async (request) => {
      const agent = ctx.agents.get(request.sessionId)
      if (agent === undefined) throw new Error('session not found: ' + String(request.sessionId))
      const content = request.content.flatMap((part) =>
        part.type === 'text' ? [{ type: 'text' as const, text: part.text }] : [],
      )
      agent.followup(createUserMessage({ content, source: { kind: 'user' } }))
      return { accepted: true as const }
    },
    create: async (request) => {
      if (options.requireSessionId === true && request.sessionId === undefined) {
        throw new Error('expected explicit session id')
      }
      const sessionId =
        request.sessionId ??
        options.createId?.(request) ??
        brandString<SessionId>('session-' + Math.random().toString(36).slice(2))
      if (options.reuseExisting !== false) {
        const existing = ctx.agents.get(sessionId)
        if (existing !== undefined) return { sessionId: existing.session.header.id }
      }
      const registry = ctx.get('workspaceRegistry')
      const workspace =
        request.workspaceId === undefined
          ? undefined
          : registry?.list().find((candidate) => String(candidate.id) === request.workspaceId)
      const cwd =
        request.workspaceId === undefined
          ? request.cwd
          : (options.workspacePaths?.[request.workspaceId] ??
            (registry !== undefined && workspace !== undefined
              ? registry.environments.mainDirectory(workspace.defaultEnvironmentId)
              : request.cwd))
      if (cwd === undefined) throw new Error('expected cwd or workspaceId')
      const error = options.createError?.()
      if (error !== undefined) throw new Error(error)
      const handle = await ctx.agents.create({ sessionId, meta: { cwd } })
      options.handles?.push(handle)
      options.onHandle?.(handle)
      options.cwdBySession?.set(String(handle.agent.id), cwd)
      if (workspace !== undefined) await workspace.attachSession(handle.agent.session.header.id)
      options.requests?.push({
        sessionId: String(handle.agent.session.header.id),
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
        ...(request.workspaceId === undefined ? {} : { workspaceId: request.workspaceId }),
      })
      return { sessionId: handle.agent.session.header.id }
    },
  }
  if (options.fork !== undefined) controller.fork = options.fork
  ctx.provide('sessionController', controller)
  return controller
}

export interface TestWorkingDirectory {
  readonly defaultDirectory?: string
  get: (session: { readonly header: { readonly id?: SessionId; readonly cwd?: string } }) => string
  set: (agent: Agent, path: string) => Promise<string>
  ensure?: (agent: {
    readonly session: { readonly header: { readonly cwd?: string } }
  }) => Promise<string>
}

export interface TestWorkingDirectoryOptions {
  readonly fallback: string
  readonly cwdBySession?: Map<string, string>
  readonly setCalls?: string[]
  readonly appendChange?: boolean
  readonly injectNotice?: boolean
  readonly includeDefaultDirectory?: boolean
  readonly includeEnsure?: boolean
}

export function provideWorkingDirectory(
  ctx: Context,
  options: TestWorkingDirectoryOptions,
): TestWorkingDirectory {
  const setCalls = options.setCalls ?? []
  const service: TestWorkingDirectory = {
    ...(options.includeDefaultDirectory === true ? { defaultDirectory: options.fallback } : {}),
    get: (session) =>
      options.cwdBySession?.get(String(session.header.id)) ??
      session.header.cwd ??
      options.fallback,
    set: async (agent, path) => {
      setCalls.push(path)
      options.cwdBySession?.set(String(agent.id), path)
      if (options.appendChange === true)
        agent.session.append('workspace-root/change', { cwd: path })
      if (options.injectNotice === true) {
        agent.inject(
          createUserMessage({
            content: [{ type: 'text', text: 'The working directory changed to ' + path }],
            source: { kind: 'working-directory' },
          }),
        )
      }
      return path
    },
  }
  if (options.includeEnsure === true) {
    service.ensure = async (agent) => agent.session.header.cwd ?? options.fallback
  }
  ctx.provide('workingDirectory', service)
  return service
}

export async function mount(
  root: string,
  adapter?: FakeAdapter,
  options: MountOptions = {},
): Promise<{ ctx: HostTestContext; adapter: FakeAdapter | undefined }> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(LocalAttachmentStore, { dshHome: join(root, 'home') })
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(UserQuestionService)
  if (options.approvalPolicy === undefined) await ctx.plugin(ApprovalService)
  else await ctx.plugin(ApprovalService, { policy: options.approvalPolicy })
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  if (options.personaPrefix === undefined) await ctx.plugin(SystemPrompt)
  else await ctx.plugin(SystemPrompt, { personaPrefix: options.personaPrefix })
  await ctx.plugin(ToolRuntime)
  if (options.tools === 'ptc') {
    const serviceName: string = 'ptcRuntime'
    ctx.provide(serviceName, {
      language: 'typescript',
      isolation: 'stub',
      programFormat: 'function-body',
    })
    await ctx.plugin(PtcToolRegistry)
  } else await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(AgentLoop)
  if (options.connection !== undefined) ctx.provide('connection', options.connection)
  TestWorkspaceRegistryService.provide(ctx, options.workspaceRegistry ?? defaultWorkspaceRegistry())
  if (options.prepare !== undefined) await options.prepare(ctx)
  if (ctx.get('sessionQuery') === undefined) await ctx.plugin(TestSessionQuery)
  await ctx.plugin(AgentHubPlugin, { path: join(root, 'agent-hub.sqlite') })
  if (!isHostTestContext(ctx)) throw new Error('Agent Hub service was not mounted')
  if (adapter !== undefined) await ctx.agentHub.registerAdapter(adapter)
  return { ctx, adapter }
}

/** Hub 测试只需要 sessionQuery 的 live-first 读取；全文搜索由真实 SQLite 后端提供。 */
class TestSessionQuery extends SessionQueryEngine {
  override async searchSessions(
    _request: SessionSearchRequest,
    _exec?: SessionSearchExecContext,
  ): Promise<SessionSearchPage<SessionSearchHit>> {
    throw new Error('sessionQuery search is not available in Hub tests')
  }

  override async searchEvents(
    _request: SessionEventSearchRequest,
    _exec?: SessionSearchExecContext,
  ): Promise<SessionEventSearchPage> {
    throw new Error('sessionQuery search is not available in Hub tests')
  }
}

export async function workspaceDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-agent-hub-test-'))
  roots.push(root)
  return root
}

/** 一个持续占用原生 turn 的模型适配器，用来验证非 Hub 运行中会话的边界。 */
class HangingLlmAdapter extends LlmAdapter {
  readonly started = Promise.withResolvers<void>()

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.started.resolve()
    if (options.signal?.aborted !== true) {
      await new Promise<void>((resolve) => {
        options.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export async function startHangingNativeAgent(
  ctx: Context,
  root: string,
  sessionId: SessionId,
): Promise<{
  readonly handle: AgentHandle
  readonly started: Promise<void>
}> {
  const adapter = new HangingLlmAdapter()
  ctx.llm.registerAdapter(['hanging-native'], adapter)
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd: root },
    agentOptions: { provider: 'hanging-native', model: 'hanging-model' },
  })
  handle.agent.followup(
    createUserMessage({ content: [{ type: 'text', text: 'hold' }], source: { kind: 'user' } }),
  )
  return { handle, started: adapter.started.promise }
}

/** 在 Hub 初始化前后创建可持久化的普通 DSH Session。 */
export async function createStoredSession(
  ctx: Context,
  id: string,
  meta: SessionHeaderMeta,
  title?: string,
): Promise<SessionId> {
  const sessionId = brandString<SessionId>(id)
  const data = await ctx.sessionData.create(sessionId, meta)
  let seq = data.seq
  if (title !== undefined) {
    data.append([
      {
        seq: SessionSeq(seq++),
        time: Date.now(),
        type: 'session/title',
        data: { title, messageSeqs: [], source: { kind: 'user' } },
      },
    ])
  }
  const time = Date.now()
  data.append([
    { seq: SessionSeq(seq++), time, type: 'turn/start', data: { turn: 1 } },
    {
      seq: SessionSeq(seq++),
      time,
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'completed' } },
    },
  ])
  await data.flush()
  await ctx.sessionPersistence.flush()
  await data.close()
  return sessionId
}

/**
 * 测试夹具：通过真实成员会话提交一个 Checkout，替代已移除的公开 registerCheckout。
 * 底层仍走 CheckoutManager 的首轮建组路径，因此 firstSessionId、成员记录与目录解析都是真实数据。
 */
export async function createCheckoutFixture(
  ctx: HostTestContext,
  options: {
    readonly path: string
    readonly title?: string | null
    readonly workspaceId?: string
    readonly archived?: boolean
    readonly kind?: 'local' | 'worktree'
  },
): Promise<CheckoutRecord> {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined)
    throw new TypeError('workspace registry is unavailable; cannot create checkout')
  const { relative, isAbsolute, sep } = await import('node:path')
  const inside = (root: string, path: string): boolean => {
    const rel = relative(root, path)
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
  }
  let workspace
  if (options.workspaceId !== undefined) {
    workspace = registry.get?.(brandString<WorkspaceId>(options.workspaceId))
    if (workspace === undefined) throw new TypeError('unknown workspace ' + options.workspaceId)
    if (
      !inside(registry.environments.mainDirectory(workspace.defaultEnvironmentId), options.path)
    ) {
      throw new TypeError(
        'checkout path is outside workspace ' + options.workspaceId + ': ' + options.path,
      )
    }
  } else {
    workspace =
      (await registry.resolveByPath(options.path)) ??
      registry
        .list()
        .map((candidate) => ({
          workspace: candidate,
          directory: registry.environments.mainDirectory(candidate.defaultEnvironmentId),
        }))
        .filter((entry) => inside(entry.directory, options.path))
        .toSorted((left, right) => right.directory.length - left.directory.length)[0]?.workspace ??
      (await registry.create(options.path))
  }
  const sessionId = brandString<SessionId>('native-fixture-' + Math.random().toString(36).slice(2))
  const handle = await ctx.agents.create({ sessionId, meta: { cwd: options.path } })
  try {
    await workspace.attachSession(sessionId)
    const internals: unknown = ctx.agentHub
    const checkouts: unknown =
      typeof internals === 'object' && internals !== null
        ? Reflect.get(internals, 'checkouts')
        : undefined
    const complete =
      typeof checkouts === 'object' && checkouts !== null
        ? Reflect.get(checkouts, 'completeDraftOnTurnStart')
        : undefined
    if (typeof complete !== 'function') throw new Error('checkout fixture hook is unavailable')
    await Reflect.apply(complete, checkouts, [String(sessionId), handle.agent.session])
    const found = (await ctx.agentHub.describe()).checkouts.find((checkout) =>
      checkout.sessionIds.includes(String(sessionId)),
    )
    if (found === undefined) throw new Error('checkout fixture was not created')
    let record: CheckoutRecord = {
      id: found.id,
      workspaceId: found.workspaceId,
      path: found.path,
      kind: found.kind,
      archived: found.archived,
      createdAt: found.createdAt,
      title: found.title,
      firstSessionId: found.firstSessionId,
    }
    if (options.title !== undefined)
      record = await ctx.agentHub.renameCheckout(record.id, options.title)
    if (options.kind !== undefined && options.kind !== record.kind) {
      const relations: unknown =
        typeof internals === 'object' && internals !== null
          ? Reflect.get(internals, 'relations')
          : undefined
      const putCheckout =
        typeof relations === 'object' && relations !== null
          ? Reflect.get(relations, 'putCheckout')
          : undefined
      if (typeof putCheckout !== 'function')
        throw new Error('checkout fixture relation hook is unavailable')
      record = { ...record, kind: options.kind }
      await Reflect.apply(putCheckout, relations, [record])
    }
    if (options.archived === true) record = await ctx.agentHub.setCheckoutArchived(record.id, true)
    return record
  } finally {
    await handle.dispose().catch(() => undefined)
  }
}

export function registerEchoTool(ctx: Context): void {
  ctx.tools.register(
    defineTool({
      name: 'echo_value',
      description: 'Echo a value.',
      parameters: { value: { type: 'string', required: true, description: 'Value.' } },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        return args.value
      },
    }),
  )
}

export function userMessage(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

export function imageMessage(): UserMessage {
  const image: ContentBlock = {
    type: 'image',
    attachment: {
      attachmentId: AttachmentId('sha256:image'),
      mediaType: 'image/png',
      bytes: 4,
      width: 1,
      height: 1,
    },
  }
  return createUserMessage({ content: [image], source: { kind: 'user' } })
}

export function textOf(block: ContentBlock): string | undefined {
  return block.type === 'text' ? block.text : undefined
}

export function messageContent(input: HarnessInput): readonly ContentBlock[] {
  return input.type === 'message'
    ? input.messages.flatMap((message) => [...message.content])
    : input.attachments
}

export function inputText(input: HarnessInput): string {
  return messageContent(input)
    .map((block) => textOf(block) ?? '')
    .join('')
}

export async function allowedNext(): Promise<string> {
  return 'allowed'
}

export function completeTurn(
  session: FakeSession,
  context: HarnessSendContext,
  text?: string,
  reason: Exclude<HarnessTurnEndReason, 'error'> = 'completed',
): void {
  const turn = session.turn(context.turnId)
  if (text !== undefined) turn.assistant([{ type: 'text', text }])
  turn.end(reason)
}

export function eventText(event: SessionEvent): string | undefined {
  if (event.type === 'assistant/message') {
    return event.data.message.content.map((block) => textOf(block) ?? '').join('')
  }
  if (event.type === 'user/message')
    return event.data.content.map((block) => textOf(block) ?? '').join('')
  return undefined
}

export function askActivity(
  ctx: Context,
  sessionId: SessionId,
): Promise<readonly SessionActivity[]> {
  return ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
}

export function recordEvents(ctx: Context): SessionEvent[] {
  const events: SessionEvent[] = []
  ctx.on('session/event', (_session, event) => {
    events.push(event)
  })
  return events
}

export function liveAgent(ctx: Context, sessionId: string) {
  const agent = ctx.agents.get(brandString<SessionId>(sessionId))
  if (agent === undefined) throw new Error('agent is not live: ' + sessionId)
  return agent
}

export interface StoredPluginRecord {
  readonly type: string
  readonly seq: number
  readonly data: unknown
}

export function pluginRecords(events: readonly SessionEvent[], type: string): StoredPluginRecord[] {
  const records: StoredPluginRecord[] = []
  for (const event of events) {
    const record = pluginRecordOf(event)
    if (record !== undefined && record.type === type) {
      records.push({ type: record.type, seq: record.seq, data: record.data })
    }
  }
  return records
}

export interface TimelineRecordAt {
  readonly seq: number
  readonly time: number
  readonly record: TimelineRecord
}

export function timelineRecordEvents(events: readonly SessionEvent[]): TimelineRecordAt[] {
  return events.flatMap((event) => {
    const record = pluginRecordOf(event)
    if (record?.type !== TIMELINE_RECORD) return []
    const data = timelineRecordSchema.parse(record.data)
    return [{ seq: event.seq, time: event.time, record: data }]
  })
}

export async function storedEvents(
  ctx: Context,
  sessionId: string,
): Promise<readonly SessionEvent[]> {
  const id = brandString<SessionId>(sessionId)
  const live = ctx.sessions.get(id)
  if (live !== undefined) await ctx.sessions.flush(live)
  const data = await ctx.sessionData.open(id, { mode: 'read' })
  return await data.readEvents()
}

export function errorChain(error: unknown): string {
  if (error instanceof AggregateError) {
    return [error.message, ...error.errors.map(errorChain)].join(' | ')
  }
  if (error instanceof Error) {
    return error.cause === undefined
      ? error.message
      : error.message + ' | ' + errorChain(error.cause)
  }
  return String(error)
}

export function lastTurnEnd(events: readonly SessionEvent[]) {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event?.type === 'turn/end') return event
  }
  throw new Error('missing turn/end event')
}

export function nextTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

export async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + label)
    await nextTick()
  }
}

export async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
    return undefined
  } catch (error: unknown) {
    return error
  }
}

export {
  AgentLoop,
  AgentRegistry,
  ApprovalService,
  CommandRuntime,
  Context,
  DSH_SHARED_SKILL_NAME,
  DatabaseSync,
  HARNESS_MCP_SERVER_NAME,
  HARNESS_MCP_TOOL_PREFIX,
  HARNESS_PROTOCOL_VERSION,
  HUB_ACTION_PATH,
  HUB_EVENTS_PATH,
  HUB_STATE_PATH,
  JsonlSessionPersistence,
  LlmRuntime,
  LocalAttachmentStore,
  NativeToolRegistry,
  PersistedSessionDataService,
  PtcToolRegistry,
  SessionProjectionRegistry,
  SessionSeq,
  SessionStore,
  SystemPrompt,
  TOOL_CLAIM_TIMEOUT_MS,
  ToolRuntime,
  UserQuestionService,
  access,
  brandString,
  checkoutRecordSchema,
  storedCheckoutRecordSchema,
  createUserMessage,
  defineTool,
  expandAssistantStream,
  harnessMcpToolName,
  hubActionSchema,
  hubAdapterViewSchema,
  hubCheckoutSessionCreatedSchema,
  hubStateSchema,
  join,
  mkdir,
  mkdtemp,
  negotiateCapabilities,
  pluginRecordOf,
  readFile,
  rm,
  timelineRecordSchema,
  tmpdir,
  validateInput,
}
export type {
  AskUserQuestionRequest,
  AttachmentId,
  ContentBlock,
  HarnessAdapter,
  HarnessAdapterInfo,
  HarnessCapabilityRequest,
  HarnessCatalogInfo,
  HarnessCatalogRequest,
  HarnessCommand,
  HarnessConfigChanges,
  HarnessConfigState,
  ProviderOptionsSchema,
  HarnessEvent,
  HarnessHistoryMessage,
  HarnessInput,
  HarnessInputMode,
  HarnessInteractionResponse,
  HarnessLaunch,
  HarnessListSessionsRequest,
  HarnessMode,
  HarnessModel,
  HarnessPersistence,
  HarnessSendContext,
  HarnessSession,
  HarnessSessionInfo,
  HarnessSessionSummary,
  HarnessSkill,
  HarnessStatus,
  HarnessToolResult,
  HarnessTurnEndReason,
  ReasoningEffortId,
  RouteRegistration,
  SessionActivity,
  SessionEvent,
  SessionHeaderMeta,
  SessionId,
  AdapterCustomTimelineEntry,
  TimelineRecord,
  ExternalToolCall,
  ExternalToolResult,
  ToolCallId,
  UserMessage,
  WorkspaceRegistryLike,
}
