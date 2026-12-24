/** Hub 会话查询与操作：列表、详情、活动、配置、消息和模型选择。 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionId, type UserMessage } from '@deepseek-ai/dsh-session'
import type { AdapterRegistry } from './adapter-registry.ts'
import type { HubAgent, HubRuntimeChangeRequest } from './agent.ts'
import type { SessionGroupManager } from './session-group.ts'
import {
  type HarnessCatalogInfo,
  type HarnessCatalogRequest,
  type HarnessConfigChanges,
  type HarnessConfigState,
  type HarnessSessionInfo,
} from '../shared/contract.ts'
import type { SessionRuntime } from '../shared/schema/session-runtime.ts'
import type { WorkspaceRegistryLike } from './ambient.ts'
import type { LiveAgentPublisher } from './live-agent-publisher.ts'
import { validateCatalogInfo } from './models.ts'
import type { HubRelations } from './relations.ts'
import type { HubLiveAgentSummary, HubSessionState } from '../shared/schema/hub.ts'
import { sessionRuntimeOfRecord } from './session-runtime.ts'
import { readHubSession } from './session-read.ts'
import { sessionDirectoryFrom } from './session-directory.ts'
import {
  configView,
  hubLiveAgentSummaryOf,
  normalizeTitleOption,
  recordedSelection,
  requireMessage,
  type ConfigureHubAgentOptions,
  type QueryHubActivityOptions,
  type SendHubMessageOptions,
} from './session-lifecycle-support.ts'
import {
  applyNativeSessionTitle,
  nativeSelectionFromEvents,
  permissionPresetFromEvents,
  permissionPresetServiceOf,
  resolveNativeAgent,
  resolveNativeModelSelection,
} from './native-session.ts'
import {
  DEFAULT_ACTIVITY_LIMIT,
  MAX_ACTIVITY_LIMIT,
  isAgentStatus,
  lastEventTime,
  normalizeLimit,
  projectActivity,
  selectActivity,
  titleOfEvents,
  type ActivityEntry,
  type HubActiveTurnBehavior,
  type HubSendMessageResult,
} from './tool-views.ts'

export class HubSessionNotFoundError extends Error {}

export interface SessionOperationsDeps {
  readonly ctx: Context
  readonly adapters: AdapterRegistry
  readonly relations: HubRelations
  readonly publisher: LiveAgentPublisher
  readonly groups: SessionGroupManager
  readonly resume: (sessionId: SessionId, signal?: AbortSignal) => Promise<void>
}

export interface AgentSnapshot {
  readonly sessionId: string
  /** title 为 null 表示会话尚无标题。 */
  readonly title: string | null
  readonly adapterId: string | null
  readonly status: 'running' | 'idle' | 'cold'
  readonly parentSessionId: string | null
  readonly workspaceId: string | null
  readonly cwd: string
  /** model 为 null 表示原生会话尚未记录模型选择。 */
  readonly model: string | null
  /** createdBy 为 null 表示非其他会话派生创建。 */
  readonly createdBy: string | null
  readonly createdAt: number
  readonly updatedAt: number
  readonly archived: boolean
}

export interface DshSessionConfigSnapshot {
  /** model 为 null 表示尚未记录模型选择。 */
  readonly model: string | null
  /** reasoningEffort 为 null 表示未启用推理强度。 */
  readonly reasoningEffort: string | null
  /** DSH 权限预设名；null 表示未记录权限预设。 */
  readonly mode: string | null
}

interface SessionSnapshotBase {
  readonly sessionId: string
  /** title 为 null 表示会话尚无标题。 */
  readonly title: string | null
  readonly parentSessionId: string | null
  readonly workspaceId: string | null
  readonly cwd: string
  readonly status: 'running' | 'idle' | 'cold'
  readonly archived: boolean
  /** createdBy 为 null 表示非其他会话派生创建。 */
  readonly createdBy: string | null
  readonly createdAt: number
  readonly updatedAt: number
}

export interface AdapterSessionSnapshot extends SessionSnapshotBase {
  readonly runtime: 'adapter'
  readonly adapterId: string
  readonly config: HarnessConfigState
}

export interface DshSessionSnapshot extends SessionSnapshotBase {
  readonly runtime: 'dsh'
  readonly adapterId: null
  readonly config: DshSessionConfigSnapshot
}

export type SessionSnapshot = AdapterSessionSnapshot | DshSessionSnapshot

export interface AgentListFilter {
  readonly statuses?: readonly AgentSnapshot['status'][]
  readonly adapterId?: string
  /** 省略不过滤，null 仅 Workspace 级，字符串仅直接子级。 */
  readonly parentSessionId?: string | null
  readonly includeArchived?: boolean
}

export interface HubWorkspaceSummary {
  readonly workspaceId: string
  readonly title: string
  readonly defaultEnvironmentId: string
}

export class SessionOperations {
  constructor(private readonly deps: SessionOperationsDeps) {}

  private get ctx(): Context {
    return this.deps.ctx
  }

  private registry(): WorkspaceRegistryLike | undefined {
    return this.ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
  }

  private archivedIds(): Set<string> {
    return new Set((this.registry()?.archivedSessionIds ?? []).map(String))
  }

  private isArchived(sessionId: string): boolean {
    return this.archivedIds().has(sessionId)
  }

  private async runtimeOf(sessionId: string): Promise<SessionRuntime | undefined> {
    const record = this.deps.relations.adapterSession(sessionId)
    if (record !== undefined) return sessionRuntimeOfRecord(record)
    const id = brandString<SessionId>(sessionId)
    if (this.ctx.agents.get(id) !== undefined) return { kind: 'dsh' }
    return (await this.ctx.sessionPersistence.stat(id)) === undefined ? undefined : { kind: 'dsh' }
  }

  private assertNotAdapterDraft(sessionId: string): void {
    const draft = this.deps.groups.draftSession(sessionId)
    if (draft?.runtime.kind === 'adapter') {
      throw new Error(
        'session "' +
          sessionId +
          '" is an uncommitted adapter draft; send it through the draft composer instead',
      )
    }
  }

  listAgents(): HubLiveAgentSummary[] {
    return this.publisherLiveAgents().map(({ hub, createdBy }) =>
      hubLiveAgentSummaryOf(
        hub,
        this.deps.relations,
        createdBy,
        this.deps.groups.inheritedWorkspaceIdOf(String(hub.id)),
      ),
    )
  }

  private publisherLiveAgents(): { hub: HubAgent; createdBy: string | undefined }[] {
    const entries: { hub: HubAgent; createdBy: string | undefined }[] = []
    for (const sessionId of this.deps.publisher.liveSessionIds()) {
      const hub = this.deps.publisher.hubAgent(sessionId)
      if (hub === undefined) continue
      entries.push({
        hub,
        createdBy: this.deps.relations.birthOf(String(hub.id))?.creatorSessionId,
      })
    }
    return entries
  }

  private candidateSessionIds(): string[] {
    const ids = new Set<string>()
    for (const workspace of this.registry()?.list() ?? []) {
      for (const id of workspace.sessionIds) ids.add(id)
    }
    for (const member of this.deps.relations.listSessionGroupMembers()) {
      ids.add(member.sessionId)
      ids.add(member.parentSessionId)
    }
    for (const adapter of this.deps.relations.listAdapterSessions()) ids.add(adapter.sessionId)
    for (const id of this.deps.publisher.liveSessionIds()) ids.add(String(id))
    return [...ids].toSorted()
  }

  async listAgentSnapshots(options: AgentListFilter = {}): Promise<readonly AgentSnapshot[]> {
    const statusFilter =
      options.statuses === undefined || options.statuses.length === 0
        ? undefined
        : new Set(options.statuses)
    for (const status of statusFilter ?? []) {
      if (!isAgentStatus(status))
        throw new TypeError('invalid agent status ' + JSON.stringify(status))
    }
    const includeArchived = options.includeArchived === true
    const archivedIds = this.archivedIds()
    const snapshots: AgentSnapshot[] = []
    for (const sessionId of this.candidateSessionIds()) {
      const archived = archivedIds.has(sessionId)
      if (!includeArchived && archived) continue
      const parentSessionId = this.deps.relations.sessionGroupParentOf(sessionId) ?? null
      if (options.parentSessionId !== undefined && parentSessionId !== options.parentSessionId) {
        continue
      }
      const record = this.deps.relations.adapterSession(sessionId)
      const runtime: SessionRuntime =
        record === undefined ? { kind: 'dsh' } : sessionRuntimeOfRecord(record)
      if (
        options.adapterId !== undefined &&
        (runtime.kind !== 'adapter' || runtime.adapterId !== options.adapterId)
      ) {
        continue
      }
      const id = brandString<SessionId>(sessionId)
      const hub = runtime.kind === 'adapter' ? this.deps.publisher.hubAgent(id) : undefined
      const agent = runtime.kind === 'dsh' ? this.ctx.agents.get(id) : hub
      let snapshot: AgentSnapshot | undefined
      if (agent !== undefined) {
        const events = agent.session.snapshotEvents()
        const header = agent.session.header
        if (header.origin === 'subagent' || header.origin === 'side') continue
        const cwd =
          runtime.kind === 'adapter'
            ? (hub?.currentWorkingDirectory() ?? header.cwd ?? '')
            : (sessionDirectoryFrom(
                this.ctx.get('workingDirectory'),
                header,
                events,
                agent.session,
              ) ??
              header.cwd ??
              '')
        snapshot = {
          sessionId,
          title: titleOfEvents(events),
          adapterId: runtime.kind === 'adapter' ? runtime.adapterId : null,
          status: agent.status,
          parentSessionId,
          workspaceId: this.deps.groups.inheritedWorkspaceIdOf(sessionId),
          cwd,
          model: agent.model.current()?.model ?? null,
          createdBy: this.deps.relations.birthOf(sessionId)?.creatorSessionId ?? null,
          createdAt: header.createdAt,
          updatedAt: lastEventTime(events) ?? header.createdAt,
          archived,
        }
      } else {
        if (statusFilter !== undefined && !statusFilter.has('cold')) continue
        snapshot = await this.storedAgentSnapshot(sessionId, runtime, parentSessionId, archived)
        if (snapshot === undefined) continue
      }
      if (statusFilter !== undefined && !statusFilter.has(snapshot.status)) continue
      snapshots.push(snapshot)
    }
    return snapshots
  }

  /** 列出全部 Workspace（含空 Workspace）。 */
  listWorkspaces(): readonly HubWorkspaceSummary[] {
    const registry = this.registry()
    if (registry === undefined) return []
    return registry.list().map((workspace) => ({
      workspaceId: workspace.id,
      title: workspace.title,
      defaultEnvironmentId: String(workspace.defaultEnvironmentId),
    }))
  }

  private async storedAgentSnapshot(
    sessionId: string,
    runtime: SessionRuntime,
    parentSessionId: string | null,
    archived: boolean,
  ): Promise<AgentSnapshot | undefined> {
    const id = brandString<SessionId>(sessionId)
    let header: Awaited<ReturnType<typeof readHubSession>>['header']
    let events: Awaited<ReturnType<typeof readHubSession>>['events']
    try {
      const read = await readHubSession(this.ctx, id)
      header = read.header
      events = read.events
    } catch (error: unknown) {
      this.ctx.logger.warn(
        'agentHub: failed to read stored session ' +
          sessionId +
          ': ' +
          (error instanceof Error ? error.message : String(error)),
      )
      return undefined
    }
    if (header.origin === 'subagent' || header.origin === 'side') return undefined
    const selection =
      runtime.kind === 'dsh' ? nativeSelectionFromEvents(events) : recordedSelection(events)
    const workspaceId = this.deps.groups.inheritedWorkspaceIdOf(sessionId)
    const workspace = this.registry()
      ?.list()
      .find((candidate) => candidate.id === workspaceId)
    const cwd =
      sessionDirectoryFrom(this.ctx.get('workingDirectory'), header, events) ??
      header.cwd ??
      (workspace === undefined || this.registry() === undefined
        ? ''
        : this.registry()!.environments.mainDirectory(workspace.defaultEnvironmentId))
    return {
      sessionId,
      title: titleOfEvents(events),
      adapterId: runtime.kind === 'adapter' ? runtime.adapterId : null,
      status: 'cold',
      parentSessionId,
      workspaceId,
      cwd,
      model: selection?.model ?? null,
      createdBy: this.deps.relations.birthOf(sessionId)?.creatorSessionId ?? null,
      createdAt: header.createdAt,
      updatedAt: lastEventTime(events) ?? header.createdAt,
      archived,
    }
  }

  async getSessionDetails(sessionId: string): Promise<SessionSnapshot> {
    const record = this.deps.relations.adapterSession(sessionId)
    if (record === undefined) {
      return await this.nativeSessionDetails(sessionId)
    }
    const runtime = sessionRuntimeOfRecord(record)
    if (runtime.kind !== 'adapter') throw new Error('stored session is not an adapter session')
    const id = brandString<SessionId>(sessionId)
    const live = this.deps.publisher.hubAgent(id)
    const snapshot = readHubSession(this.ctx, id)
    const adapterId = runtime.adapterId
    const status: SessionSnapshot['status'] = live === undefined ? 'cold' : live.status
    const liveSelection = live?.model.current()
    const liveCwd = live?.currentWorkingDirectory()
    const adapterConfig = this.deps.relations.adapterConfigOf(sessionId)
    const archived = this.isArchived(sessionId)
    const createdBy = this.deps.relations.birthOf(sessionId)?.creatorSessionId
    const stored = await snapshot
    const events = stored.events
    const header = stored.header
    const selection = recordedSelection(events) ?? liveSelection
    if (selection === undefined) throw new Error('session has no recorded model selection')
    const title = titleOfEvents(events)
    const cwd =
      liveCwd ??
      sessionDirectoryFrom(this.ctx.get('workingDirectory'), header, events) ??
      header.cwd ??
      ''
    return {
      runtime: 'adapter',
      sessionId,
      title,
      adapterId,
      parentSessionId: this.deps.relations.sessionGroupParentOf(sessionId) ?? null,
      workspaceId: this.deps.groups.inheritedWorkspaceIdOf(sessionId),
      cwd,
      status,
      archived,
      createdBy: createdBy ?? null,
      createdAt: header.createdAt,
      updatedAt: lastEventTime(events) ?? header.createdAt,
      config: configView(adapterConfig, selection),
    }
  }

  private async nativeSessionDetails(sessionId: string): Promise<SessionSnapshot> {
    const id = brandString<SessionId>(sessionId)
    const liveAgent = this.ctx.agents.get(id)
    const liveSession = this.ctx.sessions.get(id)
    const liveSessionForRead = liveSession ?? liveAgent?.session
    const workingDirectory = this.ctx.get('workingDirectory')
    const snapshot = readHubSession(this.ctx, id)
    const status: SessionSnapshot['status'] = liveAgent === undefined ? 'cold' : liveAgent.status
    const liveSelection = liveAgent?.model.current()
    const presets = permissionPresetServiceOf(this.ctx)
    const liveMode =
      liveSessionForRead !== undefined && presets !== undefined
        ? presets.current(liveSessionForRead)
        : undefined
    const liveCwd =
      liveSessionForRead !== undefined && workingDirectory !== undefined
        ? workingDirectory.get(liveSessionForRead)
        : undefined
    const archived = this.isArchived(sessionId)
    const createdBy = this.deps.relations.birthOf(sessionId)?.creatorSessionId
    const stored = await snapshot
    const events = stored.events
    const header = stored.header
    const selection = liveSelection ?? nativeSelectionFromEvents(events)
    const mode =
      liveSessionForRead !== undefined && presets !== undefined
        ? liveMode
        : permissionPresetFromEvents(events)
    const title = titleOfEvents(events)
    const workspaceId = this.deps.groups.inheritedWorkspaceIdOf(sessionId)
    const workspace = this.registry()
      ?.list()
      .find((candidate) => candidate.id === workspaceId)
    const cwd =
      liveCwd ??
      sessionDirectoryFrom(workingDirectory, header, events, liveSessionForRead) ??
      header.cwd ??
      (workspace === undefined || this.registry() === undefined
        ? ''
        : this.registry()!.environments.mainDirectory(workspace.defaultEnvironmentId))
    return {
      runtime: 'dsh',
      sessionId,
      title,
      adapterId: null,
      parentSessionId: this.deps.relations.sessionGroupParentOf(sessionId) ?? null,
      workspaceId,
      cwd,
      status,
      archived,
      createdBy: createdBy ?? null,
      createdAt: header.createdAt,
      updatedAt: lastEventTime(events) ?? header.createdAt,
      config: {
        model: selection?.model ?? null,
        reasoningEffort: selection?.reasoningEffort ?? null,
        mode: mode ?? null,
      },
    }
  }

  async getSessionActivity(
    sessionId: string,
    options: QueryHubActivityOptions = {},
  ): Promise<{ readonly sessionId: string; readonly entries: readonly ActivityEntry[] }> {
    const limit = normalizeLimit(options.limit, DEFAULT_ACTIVITY_LIMIT, MAX_ACTIVITY_LIMIT)
    let beforeSeq: number | undefined
    if (options.beforeSeq !== undefined) {
      if (!Number.isSafeInteger(options.beforeSeq) || options.beforeSeq < 0) {
        throw new TypeError('beforeSeq must be a non-negative integer')
      }
      beforeSeq = options.beforeSeq
    }
    const id = brandString<SessionId>(sessionId)
    const { events } = await readHubSession(this.ctx, id)
    const entries = selectActivity(projectActivity(events), {
      limit,
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
    })
    return { sessionId, entries }
  }

  private async setSessionTitle(sessionId: string, title: string): Promise<void> {
    const id = brandString<SessionId>(sessionId)
    const live = this.deps.publisher.hubAgent(id)
    if (live !== undefined) {
      live.session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
      await this.ctx.sessions.flush(live.session)
      return
    }
    const data = await this.ctx.sessionData.open(id, { mode: 'write' })
    try {
      data.append([
        {
          seq: SessionSeq(Number(data.seq)),
          time: Date.now(),
          type: 'session/title',
          data: { title, messageSeqs: [], source: { kind: 'user' } },
        },
      ])
      await data.flush()
    } finally {
      await data.close()
    }
  }

  private async applyRuntimeChanges(
    hub: HubAgent,
    request: HubRuntimeChangeRequest,
  ): Promise<HarnessSessionInfo> {
    const entry = this.deps.adapters.entry(hub.adapterId)
    if (entry === undefined)
      throw new Error('unknown harness adapter ' + JSON.stringify(hub.adapterId))
    return await hub.applyRuntimeChanges(request)
  }

  /** 工具入口：支持自动唤醒冷会话并可选修改标题。 */
  async configureSession(options: ConfigureHubAgentOptions): Promise<SessionSnapshot> {
    const { sessionId } = options
    this.assertNotAdapterDraft(sessionId)
    const runtime = await this.runtimeOf(sessionId)
    if (runtime === undefined) throw new Error('session does not exist: ' + sessionId)
    const id = brandString<SessionId>(sessionId)
    const title = normalizeTitleOption(options.title)
    if (runtime.kind === 'dsh') {
      return await this.configureNativeSession(options, title)
    }
    const hasModelChange = options.model !== undefined || options.reasoningEffort !== undefined
    const hasConfigureChange = options.mode !== undefined || options.providerOptions !== undefined
    if (title === undefined && !hasModelChange && !hasConfigureChange) {
      return await this.getSessionDetails(sessionId)
    }
    if (this.isArchived(sessionId)) {
      throw new Error(
        'session "' + sessionId + '" is archived; unarchive it before modifying its configuration',
      )
    }
    if (title !== undefined && !hasModelChange && !hasConfigureChange) {
      await this.setSessionTitle(sessionId, title)
      this.ctx.emit('agent-hub/agents-changed', sessionId)
      return await this.getSessionDetails(sessionId)
    }
    let hub = this.deps.publisher.hubAgent(id)
    if (hub === undefined) {
      await this.deps.resume(id)
      hub = this.deps.publisher.hubAgent(id)
      if (hub === undefined) throw new Error('failed to resume Agent Hub Session ' + sessionId)
    }
    const modelChange = hasModelChange
      ? {
          ...(options.model === undefined ? {} : { model: options.model }),
          ...(options.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: options.reasoningEffort }),
        }
      : undefined
    const configChanges = hasConfigureChange
      ? {
          ...(options.mode === undefined ? {} : { mode: options.mode }),
          ...(options.providerOptions === undefined
            ? {}
            : { providerOptions: options.providerOptions }),
        }
      : undefined
    await this.applyRuntimeChanges(hub, {
      ...(modelChange === undefined ? {} : { modelChange }),
      ...(configChanges === undefined ? {} : { configChanges }),
    })
    if (title !== undefined) await this.setSessionTitle(sessionId, title)
    this.ctx.emit('agent-hub/agents-changed', sessionId)
    return await this.getSessionDetails(sessionId)
  }

  private async configureNativeSession(
    options: ConfigureHubAgentOptions,
    title: string | undefined,
  ): Promise<SessionSnapshot> {
    const { sessionId } = options
    if (options.providerOptions !== undefined) {
      throw new TypeError('providerOptions is only supported for harness adapter sessions')
    }
    const hasModelChange = options.model !== undefined || options.reasoningEffort !== undefined
    const hasModeChange = options.mode !== undefined
    if (!hasModelChange && !hasModeChange && title === undefined) {
      return await this.getSessionDetails(sessionId)
    }
    if (this.isArchived(sessionId)) {
      throw new Error(
        'session "' + sessionId + '" is archived; unarchive it before modifying its configuration',
      )
    }
    const presets = options.mode === undefined ? undefined : permissionPresetServiceOf(this.ctx)
    if (options.mode !== undefined) {
      if (presets === undefined) {
        throw new Error(
          'permission preset service is unavailable; cannot change native session mode',
        )
      }
      presets.resolve(options.mode)
    }
    const { agent } = await resolveNativeAgent(this.ctx, brandString<SessionId>(sessionId))
    let selection: ModelSelection | undefined
    if (hasModelChange) selection = await resolveNativeModelSelection(this.ctx, agent, options)
    if (selection !== undefined) agent.model.select(selection)
    if (options.mode !== undefined && presets !== undefined)
      presets.set(agent.session, options.mode)
    if (title !== undefined) applyNativeSessionTitle(this.ctx, agent.session, title)
    await this.ctx.sessions.flush(agent.session)
    this.ctx.emit('agent-hub/agents-changed', sessionId)
    return await this.getSessionDetails(sessionId)
  }

  private async sessionTitleById(sessionId: string): Promise<string | null> {
    const id = brandString<SessionId>(sessionId)
    try {
      const { events } = await readHubSession(this.ctx, id)
      return titleOfEvents(events)
    } catch {
      return null
    }
  }

  async sendAgentMessage(options: SendHubMessageOptions): Promise<HubSendMessageResult> {
    const text = requireMessage(options.text)
    if (options.senderSessionId.length === 0)
      throw new TypeError('senderSessionId must not be empty')
    if (options.senderSessionId === options.sessionId) {
      throw new Error('hub_send_message cannot send a message to the calling session')
    }
    this.assertNotAdapterDraft(options.sessionId)
    const runtime = await this.runtimeOf(options.sessionId)
    if (runtime === undefined) throw new Error('session does not exist: ' + options.sessionId)
    const id = brandString<SessionId>(options.sessionId)
    if (this.isArchived(options.sessionId)) {
      throw new Error(
        'session "' + options.sessionId + '" is archived; unarchive it before sending a message',
      )
    }
    const behavior = options.activeTurnBehavior ?? 'queue'
    if (behavior !== 'queue' && behavior !== 'steer' && behavior !== 'interrupt') {
      throw new TypeError('invalid activeTurnBehavior')
    }
    options.signal?.throwIfAborted()
    if (runtime.kind === 'dsh') {
      return await this.sendNativeAgentMessage(options, id, text, behavior)
    }
    let hub = this.deps.publisher.hubAgent(id)
    let resumed = false
    if (hub === undefined) {
      await this.deps.resume(id, options.signal)
      hub = this.deps.publisher.hubAgent(id)
      if (hub === undefined)
        throw new Error('failed to resume Agent Hub Session ' + options.sessionId)
      resumed = true
    }
    const message = await this.attributedMessage(options.senderSessionId, text)
    let disposition: HubSendMessageResult['disposition']
    const wasRunning = hub.status === 'running'
    if (behavior === 'steer' && wasRunning && hub.canSteer()) {
      hub.steer(message)
      disposition = 'steered'
    } else if (behavior === 'interrupt' && wasRunning) {
      hub.cancel({ kind: 'user' }, { keepInbox: true })
      hub.followup(message)
      disposition = 'interrupted'
    } else {
      hub.followup(message)
      disposition = wasRunning ? 'queued' : 'started'
    }
    return {
      messageId: String(message.id),
      disposition,
      status: hub.status === 'running' ? 'running' : 'idle',
      resumed,
    }
  }

  private async attributedMessage(senderSessionId: string, text: string): Promise<UserMessage> {
    const senderTitle = await this.sessionTitleById(senderSessionId)
    const senderId = brandString<SessionId>(senderSessionId)
    const attribution =
      'Session ' +
      senderSessionId +
      (senderTitle === null ? '' : ' (' + senderTitle + ')') +
      ' sent a message: '
    return createUserMessage({
      content: [
        { type: 'text', text: attribution },
        { type: 'text', text },
      ],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: senderId },
    })
  }

  private async sendNativeAgentMessage(
    options: SendHubMessageOptions,
    id: SessionId,
    text: string,
    behavior: HubActiveTurnBehavior,
  ): Promise<HubSendMessageResult> {
    const { agent, resumed } = await resolveNativeAgent(this.ctx, id, options.signal)
    const message = await this.attributedMessage(options.senderSessionId, text)
    const wasRunning = agent.status === 'running'
    let disposition: HubSendMessageResult['disposition']
    if (behavior === 'steer' && wasRunning) {
      agent.steer(message)
      disposition = 'steered'
    } else if (behavior === 'interrupt' && wasRunning) {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      agent.followup(message)
      disposition = 'interrupted'
    } else {
      agent.followup(message)
      disposition = wasRunning ? 'queued' : 'started'
    }
    return {
      messageId: String(message.id),
      disposition,
      status: agent.status === 'running' ? 'running' : 'idle',
      resumed,
    }
  }

  cancelAgent(sessionId: string): void {
    const id = brandString<SessionId>(sessionId)
    const hub = this.deps.publisher.hubAgent(id)
    if (hub !== undefined) {
      hub.cancel({ kind: 'user' })
      return
    }
    const agent = this.ctx.agents.get(id)
    if (agent === undefined) throw new Error('agent is not running: ' + sessionId)
    agent.cancel({ kind: 'user' }, { keepInbox: true })
  }

  async describeCatalog(
    options: import('./session-lifecycle-support.ts').DescribeHubCatalogOptions,
  ): Promise<HarnessCatalogInfo> {
    const entry = this.deps.adapters.require(options.adapterId)
    await this.deps.adapters.assertAvailable(entry)
    const target = await this.deps.groups.resolveCreationTarget(
      options.owner,
      options.callerSessionId,
    )
    options.signal?.throwIfAborted()
    const request: HarnessCatalogRequest = {
      cwd: target.cwd,
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: options.reasoningEffort }),
      config: options.config,
    }
    const info = await entry.adapter.describeCatalog(
      request,
      options.signal ?? new AbortController().signal,
    )
    options.signal?.throwIfAborted()
    return validateCatalogInfo(info, entry.info.capabilities)
  }

  private async configureLiveAgent(
    sessionId: string,
    changes: HarnessConfigChanges,
  ): Promise<{ readonly agent: HubAgent; readonly info: HarnessSessionInfo }> {
    const agent = this.deps.publisher.hubAgent(brandString<SessionId>(sessionId))
    if (agent === undefined) throw new Error('agent is not running: ' + sessionId)
    const info = await this.applyRuntimeChanges(agent, { configChanges: changes })
    this.ctx.emit('agent-hub/agents-changed', sessionId)
    return { agent, info }
  }

  /** Web 配置入口：只操作在线会话，返回当前配置。 */
  async configureAgent(
    sessionId: string,
    changes: HarnessConfigChanges,
  ): Promise<HarnessConfigState> {
    const { info } = await this.configureLiveAgent(sessionId, changes)
    return info.config
  }

  /** HTTP configure action 在同一份最新 info 上构造响应，不再次 refreshSessionInfo。 */
  async configureAgentState(
    sessionId: string,
    changes: HarnessConfigChanges,
  ): Promise<HubSessionState> {
    const { agent, info } = await this.configureLiveAgent(sessionId, changes)
    return this.liveSessionState(agent, info, sessionId)
  }

  /** 从 live Agent 与已知最新 HarnessSessionInfo 构造前端 adapter 会话状态。 */
  private liveSessionState(
    live: HubAgent,
    info: HarnessSessionInfo,
    sessionId: string,
  ): HubSessionState {
    const current = live.model.current()
    if (current === undefined) throw new Error('session has no recorded model selection')
    return {
      sessionId,
      adapterId: live.adapterId,
      parentSessionId: this.deps.relations.sessionGroupParentOf(sessionId) ?? null,
      workspaceId: this.deps.groups.inheritedWorkspaceIdOf(sessionId),
      status: live.status,
      selection: {
        model: current.model,
        reasoningEffort: current.reasoningEffort ?? null,
      },
      config: info.config,
      catalog: info.catalog,
      capabilities: live.harnessCapabilities,
      revertableMessageIds: this.revertableMessageIdsOf(sessionId),
    }
  }

  private revertableMessageIdsOf(sessionId: string): string[] {
    return this.deps.relations.listRevertPoints(sessionId).map((point) => point.messageId)
  }

  async getSessionState(sessionId: string): Promise<HubSessionState> {
    const id = brandString<SessionId>(sessionId)
    const live = this.deps.publisher.hubAgent(id)
    if (live !== undefined) {
      await live.flushRevertPoints()
      const info = await live.refreshSessionInfo()
      return this.liveSessionState(live, info, sessionId)
    }
    const record = this.deps.relations.adapterSession(sessionId)
    if (record === undefined)
      throw new HubSessionNotFoundError('session has no Agent Hub record: ' + sessionId)
    const runtime = sessionRuntimeOfRecord(record)
    if (runtime.kind !== 'adapter') {
      throw new HubSessionNotFoundError('session is not an Agent Hub adapter session: ' + sessionId)
    }
    const { events } = await readHubSession(this.ctx, id)
    const entry = this.deps.adapters.require(runtime.adapterId)
    const selection = recordedSelection(events)
    if (selection === undefined) throw new Error('session has no recorded model selection')
    return {
      sessionId,
      adapterId: runtime.adapterId,
      parentSessionId: this.deps.relations.sessionGroupParentOf(sessionId) ?? null,
      workspaceId: this.deps.groups.inheritedWorkspaceIdOf(sessionId),
      status: 'cold',
      selection: {
        model: selection.model,
        reasoningEffort: selection.reasoningEffort ?? null,
      },
      config: configView(this.deps.relations.adapterConfigOf(sessionId), selection),
      catalog: null,
      capabilities: entry.info.capabilities,
      revertableMessageIds: this.revertableMessageIdsOf(sessionId),
    }
  }

  /** Web 模型选择入口：只操作在线会话。 */
  async selectModel(
    sessionId: string,
    selection: { model: string; reasoningEffort?: string },
  ): Promise<HubSessionState> {
    const agent = this.deps.publisher.hubAgent(brandString<SessionId>(sessionId))
    if (agent === undefined) throw new Error('agent is not running: ' + sessionId)
    const info = await this.applyRuntimeChanges(agent, {
      modelChange: {
        model: selection.model,
        ...(selection.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: selection.reasoningEffort }),
      },
    })
    this.ctx.emit('agent-hub/agents-changed', sessionId)
    return this.liveSessionState(agent, info, sessionId)
  }
}
