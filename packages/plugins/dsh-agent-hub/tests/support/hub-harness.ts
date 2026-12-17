import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter, createUserMessage, expandAssistantStream, type ContentBlock, type GenerateOptions, type ReasoningEffortId, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent, type SessionHeaderMeta, type SessionId, type UserMessage } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { SessionActivity } from '@deepseek-ai/dsh-workspace'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import * as PtcToolRegistry from '@deepseek-ai/dsh-tool-registry-ptc'
import AgentRegistry, { type AgentHandle } from '@deepseek-ai/dsh-agent'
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
import { checkoutRecordSchema } from '../../src/shared/schema/storage.ts'
import {
  DSH_SHARED_SKILL_NAME,
  HARNESS_MCP_SERVER_NAME,
  HARNESS_MCP_TOOL_PREFIX,
  HARNESS_PROTOCOL_VERSION,
  harnessMcpToolName,
  negotiateCapabilities,
} from '../../src/shared/contract.ts'
import { validateInput } from '../../src/host/models.ts'
import type { RouteRegistration, WorkspaceRegistryLike } from '../../src/host/ambient.ts'
import { HUB_ACTION_PATH, HUB_EVENTS_PATH, HUB_STATE_PATH } from '../../src/shared/hub-paths.ts'
import { hubActionSchema, hubAdapterViewSchema, hubCheckoutSessionCreatedSchema, hubStateSchema } from '../../src/shared/schema/hub.ts'
import { timelineRecordSchema } from '../../src/shared/schema/timeline.ts'
import type {
  HarnessAdapter,
  HarnessAdapterInfo,
  HarnessCapabilityRequest,
  HarnessCatalogInfo,
  HarnessCatalogRequest,
  HarnessCommand,
  HarnessConfigChanges,
  HarnessConfigControl,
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
  | 'session_adapter_configs'
  | 'session_adapter_resume_handles'
  | 'checkouts'
  | 'migrations'

/** 直接读取 Hub SQLite domain 的记录，用于验证元数据确实脱离 Session 日志。 */
export function hubTableRecords(root: string, table: HubTestTable): Map<string, unknown> {
  const db = new DatabaseSync(join(root, 'agent-hub.sqlite'))
  try {
    const rows = db.prepare('SELECT key, value FROM u_agent_hub_' + table).all()
    return new Map(rows.map(row => {
      const key = row['key']
      const value = row['value']
      if (typeof key !== 'string' || typeof value !== 'string') throw new TypeError('unexpected hub table row')
      return [key, JSON.parse(value) as unknown]
    }))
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
    return new Promise(resolve => { this.waiters.push(resolve) })
  }

  [Symbol.asyncIterator](): AsyncIterator<HarnessEvent> { return this }
}

export type TurnAssistant = Extract<HarnessEvent, { type: 'assistant' }>
export type TurnTimeline = Extract<HarnessEvent, { type: 'timeline' }>

/** 绑定单个 Hub turn 的事件发射器，确保 turn 级事件都携带同一个 turnId。 */
export class FakeTurn {
  constructor(private readonly owner: FakeSession, readonly turnId: string) {}

  assistant(content: readonly ContentBlock[], extra: Omit<TurnAssistant, 'type' | 'turnId' | 'content'> = {}): void {
    this.owner.push({ type: 'assistant', turnId: this.turnId, content, ...extra })
  }

  delta(block: 'text' | 'reasoning', index: number, text: string): void {
    this.owner.push({ type: 'assistant-delta', turnId: this.turnId, block, index, text })
  }

  timeline(entry: AdapterCustomTimelineEntry, extra: Omit<TurnTimeline, 'type' | 'turnId' | 'entry'> = {}): void {
    this.owner.push({ type: 'timeline', turnId: this.turnId, entry, ...extra })
  }

  externalToolCall(call: ExternalToolCall): void {
    this.owner.push({ type: 'external-tool-call', turnId: this.turnId, call })
  }

  externalToolResult(result: ExternalToolResult): void {
    this.owner.push({ type: 'external-tool-result', turnId: this.turnId, result })
  }

  end(reason: HarnessTurnEndReason, error?: { message: string; code?: string }): void {
    this.owner.push({
      type: 'turn-end',
      turnId: this.turnId,
      reason,
      ...error === undefined ? {} : { error },
    })
  }
}

export interface FakeSentInput {
  readonly input: HarnessInput
  readonly mode: HarnessInputMode
  readonly context: HarnessSendContext
}

export interface FakeBehavior {
  (session: FakeSession, input: HarnessInput, mode: HarnessInputMode, context: HarnessSendContext): Promise<void> | void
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
    this.config = {
      providerOptions: { ...providerOptions },
      model: selectedModel,
      ...launch.reasoningEffort === undefined ? {} : { reasoningEffort: launch.reasoningEffort },
      ...launch.config.mode === undefined ? {} : { mode: launch.config.mode },
    }
    if (owner.capabilities.modelSwitch === true && !owner.omitSessionMethods.includes('setModel')) {
      this.setModel = async (model, reasoningEffort) => {
        this.modelChanges.push({ model, reasoningEffort })
        this.config = {
          providerOptions: this.config.providerOptions,
          model,
          ...reasoningEffort === undefined ? {} : { reasoningEffort },
          ...this.config.mode === undefined ? {} : { mode: this.config.mode },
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
    if (owner.capabilities.commands === true && !owner.omitSessionMethods.includes('listCommands')) {
      this.listCommands = async () => owner.commandList
    }
    if (owner.capabilities.skills === true && !owner.omitSessionMethods.includes('listSkills')) {
      this.listSkills = async () => owner.skillList
    }
  }

  configWith(changes: HarnessConfigChanges): HarnessConfigState {
    const mode = changes.mode === undefined ? this.config.mode : changes.mode ?? undefined
    return {
      providerOptions: changes.providerOptions ?? this.config.providerOptions,
      model: this.config.model,
      ...this.config.reasoningEffort === undefined ? {} : { reasoningEffort: this.config.reasoningEffort },
      ...mode === undefined ? {} : { mode },
    }
  }

  private sessionInfo(): HarnessSessionInfo {
    const config = this.owner.describeConfigHook === undefined
      ? this.config
      : this.owner.describeConfigHook(this)
    const catalog = this.owner.describeCatalogHook === undefined
      ? { models: this.owner.models, modes: this.owner.modes, controls: this.owner.controls }
      : this.owner.describeCatalogHook(this)
    return { config, catalog }
  }

  async describe(): Promise<HarnessSessionInfo> {
    return this.sessionInfo()
  }

  async send(input: HarnessInput, mode: HarnessInputMode, context: HarnessSendContext): Promise<void> {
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

  async stopActivity(): Promise<void> { this.owner.stopCalls++ }

  events(): AsyncIterable<HarnessEvent> { return this.queue }

  async dispose(): Promise<void> {
    this.disposeCalls += 1
    this.disposed = true
    if (this.disposeImpl !== undefined) await this.disposeImpl()
    this.queue.close()
  }

  turn(turnId: string): FakeTurn { return new FakeTurn(this, turnId) }

  push(event: HarnessEvent): void { this.queue.push(event) }
}

export class FakeAdapter implements HarnessAdapter {
  constructor(readonly id: string = 'fake', readonly type: string = 'fake') {}
  protocolVersion: HarnessAdapterInfo['protocolVersion'] = HARNESS_PROTOCOL_VERSION
  statusValue: HarnessStatus = { available: true }
  capabilities: HarnessCapabilityRequest = {
    steer: true,
    modelSwitch: true,
    resume: true,
    streaming: true,
    timeline: true,
    externalTools: true,
  }
  models: HarnessModel[] = [{ id: 'fake-model', reasoningEfforts: [{ id: 'low' }, { id: 'high' }] }]
  defaultModel = 'fake-model'
  modes: HarnessMode[] = []
  controls: HarnessConfigControl[] = []
  commandList: HarnessCommand[] = []
  skillList: HarnessSkill[] = []
  omitSessionMethods: string[] = []
  describeConfigHook: ((session: FakeSession) => HarnessConfigState) | undefined
  describeCatalogHook: ((session: FakeSession) => HarnessSessionInfo['catalog']) | undefined
  behavior: FakeBehavior | undefined
  readonly launches: HarnessLaunch[] = []
  readonly sessions: FakeSession[] = []
  readonly persistenceReads: (HarnessPersistence | undefined)[] = []
  readonly configureCalls: HarnessConfigChanges[] = []
  readonly listSessionsRequests: HarnessListSessionsRequest[] = []
  readonly historyRequests: HarnessPersistence[] = []
  readonly archiveCalls: HarnessPersistence[] = []
  readonly unarchiveCalls: HarnessPersistence[] = []
  listSessionsImpl: ((request: HarnessListSessionsRequest) => Promise<readonly HarnessSessionSummary[]>) | undefined
  describeCatalogImpl: ((request: HarnessCatalogRequest, signal: AbortSignal) => Promise<HarnessCatalogInfo>) | undefined
  readHistoryImpl: ((persistence: HarnessPersistence) => Promise<readonly HarnessHistoryMessage[]>) | undefined
  archiveImpl: ((persistence: HarnessPersistence) => Promise<void>) | undefined
  unarchiveImpl: ((persistence: HarnessPersistence) => Promise<void>) | undefined
  listSessions?: (request: HarnessListSessionsRequest) => Promise<readonly HarnessSessionSummary[]>
  readonly catalogRequests: HarnessCatalogRequest[] = []
  readonly catalogSignals: AbortSignal[] = []
  describeCatalog?: (request: HarnessCatalogRequest, signal: AbortSignal) => Promise<HarnessCatalogInfo>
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

  async status(): Promise<HarnessStatus> { return this.statusValue }

  async describe(): Promise<HarnessAdapterInfo> {
    this.syncOptionalMethods()
    return {
      protocolVersion: this.protocolVersion,
      displayName: 'Fake',
      capabilities: this.capabilities,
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
      return () => { this.routes.delete(route.path) }
    },
  }
}

export function defaultWorkspaceRegistry(): WorkspaceRegistryLike {
  const workspaces: {
    id: string
    path: string
    title: string
    sessionIds: SessionId[]
    attachSession: (sessionId: SessionId) => Promise<void>
  }[] = []
  const archived = new Set<SessionId>()
  let next = 0
  const createWorkspace = (path: string) => {
    const workspace = {
      id: 'workspace-test-' + String(++next),
      path,
      title: path,
      sessionIds: [] as SessionId[],
      attachSession: async (sessionId: SessionId) => {
        if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.push(sessionId)
      },
    }
    return workspace
  }
  return {
    get archivedSessionIds() { return [...archived] },
    archiveSession: async (sessionId) => { archived.add(sessionId) },
    unarchiveSession: async (sessionId) => { archived.delete(sessionId) },
    list: () => workspaces,
    resolveByPath: async path => workspaces.find(workspace => workspace.path === path),
    create: async path => {
      const workspace = createWorkspace(path)
      workspaces.push(workspace)
      return workspace
    },
  }
}

export async function mount(root: string, adapter?: FakeAdapter, options: MountOptions = {}): Promise<{ ctx: HostTestContext; adapter: FakeAdapter | undefined }> {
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
    ctx.provide(serviceName, { language: 'typescript', isolation: 'stub', programFormat: 'function-body' })
    await ctx.plugin(PtcToolRegistry)
  } else await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(AgentLoop)
  if (options.connection !== undefined) ctx.provide('connection', options.connection)
  ctx.provide('workspaceRegistry', options.workspaceRegistry ?? defaultWorkspaceRegistry())
  if (options.prepare !== undefined) await options.prepare(ctx)
  await ctx.plugin(AgentHubPlugin, { path: join(root, 'agent-hub.sqlite') })
  if (!isHostTestContext(ctx)) throw new Error('Agent Hub service was not mounted')
  if (adapter !== undefined) await ctx.agentHub.registerAdapter(adapter)
  return { ctx, adapter }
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

export async function startHangingNativeAgent(ctx: Context, root: string, sessionId: SessionId): Promise<{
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
  handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hold' }], source: { kind: 'user' } }))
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
    data.append([{
      seq: SessionSeq(seq++),
      time: Date.now(),
      type: 'session/title',
      data: { title, messageSeqs: [], source: { kind: 'user' } },
    }])
  }
  const time = Date.now()
  data.append([
    { seq: SessionSeq(seq++), time, type: 'turn/start', data: { turn: 1 } },
    { seq: SessionSeq(seq++), time, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  await data.flush()
  await ctx.sessionPersistence.flush()
  await data.close()
  return sessionId
}

export function registerEchoTool(ctx: Context): void {
  ctx.tools.register(defineTool({
    name: 'echo_value',
    description: 'Echo a value.',
    parameters: { value: { type: 'string', required: true, description: 'Value.' } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args) { return args.value },
  }))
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
  return input.type === 'message' ? input.messages.flatMap(message => [...message.content]) : input.attachments
}

export function inputText(input: HarnessInput): string {
  return messageContent(input).map(block => textOf(block) ?? '').join('')
}

export async function allowedNext(): Promise<string> {
  return 'allowed'
}

export function completeTurn(
  session: FakeSession,
  context: HarnessSendContext,
  text?: string,
  reason: HarnessTurnEndReason = 'completed',
): void {
  const turn = session.turn(context.turnId)
  if (text !== undefined) turn.assistant([{ type: 'text', text }])
  turn.end(reason)
}

export function eventText(event: SessionEvent): string | undefined {
  if (event.type === 'assistant/message') {
    return event.data.message.content.map(block => textOf(block) ?? '').join('')
  }
  if (event.type === 'user/message') return event.data.content.map(block => textOf(block) ?? '').join('')
  return undefined
}

export function askActivity(ctx: Context, sessionId: SessionId): Promise<readonly SessionActivity[]> {
  return ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
}

export function recordEvents(ctx: Context): SessionEvent[] {
  const events: SessionEvent[] = []
  ctx.on('session/event', (_session, event) => { events.push(event) })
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
  return events.flatMap(event => {
    const record = pluginRecordOf(event)
    if (record?.type !== TIMELINE_RECORD) return []
    const data = timelineRecordSchema.parse(record.data)
    return [{ seq: event.seq, time: event.time, record: data }]
  })
}

export async function storedEvents(ctx: Context, sessionId: string): Promise<readonly SessionEvent[]> {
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
    return error.cause === undefined ? error.message : error.message + ' | ' + errorChain(error.cause)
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
  return new Promise(resolve => setImmediate(resolve))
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


export { AgentLoop, AgentRegistry, ApprovalService, CommandRuntime, Context, DSH_SHARED_SKILL_NAME, DatabaseSync, HARNESS_MCP_SERVER_NAME, HARNESS_MCP_TOOL_PREFIX, HARNESS_PROTOCOL_VERSION, HUB_ACTION_PATH, HUB_EVENTS_PATH, HUB_STATE_PATH, JsonlSessionPersistence, LlmRuntime, LocalAttachmentStore, NativeToolRegistry, PersistedSessionDataService, PtcToolRegistry, SessionProjectionRegistry, SessionSeq, SessionStore, SystemPrompt, TOOL_CLAIM_TIMEOUT_MS, ToolRuntime, UserQuestionService, access, brandString, checkoutRecordSchema, createUserMessage, defineTool, expandAssistantStream, harnessMcpToolName, hubActionSchema, hubAdapterViewSchema, hubCheckoutSessionCreatedSchema, hubStateSchema, join, mkdir, mkdtemp, negotiateCapabilities, pluginRecordOf, readFile, rm, timelineRecordSchema, tmpdir, validateInput }
export type { AskUserQuestionRequest, AttachmentId, ContentBlock, HarnessAdapter, HarnessAdapterInfo, HarnessCapabilityRequest, HarnessCatalogInfo, HarnessCatalogRequest, HarnessCommand, HarnessConfigChanges, HarnessConfigControl, HarnessConfigState, HarnessEvent, HarnessHistoryMessage, HarnessInput, HarnessInputMode, HarnessInteractionResponse, HarnessLaunch, HarnessListSessionsRequest, HarnessMode, HarnessModel, HarnessPersistence, HarnessSendContext, HarnessSession, HarnessSessionInfo, HarnessSessionSummary, HarnessSkill, HarnessStatus, HarnessToolResult, HarnessTurnEndReason, ReasoningEffortId, RouteRegistration, SessionActivity, SessionEvent, SessionHeaderMeta, SessionId, AdapterCustomTimelineEntry, TimelineRecord, ExternalToolCall, ExternalToolResult, ToolCallId, UserMessage, WorkspaceRegistryLike }
