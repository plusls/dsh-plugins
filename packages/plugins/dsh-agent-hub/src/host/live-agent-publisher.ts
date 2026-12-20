/** Hub live Agent 的发布、句柄登记与释放。 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionStartSource } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  type Session,
  type SessionEvent,
  type SessionId,
  type SessionHeaderMeta,
} from '@deepseek-ai/dsh-session'
import type { SessionData, SessionDataCreateOptions } from '@deepseek-ai/dsh-session-data'
import { HubAgent } from './agent.ts'
import type { AdapterRegistry } from './adapter-registry.ts'
import type { PresetServiceLike } from './ambient.ts'
import { harnessAttachments } from './attachments.ts'
import {
  harnessProviderId,
  type HarnessAdapter,
  type HarnessCreateOrigin,
  type HarnessLaunchOrigin,
  type HarnessPersistence,
  type HarnessToolCall,
  type HarnessToolServer,
} from '../shared/contract.ts'
import type { HubRelations } from './relations.ts'
import type { CheckoutManager } from './checkout-manager.ts'
import type { HubAgentSummary, HubSessionAdapter } from '../shared/schema/hub.ts'
import type { SessionOrigin } from '../shared/schema/storage.ts'
import { applyHarnessFullAccessPermission } from './session-permissions.ts'
import {
  configRecord,
  hubAgentSummaryOf,
  optionsFor,
  type HubHandle,
  type PublishCreatedInput,
  type PublishParams,
  recordedSelection,
} from './session-lifecycle-support.ts'

export interface LiveAgentPublisherDeps {
  readonly ctx: Context
  readonly adapters: AdapterRegistry
  readonly relations: HubRelations
  readonly checkouts: CheckoutManager
}

function storedSessionOrigin(
  origin: HarnessCreateOrigin,
  initialPersistence: HarnessPersistence | undefined,
): SessionOrigin {
  switch (origin.kind) {
    case 'create':
      return { kind: 'new' }
    case 'fork':
      return { kind: 'fork', parentSessionId: origin.parentSessionId }
    case 'revert':
      return { kind: 'revert', parentSessionId: origin.parentSessionId, token: origin.token }
    case 'import':
      if (initialPersistence === undefined) {
        throw new Error('import launch requires an adapter persistence handle')
      }
      return {
        kind: 'import',
        from: {
          adapter_import_protocol_version: initialPersistence.version,
          data: initialPersistence.data,
        },
      }
    default: {
      const exhaustive: never = origin
      throw new Error('unsupported launch origin: ' + JSON.stringify(exhaustive))
    }
  }
}

export class LiveAgentPublisher {
  private readonly live = new Map<SessionId, HubHandle>()
  private readonly liveAdapters = new Map<SessionId, HarnessAdapter>()

  constructor(private readonly deps: LiveAgentPublisherDeps) {}

  private get ctx(): Context {
    return this.deps.ctx
  }

  private presets(): PresetServiceLike | undefined {
    return this.ctx.get('agentPresets')
  }

  hubAgent(sessionId: SessionId): HubAgent | undefined {
    const live = this.ctx.agents.get(sessionId)
    return live instanceof HubAgent ? live : undefined
  }

  liveSessionIds(): readonly SessionId[] {
    return [...this.live.keys()]
  }

  handleOf(sessionId: SessionId): HubHandle | undefined {
    return this.live.get(sessionId)
  }

  private assertAdapterRegistered(adapter: HarnessAdapter): void {
    if (this.deps.adapters.entry(adapter.id)?.adapter !== adapter) {
      throw new Error('harness adapter ' + JSON.stringify(adapter.id) + ' was unregistered')
    }
  }

  /** 所有新建路径共用的发布参数拼装：默认生成 SessionData，已有 data 时直接使用。 */
  async publishCreated(input: PublishCreatedInput): Promise<HubHandle> {
    const { entry } = input
    const meta: SessionHeaderMeta = {
      cwd: input.cwd,
      ...(input.presetId === undefined ? {} : { agentPreset: input.presetId }),
    }
    const config = configRecord(input.config)
    return await this.publish({
      mode: 'create',
      sessionId: input.sessionId,
      adapter: entry.adapter,
      adapterInfo: entry.info,
      providerId: harnessProviderId(entry.adapter.id),
      binding: input.binding,
      ...(input.workingDirectory === undefined ? {} : { workingDirectory: input.workingDirectory }),
      ...(input.requestedSelection === undefined
        ? {}
        : { requestedSelection: input.requestedSelection }),
      ...(input.data === undefined ? { meta } : { data: input.data }),
      origin: input.origin,
      ...(config === undefined ? {} : { initialConfig: config }),
      initialLaunchConfig: input.config ?? { mode: null },
      ...(input.initialCatalog === undefined ? {} : { initialCatalog: input.initialCatalog }),
      ...(input.initialPersistence === undefined
        ? {}
        : { initialPersistence: input.initialPersistence }),
      ...(input.handshakePersistence === undefined
        ? {}
        : { handshakePersistence: input.handshakePersistence }),
      ...(input.beforeCommit === undefined ? {} : { beforeCommit: input.beforeCommit }),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.setup === undefined ? {} : { setup: input.setup }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
  }

  /** 记录出生关系，并在需要时发送首条用户消息。 */
  async completeStarted(
    hub: HubAgent,
    input: { readonly message?: string; readonly createdBy?: string | undefined },
  ): Promise<HubAgentSummary> {
    if (input.createdBy !== undefined)
      await this.deps.relations.recordBirth(input.createdBy, String(hub.id))
    if (input.message !== undefined) {
      hub.followup(
        createUserMessage({
          content: [{ type: 'text', text: input.message }],
          source: { kind: 'user' },
        }),
      )
    }
    return hubAgentSummaryOf(hub, this.deps.relations, input.createdBy)
  }

  async publish(params: PublishParams): Promise<HubHandle> {
    const { sessionId, adapter, adapterInfo, providerId } = params
    const binding =
      params.mode === 'create'
        ? params.binding
        : { kind: 'checkout' as const, checkoutId: params.checkoutId }
    const origin: HarnessLaunchOrigin =
      params.mode === 'create' ? params.origin : (params.launchOrigin ?? { kind: 'resume' })
    let data: SessionData | undefined = params.data
    let session: Session | undefined
    let agent: HubAgent | undefined
    let detachSession: (() => void) | undefined
    let detachAgent: (() => void) | undefined
    let disposePromise: Promise<void> | undefined
    const teardown = (): Promise<void> =>
      (disposePromise ??= (async () => {
        if (agent !== undefined && this.live.get(sessionId)?.agent === agent) {
          this.live.delete(sessionId)
          this.liveAdapters.delete(sessionId)
        }
        if (agent !== undefined) {
          agent.cancel({ kind: 'disposed' })
          await agent.whenIdle().catch(() => undefined)
        }
        try {
          await agent?.disposeInternal()
        } finally {
          await data?.close().catch(() => undefined)
          detachAgent?.()
          detachSession?.()
          this.ctx.emit('agent-hub/agents-changed', String(sessionId))
        }
      })())
    try {
      params.signal?.throwIfAborted()
      this.assertAdapterRegistered(adapter)
      const creationOptions: SessionDataCreateOptions =
        params.signal === undefined ? {} : { signal: params.signal }
      data =
        params.data ??
        (params.mode === 'create'
          ? await this.ctx.sessionData.create(sessionId, params.meta, creationOptions)
          : await this.ctx.sessionData.open(sessionId, {
              mode: 'write',
              ...(params.signal === undefined ? {} : { signal: params.signal }),
            }))
      let events: readonly SessionEvent[] = await data.readEvents()
      const recorded = recordedSelection(events)
      if (recorded !== undefined && recorded.provider !== providerId) {
        throw new Error('session model provider does not match the harness adapter')
      }
      if (params.mode === 'resume' && recorded === undefined) {
        throw new Error('stored Agent Hub session has no recorded model selection')
      }
      // 写权限事件到初始日志，早于 prepare/announce，自动权限默认监听器才能识别为创建方显式权限。
      events = applyHarnessFullAccessPermission(data, events)
      session = this.ctx.sessions.prepare(data, {
        mode: params.mode === 'create' ? 'create' : 'restore',
      })
      const tools: HarnessToolServer = {
        listTools: async () => {
          if (agent === undefined)
            throw new Error('harness tool call arrived before the agent was published')
          return await agent.listTools()
        },
        callTool: async (request: HarnessToolCall) => {
          if (agent === undefined)
            throw new Error('harness tool call arrived before the agent was published')
          return await agent.executeTool(request)
        },
      }
      const sessionOrigin =
        params.mode === 'create'
          ? storedSessionOrigin(params.origin, params.initialPersistence)
          : undefined
      agent = new HubAgent({
        loopCtx: this.ctx,
        session,
        options: optionsFor(providerId, params.baseOptions),
        adapter,
        adapterInfo,
        providerId,
        tools,
        attachments: harnessAttachments(this.ctx.attachments),
        initialEvents: events,
        origin,
        relations: this.deps.relations,
        binding,
        ensureCheckout: (pendingSessionId, pendingSession) =>
          this.deps.checkouts.completeDraftOnTurnStart(pendingSessionId, pendingSession),
        serializeCheckoutWrite: (task) => this.deps.checkouts.serializeCheckoutWrite(task),
        ...(sessionOrigin === undefined ? {} : { sessionOrigin }),
        ...(params.mode === 'create' && params.requestedSelection !== undefined
          ? { requestedSelection: params.requestedSelection }
          : {}),
        ...(params.mode === 'create' && params.initialConfig !== undefined
          ? { initialConfig: params.initialConfig }
          : {}),
        ...(params.mode === 'create' && params.initialLaunchConfig !== undefined
          ? { initialLaunchConfig: params.initialLaunchConfig }
          : {}),
        ...(params.mode === 'create' && params.initialCatalog !== undefined
          ? { initialCatalog: params.initialCatalog }
          : {}),
        ...(params.mode === 'create' && params.initialPersistence !== undefined
          ? { initialPersistence: params.initialPersistence }
          : {}),
        ...(params.mode === 'create' && params.handshakePersistence !== undefined
          ? { handshakePersistence: params.handshakePersistence }
          : {}),
        ...(params.mode === 'create' && params.beforeCommit !== undefined
          ? { beforeCommit: params.beforeCommit }
          : {}),
      })
      const hub = agent
      let setup = params.setup
      if (setup === undefined) {
        const presetId = data.header.agentPreset
        const presets = this.presets()
        if (presetId !== undefined && presets !== undefined) {
          setup = async (agentCtx) => {
            await presets.mount(agentCtx, presetId)
          }
        }
      }
      const source: SessionStartSource = params.mode === 'create' ? 'startup' : 'resume'
      await hub.runMaintenance(async () => {
        await data!.flush()
        detachSession = hub.ctx.sessions.enter(session!)
        hub.ctx.sessions.announce(session!)
        await hub.initializeSessionRecord()
        if (params.mode === 'create' && params.workingDirectory !== undefined) {
          await hub.syncWorkingDirectory(params.workingDirectory)
        }
        if (params.mode === 'create' && params.title !== undefined) {
          hub.session.append('session/title', {
            title: params.title,
            messageSeqs: [],
            source: { kind: 'user' },
          })
        }
        if (params.mode === 'resume') hub.inbox.restoreInterrupted()
        const commit = await setup?.(hub.ctx, hub)
        commit?.commit()
        this.assertAdapterRegistered(adapter)
        await hub.initializeHarness(params.signal)
        this.assertAdapterRegistered(adapter)
        // model/selection 与标题在握手期间写入；提交主记录前先刷新到日志。
        await this.ctx.sessions.flush(hub.session)
        if (params.mode === 'create' && binding.kind === 'checkout') {
          await hub.commitSessionRecord()
        }
        detachAgent = this.ctx.agents.enter(hub)
        await this.ctx.agents.announce(hub, source, params.signal)
      })
      this.assertAdapterRegistered(adapter)
      const handle: HubHandle = { agent: hub, dispose: teardown }
      this.live.set(sessionId, handle)
      this.liveAdapters.set(sessionId, adapter)
      if (binding.kind === 'checkout') {
        const checkoutRecord = this.deps.relations.checkout(binding.checkoutId)
        if (checkoutRecord !== undefined)
          await this.deps.checkouts.attachSessionToCheckout(checkoutRecord, sessionId)
      }
      this.ctx.emit('agent-hub/agents-changed', String(sessionId))
      return handle
    } catch (error: unknown) {
      await teardown().catch(() => undefined)
      if (params.mode === 'create' && binding.kind === 'checkout') {
        await this.deps.relations
          .deleteUncommittedSessionArtifacts(String(sessionId))
          .catch((cleanupError: unknown) => {
            this.ctx.logger.warn(
              'agentHub: failed to clear session state for ' +
                String(sessionId) +
                ': ' +
                (cleanupError instanceof Error ? cleanupError.message : String(cleanupError)),
            )
          })
      }
      throw error
    }
  }

  /** 尚未落 SQLite 的内存草稿 HubAgent 身份，供状态查询合并。 */
  listUnboundAdapterSessions(): HubSessionAdapter[] {
    return [...this.live.entries()].flatMap(([sessionId, handle]) =>
      handle.agent.isDraftSession()
        ? [
            {
              sessionId: String(sessionId),
              adapterType: handle.agent.adapterType,
              adapterId: handle.agent.adapterId,
            },
          ]
        : [],
    )
  }

  /** 注销 adapter：释放其名下 live Agent，保留 Session 数据供重新注册后恢复。 */
  async releaseAdapter(adapter: HarnessAdapter): Promise<void> {
    const targets = [...this.live.entries()]
      .filter(([sessionId]) => this.liveAdapters.get(sessionId) === adapter)
      .map(async ([, handle]) => {
        await handle.dispose()
      })
    const results = await Promise.allSettled(targets)
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    )
    if (failures.length > 0)
      throw new AggregateError(failures, 'failed to release agents for adapter ' + adapter.id)
  }

  async disposeAll(): Promise<void> {
    const handles = [...this.live.values()]
    this.live.clear()
    this.liveAdapters.clear()
    await Promise.all(
      handles.map(async (handle) => {
        try {
          await handle.dispose()
        } catch (error: unknown) {
          this.ctx.logger.warn(
            'agentHub: failed to dispose agent: ' +
              (error instanceof Error ? error.message : String(error)),
          )
        }
      }),
    )
  }
}
