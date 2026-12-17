/** 待建 Checkout 测试：内存待建、运行时切换、重启清理与首轮 worktree 重连。 */

import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { HubAgent } from '../src/host/agent.ts'
import type { WorkspaceRegistryLike } from '../src/host/ambient.ts'
import type { HarnessLaunch, HarnessSession } from '../src/shared/contract.ts'
import {
  brandString,
  cleanupRoots,
  completeTurn,
  eventText,
  FakeAdapter,
  hubTableRecords,
  inputText,
  lastTurnEnd,
  liveAgent,
  mount,
  pluginRecords,
  storedEvents,
  userMessage,
  waitFor,
  workspaceDir,
} from './support/hub-harness.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:worktree/created': {
      readonly path: string
      readonly branch: string
      readonly baseCommit: string
      readonly repositoryRoot: string
    }
  }
}

afterEach(cleanupRoots)

interface WorkspaceStub {
  readonly id: string
  readonly path: string
  readonly title: string
  readonly sessionIds: SessionId[]
  attachSession: (sessionId: SessionId) => Promise<void>
}

interface WorkspaceEnv {
  readonly registry: WorkspaceRegistryLike
  readonly workspace: WorkspaceStub
  readonly archived: Set<SessionId>
  readonly attached: string[]
}

function createWorkspaceEnv(project: string): WorkspaceEnv {
  const archived = new Set<SessionId>()
  const attached: string[] = []
  const workspace: WorkspaceStub = {
    id: 'workspace-project',
    path: project,
    title: 'Project',
    sessionIds: [],
    attachSession: async (sessionId) => {
      attached.push(String(sessionId))
      if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.push(sessionId)
    },
  }
  const registry: WorkspaceRegistryLike = {
    get archivedSessionIds() { return [...archived] },
    archiveSession: async (sessionId) => { archived.add(sessionId) },
    unarchiveSession: async (sessionId) => { archived.delete(sessionId) },
    list: () => [workspace],
    resolveByPath: async path => path === project ? workspace : undefined,
    create: async path => ({
      id: 'workspace-' + path,
      path,
      title: path,
      sessionIds: [],
      attachSession: async () => {},
    }),
  }
  return { registry, workspace, archived, attached }
}

function configureAdapter(adapter: FakeAdapter): void {
  adapter.capabilities = { ...adapter.capabilities, configure: true }
  adapter.models = [
    { id: 'fake-model', reasoningEfforts: [{ id: 'low' }, { id: 'high' }] },
    { id: 'other-model', reasoningEfforts: [{ id: 'low' }] },
  ]
  adapter.modes = [
    { id: 'default', name: 'Default' },
    { id: 'plan', name: 'Plan' },
  ]
  adapter.behavior = (session, _input, _mode, context) => { completeTurn(session, context, 'ok') }
}

class ResumeWritingAdapter extends FakeAdapter {
  override async openSession(launch: HarnessLaunch): Promise<HarnessSession> {
    const session = await super.openSession(launch)
    await launch.persistence.write({ version: 1, data: { native: 'shell', cwd: launch.cwd } })
    return session
  }
}

function provideTestServices(
  ctx: import('@deepseek-ai/cordis').Context,
  workspace: WorkspaceStub,
  handles: AgentHandle[],
  cwdBySession: Map<string, string>,
  project: string,
): {
  workingDirectory: {
    get: (session: Session) => string
    set: (agent: Agent, path: string) => Promise<string>
  }
} {
  ctx.provide('sessionController', {
    create: async (request: { sessionId?: SessionId; cwd?: string; workspaceId?: string }) => {
      const sessionId = request.sessionId ?? brandString<SessionId>('session-' + Math.random().toString(36).slice(2))
      const existing = ctx.agents.get(sessionId)
      if (existing !== undefined) return { sessionId: existing.session.header.id }
      const cwd = request.workspaceId === workspace.id ? workspace.path : request.cwd
      if (cwd === undefined) throw new Error('expected cwd or workspaceId')
      const handle = await ctx.agents.create({ sessionId, meta: { cwd } })
      handles.push(handle)
      cwdBySession.set(String(handle.agent.id), cwd)
      if (request.workspaceId === workspace.id) await workspace.attachSession(handle.agent.session.header.id)
      return { sessionId: handle.agent.session.header.id }
    },
  })
  const workingDirectory = {
    get: (session: Session): string => cwdBySession.get(String(session.header.id)) ?? session.header.cwd ?? project,
    set: async (agent: Agent, path: string): Promise<string> => {
      cwdBySession.set(String(agent.id), path)
      agent.session.append('workspace-root/change', { cwd: path })
      return path
    },
  }
  ctx.provide('workingDirectory', workingDirectory)
  return { workingDirectory }
}

async function disposeHarness(ctx: import('@deepseek-ai/cordis').Context, handles: AgentHandle[]): Promise<void> {
  for (const handle of handles) await handle.dispose().catch(() => undefined)
  await ctx.fiber.dispose()
}

describe('agent hub: 内存待建 Checkout 与外部 Harness', () => {
  it('migrates pending title and forge worktree request across pending runtime switches without SQLite writes', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapterA = new ResumeWritingAdapter('fake-a')
    configureAdapter(adapterA)
    const adapterB = new ResumeWritingAdapter('fake-b')
    configureAdapter(adapterB)
    const { ctx } = await mount(root, adapterA, {
      workspaceRegistry: env.registry,
      prepare: async prepareCtx => {
        provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project)
      },
    })
    await ctx.agentHub.registerAdapter(adapterB)
    try {
      const pending = await ctx.agentHub.beginPendingCheckout('workspace-project')
      await ctx.agentHub.finalizePendingCheckout(pending.sessionId, 'My pending title')
      const original = liveAgent(ctx, pending.sessionId)
      appendPluginRecord(original.session, 'plugin:client-ui-forge/worktree', {
        action: 'request',
        from: 'main',
        name: 'feature-x',
      })

      const switchedA = await ctx.agentHub.replaceBlankRuntime({
        sessionId: pending.sessionId,
        runtime: { kind: 'hub', adapterId: 'fake-a' },
      })
      expect(switchedA.sessionId).toMatch(/^hub-fake-a-/)
      expect(env.archived.has(brandString<SessionId>(pending.sessionId))).toBe(true)
      expect(env.attached).toContain(switchedA.sessionId)
      expect(adapterA.launches).toHaveLength(1)
      expect(adapterA.launches[0]?.cwd).toBe(project)
      const switchedAEvents = await storedEvents(ctx, switchedA.sessionId)
      expect(pluginRecords(switchedAEvents, 'plugin:client-ui-forge/worktree').map(record => record.data))
        .toEqual([{ action: 'request', from: 'main', name: 'feature-x' }])
      expect(hubTableRecords(root, 'checkouts').size).toBe(0)
      expect(hubTableRecords(root, 'sessions').size).toBe(0)
      expect(hubTableRecords(root, 'session_adapter_configs').size).toBe(0)
      expect(hubTableRecords(root, 'session_adapter_resume_handles').size).toBe(0)

      const initialState = await ctx.agentHub.getSessionState(switchedA.sessionId)
      expect(initialState).toMatchObject({ adapterId: 'fake-a', status: 'idle' })
      expect(initialState.checkoutId).toBeUndefined()
      expect(initialState.capabilities.configure).toBe(true)
      const selected = await ctx.agentHub.selectModel(switchedA.sessionId, {
        model: 'other-model',
        reasoningEffort: 'low',
      })
      expect(selected.selection).toEqual({ model: 'other-model', reasoningEffort: 'low' })
      expect(selected.checkoutId).toBeUndefined()
      const configured = await ctx.agentHub.configureAgent(switchedA.sessionId, { mode: 'plan' })
      expect(configured.mode).toBe('plan')
      expect((await ctx.agentHub.getSessionState(switchedA.sessionId)).config.mode).toBe('plan')
      expect(hubTableRecords(root, 'sessions').size).toBe(0)
      expect(await ctx.agentHub.beginPendingCheckout('workspace-project')).toEqual({ sessionId: switchedA.sessionId })

      let state = await ctx.agentHub.describe()
      expect(state.pendingCheckouts).toEqual([{
        sessionId: switchedA.sessionId,
        workspaceId: 'workspace-project',
        title: 'My pending title',
      }])
      expect(state.sessionAdapters).toContainEqual({
        sessionId: switchedA.sessionId,
        adapterType: 'fake',
        adapterId: 'fake-a',
      })
      expect(state.agents.some(agent => agent.sessionId === switchedA.sessionId)).toBe(false)

      const switchedB = await ctx.agentHub.replaceBlankRuntime({
        sessionId: switchedA.sessionId,
        runtime: { kind: 'hub', adapterId: 'fake-b' },
      })
      expect(switchedB.sessionId).toMatch(/^hub-fake-b-/)
      expect(env.archived.has(brandString<SessionId>(switchedA.sessionId))).toBe(true)
      expect(ctx.agents.get(brandString<SessionId>(switchedA.sessionId))).toBeUndefined()
      expect(adapterA.sessions[0]?.disposed).toBe(true)
      expect(env.attached).toContain(switchedB.sessionId)
      const switchedBEvents = await storedEvents(ctx, switchedB.sessionId)
      expect(pluginRecords(switchedBEvents, 'plugin:client-ui-forge/worktree').map(record => record.data))
        .toEqual([{ action: 'request', from: 'main', name: 'feature-x' }])
      state = await ctx.agentHub.describe()
      expect(state.pendingCheckouts).toEqual([{
        sessionId: switchedB.sessionId,
        workspaceId: 'workspace-project',
        title: 'My pending title',
      }])
      expect(state.sessionAdapters.find(entry => entry.sessionId === switchedB.sessionId)?.adapterId).toBe('fake-b')

      const switchedNative = await ctx.agentHub.replaceBlankRuntime({
        sessionId: switchedB.sessionId,
        runtime: { kind: 'native' },
      })
      expect(switchedNative.sessionId).toMatch(/^session-/)
      expect(env.archived.has(brandString<SessionId>(switchedB.sessionId))).toBe(true)
      expect(adapterB.sessions[0]?.disposed).toBe(true)
      const nativeEvents = await storedEvents(ctx, switchedNative.sessionId)
      expect(pluginRecords(nativeEvents, 'plugin:client-ui-forge/worktree').map(record => record.data))
        .toEqual([{ action: 'request', from: 'main', name: 'feature-x' }])
      state = await ctx.agentHub.describe()
      expect(state.pendingCheckouts).toEqual([{
        sessionId: switchedNative.sessionId,
        workspaceId: 'workspace-project',
        title: 'My pending title',
      }])
      expect(state.checkouts).toEqual([])
      expect(hubTableRecords(root, 'checkouts').size).toBe(0)
      expect(hubTableRecords(root, 'sessions').size).toBe(0)
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('archives stale unregistered blank hub sessions during bootstrap', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const staleId = brandString<SessionId>('hub-fake-stale')
    const { ctx } = await mount(root, undefined, {
      workspaceRegistry: env.registry,
      prepare: async prepareCtx => {
        provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project)
        const handle = await prepareCtx.agents.create({ sessionId: staleId, meta: { cwd: project } })
        handles.push(handle)
        cwdBySession.set(String(staleId), project)
        await env.workspace.attachSession(staleId)
        await prepareCtx.sessions.flush(handle.agent.session)
      },
    })
    try {
      expect(env.archived.has(staleId)).toBe(true)
      const first = await ctx.agentHub.beginPendingCheckout('workspace-project')
      expect(first.sessionId).not.toBe(String(staleId))
      expect(await ctx.agentHub.beginPendingCheckout('workspace-project')).toEqual(first)
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('archives a leftover pending hub shell after host restart', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const firstEnv = createWorkspaceEnv(project)
    const firstHandles: AgentHandle[] = []
    const firstCwd = new Map<string, string>()
    const firstAdapter = new FakeAdapter('fake-a')
    configureAdapter(firstAdapter)
    const first = await mount(root, firstAdapter, {
      workspaceRegistry: firstEnv.registry,
      prepare: async prepareCtx => {
        provideTestServices(prepareCtx, firstEnv.workspace, firstHandles, firstCwd, project)
      },
    })
    const pending = await first.ctx.agentHub.beginPendingCheckout('workspace-project')
    const created = await first.ctx.agentHub.replaceBlankRuntime({
      sessionId: pending.sessionId,
      runtime: { kind: 'hub', adapterId: 'fake-a' },
    })
    const staleId = brandString<SessionId>(created.sessionId)
    await first.ctx.sessions.flush(liveAgent(first.ctx, staleId).session)
    expect(firstEnv.archived.has(staleId)).toBe(false)
    await disposeHarness(first.ctx, firstHandles)

    const secondEnv = createWorkspaceEnv(project)
    secondEnv.workspace.sessionIds.push(staleId)
    const secondHandles: AgentHandle[] = []
    const secondCwd = new Map<string, string>()
    const secondAdapter = new FakeAdapter('fake-a')
    configureAdapter(secondAdapter)
    const second = await mount(root, secondAdapter, {
      workspaceRegistry: secondEnv.registry,
      prepare: async prepareCtx => {
        provideTestServices(prepareCtx, secondEnv.workspace, secondHandles, secondCwd, project)
      },
    })
    try {
      expect(secondEnv.archived.has(staleId)).toBe(true)
      const next = await second.ctx.agentHub.beginPendingCheckout('workspace-project')
      expect(next.sessionId).not.toBe(String(staleId))
      expect(second.ctx.agentHub.listCheckouts()).toEqual([])
      expect(hubTableRecords(root, 'sessions').size).toBe(0)
    } finally {
      await disposeHarness(second.ctx, secondHandles)
    }
  })

  it('reconnects a pending external session at the forge worktree cwd and binds a worktree checkout before reopening', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const newWorktree = join(project, '.worktrees', 'feature')
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new ResumeWritingAdapter('fake-a')
    configureAdapter(adapter)
    let workingDirectory: { get: (session: Session) => string; set: (agent: Agent, path: string) => Promise<string> } | undefined
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async prepareCtx => {
        workingDirectory = provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project).workingDirectory
      },
    })
    const { mkdir } = await import('node:fs/promises')
    await mkdir(newWorktree, { recursive: true })
    try {
      const pending = await ctx.agentHub.beginPendingCheckout('workspace-project')
      await ctx.agentHub.finalizePendingCheckout(pending.sessionId, 'My checkout')
      const created = await ctx.agentHub.replaceBlankRuntime({
        sessionId: pending.sessionId,
        runtime: { kind: 'hub', adapterId: 'fake-a' },
      })
      const sessionId = created.sessionId
      expect(adapter.launches).toHaveLength(1)
      expect(adapter.launches[0]).toMatchObject({ cwd: project, origin: { kind: 'create' } })
      await ctx.agentHub.selectModel(sessionId, { model: 'other-model', reasoningEffort: 'low' })
      await ctx.agentHub.configureAgent(sessionId, { mode: 'plan' })

      const agent = liveAgent(ctx, sessionId)
      if (workingDirectory === undefined) throw new Error('missing workingDirectory')
      await agent.runMaintenance(async () => {
        await workingDirectory!.set(agent, newWorktree)
        appendPluginRecord(agent.session, 'plugin:worktree/created', {
          path: newWorktree,
          branch: 'feature',
          baseCommit: 'a'.repeat(40),
          repositoryRoot: project,
        })
      })
      expect(adapter.launches).toHaveLength(1)
      agent.followup(userMessage('first message'))
      await agent.whenIdle()
      await waitFor(() => ctx.agentHub.listCheckouts().length === 1, 'worktree checkout')

      expect(adapter.sessions[0]?.disposed).toBe(true)
      expect(adapter.launches).toHaveLength(2)
      expect(adapter.launches[1]).toMatchObject({
        cwd: newWorktree,
        origin: { kind: 'create' },
        model: 'other-model',
        reasoningEffort: 'low',
        config: { mode: 'plan' },
      })
      expect(adapter.persistenceReads).toEqual([undefined, undefined])
      const reconnectedSends = adapter.sessions[1]?.sent.filter(entry => entry.mode === 'followup') ?? []
      expect(reconnectedSends).toHaveLength(1)
      expect(inputText(reconnectedSends[0]!.input)).toContain('first message')

      const checkout = ctx.agentHub.listCheckouts()[0]
      expect(checkout).toMatchObject({
        path: newWorktree,
        kind: 'worktree',
        workspaceId: 'workspace-project',
        title: 'My checkout',
      })
      const state = await ctx.agentHub.describe()
      expect(state.pendingCheckouts).toEqual([])
      expect(state.checkouts.find(record => record.id === checkout?.id)?.sessionIds).toEqual([sessionId])
      expect(hubTableRecords(root, 'checkouts').get(checkout!.id)).toMatchObject({
        path: newWorktree,
        kind: 'worktree',
        workspaceId: 'workspace-project',
        title: 'My checkout',
      })
      expect(hubTableRecords(root, 'sessions').get(sessionId)).toMatchObject({
        checkout_id: checkout!.id,
        adapter_type: 'fake',
        adapter_id: 'fake-a',
        origin: { kind: 'new' },
      })
      expect(hubTableRecords(root, 'session_adapter_configs').get(sessionId)).toMatchObject({
        permission_mode: 'plan',
      })
      expect(hubTableRecords(root, 'session_adapter_resume_handles').get(sessionId)).toMatchObject({
        adapter_resume_protocol_version: 1,
        data_json: { native: 'shell', cwd: newWorktree },
      })
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('keeps checkout and SQLite session binding when the worktree reopen fails', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const newWorktree = join(project, '.worktrees', 'failed')
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new FakeAdapter('fake-a')
    configureAdapter(adapter)
    let workingDirectory: { get: (session: Session) => string; set: (agent: Agent, path: string) => Promise<string> } | undefined
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async prepareCtx => {
        workingDirectory = provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project).workingDirectory
      },
    })
    const { mkdir } = await import('node:fs/promises')
    await mkdir(newWorktree, { recursive: true })
    try {
      const pending = await ctx.agentHub.beginPendingCheckout('workspace-project')
      const created = await ctx.agentHub.replaceBlankRuntime({
        sessionId: pending.sessionId,
        runtime: { kind: 'hub', adapterId: 'fake-a' },
      })
      const sessionId = created.sessionId
      const originalOpen = adapter.openSession.bind(adapter)
      let failedOnce = false
      adapter.openSession = async (launch: HarnessLaunch) => {
        if (!failedOnce && launch.cwd === newWorktree) {
          failedOnce = true
          throw new Error('new worktree open failed')
        }
        return await originalOpen(launch)
      }
      const agent = liveAgent(ctx, sessionId)
      if (workingDirectory === undefined) throw new Error('missing workingDirectory')
      await agent.runMaintenance(async () => {
        await workingDirectory!.set(agent, newWorktree)
        appendPluginRecord(agent.session, 'plugin:worktree/created', {
          path: newWorktree,
          branch: 'failed-branch',
          baseCommit: 'b'.repeat(40),
          repositoryRoot: project,
        })
      })
      agent.followup(userMessage('first message'))
      await agent.whenIdle()
      await waitFor(() => ctx.agentHub.listCheckouts().length === 1, 'failed reopen checkout')

      if (!(agent instanceof HubAgent)) throw new Error('expected HubAgent')
      const firstEvents = await storedEvents(ctx, sessionId)
      expect(firstEvents.some(event => event.type === 'user/message'
        && eventText(event) === 'first message')).toBe(true)
      expect(agent.inbox.nextTurn).toHaveLength(0)
      expect(failedOnce).toBe(true)
      expect(adapter.launches).toHaveLength(1)
      expect(adapter.sessions[0]?.disposed).toBe(true)
      const checkout = ctx.agentHub.listCheckouts()[0]
      expect(checkout).toMatchObject({ path: newWorktree, kind: 'worktree', workspaceId: 'workspace-project' })
      const state = await ctx.agentHub.describe()
      expect(state.pendingCheckouts).toEqual([])
      expect(state.checkouts.find(record => record.id === checkout?.id)?.sessionIds).toEqual([sessionId])
      expect(hubTableRecords(root, 'sessions').get(sessionId)).toMatchObject({
        checkout_id: checkout!.id,
        adapter_id: 'fake-a',
      })
      expect(hubTableRecords(root, 'session_adapter_configs').get(sessionId)).toBeDefined()

      agent.followup(userMessage('retry message'))
      await agent.whenIdle()
      await waitFor(() => adapter.launches.length === 2, 'retry harness open')
      expect(adapter.launches[1]).toMatchObject({ cwd: newWorktree, origin: { kind: 'create' } })
      const retrySends = adapter.sessions[1]?.sent.filter(entry => entry.mode === 'followup') ?? []
      expect(retrySends).toHaveLength(1)
      expect(inputText(retrySends[0]!.input)).toContain('retry message')
      const retryEvents = await storedEvents(ctx, sessionId)
      expect(retryEvents.some(event => event.type === 'user/message'
        && eventText(event) === 'retry message')).toBe(true)
      expect(retryEvents.at(-1)?.type).toBe('turn/end')
      expect(lastTurnEnd(retryEvents).data.reason).toEqual({ kind: 'completed' })
      expect(agent.inbox.nextTurn).toHaveLength(0)
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('binds a local checkout without reopening when a pending external session sends its first message', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new ResumeWritingAdapter('fake-a')
    configureAdapter(adapter)
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async prepareCtx => {
        provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project)
      },
    })
    try {
      const pending = await ctx.agentHub.beginPendingCheckout('workspace-project')
      await ctx.agentHub.finalizePendingCheckout(pending.sessionId, 'Local checkout')
      const created = await ctx.agentHub.replaceBlankRuntime({
        sessionId: pending.sessionId,
        runtime: { kind: 'hub', adapterId: 'fake-a' },
      })
      const sessionId = created.sessionId
      await ctx.agentHub.selectModel(sessionId, { model: 'other-model', reasoningEffort: 'low' })
      await ctx.agentHub.configureAgent(sessionId, { mode: 'plan' })
      const agent = liveAgent(ctx, sessionId)
      agent.followup(userMessage('first message'))
      await agent.whenIdle()
      await waitFor(() => ctx.agentHub.listCheckouts().length === 1, 'local checkout')

      expect(adapter.launches).toHaveLength(1)
      expect(adapter.sessions[0]?.disposed).toBe(false)
      const localSends = adapter.sessions[0]?.sent.filter(entry => entry.mode === 'followup') ?? []
      expect(localSends).toHaveLength(1)
      expect(inputText(localSends[0]!.input)).toContain('first message')
      const checkout = ctx.agentHub.listCheckouts()[0]
      expect(checkout).toMatchObject({
        path: project,
        kind: 'local',
        workspaceId: 'workspace-project',
        title: 'Local checkout',
      })
      const state = await ctx.agentHub.describe()
      expect(state.pendingCheckouts).toEqual([])
      expect(state.checkouts.find(record => record.id === checkout?.id)?.sessionIds).toEqual([sessionId])
      expect(hubTableRecords(root, 'sessions').get(sessionId)).toMatchObject({
        checkout_id: checkout!.id,
        adapter_type: 'fake',
        adapter_id: 'fake-a',
      })
      expect(hubTableRecords(root, 'session_adapter_configs').get(sessionId)).toMatchObject({
        permission_mode: 'plan',
      })
      expect(hubTableRecords(root, 'session_adapter_resume_handles').get(sessionId)).toMatchObject({
        data_json: { native: 'shell', cwd: project },
      })
    } finally {
      await disposeHarness(ctx, handles)
    }
  })
})
