/** 草稿会话测试：空白 DSH 占位、运行时配置目录、回车创建 adapter 会话与 Forge 工作树。 */

import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { HarnessLaunch, HarnessSession } from '../src/shared/contract.ts'
import {
  brandString,
  cleanupRoots,
  completeTurn,
  eventText,
  FakeAdapter,
  FakeConnection,
  HUB_ACTION_PATH,
  hubTableRecords,
  inputText,
  lastTurnEnd,
  liveAgent,
  messageContent,
  mount,
  pluginRecords,
  provideSessionController,
  provideWorkingDirectory,
  storedEvents,
  testWorkspaceRegistry,
  userMessage,
  waitFor,
  workspaceDir,
  workspaceOwner,
  type TestWorkingDirectory,
  type TestWorkspaceRegistry,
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

function createWorkspaceEnv(project: string): {
  readonly registry: TestWorkspaceRegistry
  readonly workspace: TestWorkspaceRegistry['workspaces'][number]
  readonly attached: string[]
} {
  const attached: string[] = []
  const registry = testWorkspaceRegistry({
    workspaces: [
      {
        id: 'workspace-project',
        path: project,
        title: 'Project',
        onAttach: (sessionId) => {
          attached.push(String(sessionId))
        },
      },
    ],
    createId: (path) => 'workspace-' + path,
  })
  const workspace = registry.workspaces[0]
  if (workspace === undefined) throw new Error('missing test workspace')
  return { registry, workspace, attached }
}

function configureAdapter(adapter: FakeAdapter): void {
  adapter.capabilities = { ...adapter.capabilities, configure: true }
  adapter.models = [
    {
      id: 'fake-model',
      reasoningEfforts: [{ id: 'low' }, { id: 'high' }],
      defaultReasoningEffort: 'low',
    },
    { id: 'other-model', reasoningEfforts: [{ id: 'low' }], defaultReasoningEffort: 'low' },
  ]
  adapter.modes = [
    { id: 'default', name: 'Default' },
    { id: 'plan', name: 'Plan' },
  ]
  adapter.behavior = (session, _input, _mode, context) => {
    completeTurn(session, context, 'ok')
  }
}

class ResumeWritingAdapter extends FakeAdapter {
  override async openSession(launch: HarnessLaunch): Promise<HarnessSession> {
    const session = await super.openSession(launch)
    await launch.persistence.write({ version: 1, data: { native: 'shell', cwd: launch.cwd } })
    return session
  }
}

class StopLlmAdapter extends LlmAdapter {
  async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function provideTestServices(
  ctx: import('@deepseek-ai/cordis').Context,
  workspace: TestWorkspaceRegistry['workspaces'][number],
  handles: AgentHandle[],
  cwdBySession: Map<string, string>,
  project: string,
  onHandle?: (handle: AgentHandle) => void,
  injectNotice = false,
): {
  workingDirectory: TestWorkingDirectory
  controller: ReturnType<typeof provideSessionController>
} {
  const controller = provideSessionController(ctx, {
    handles,
    cwdBySession,
    workspacePaths: { [workspace.id]: workspace.path },
    ...(onHandle === undefined ? {} : { onHandle }),
  })
  const workingDirectory = provideWorkingDirectory(ctx, {
    fallback: project,
    cwdBySession,
    appendChange: true,
    ...(injectNotice ? { injectNotice: true } : {}),
  })
  return { workingDirectory, controller }
}

async function disposeHarness(
  ctx: import('@deepseek-ai/cordis').Context,
  handles: AgentHandle[],
): Promise<void> {
  for (const handle of handles) await handle.dispose().catch(() => undefined)
  await ctx.fiber.dispose()
}

function adapterSessionIdOf(root: string): string | undefined {
  for (const [sessionId, record] of hubTableRecords(root, 'adapter_sessions')) {
    if (
      typeof record === 'object' &&
      record !== null &&
      Reflect.get(record, 'adapterId') !== null &&
      Reflect.get(record, 'adapterId') !== undefined
    )
      return sessionId
  }
  return undefined
}

describe('agent hub: 内存草稿会话与外部 Harness', () => {
  it('resolves adapter draft config from describeCatalog without creating an adapter session', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new ResumeWritingAdapter('fake-a')
    configureAdapter(adapter)
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project)
      },
    })
    try {
      const owner = await workspaceOwner(ctx, project)
      const pending = await ctx.agentHub.beginDraftSession(owner)
      const sessionId = pending.sessionId
      expect(sessionId).toMatch(/^session-/)
      expect(adapter.launches).toHaveLength(0)
      expect((await ctx.agentHub.describe()).drafts).toEqual([
        {
          sessionId,
          runtime: { kind: 'dsh' },
          owner,
          config: null,
        },
      ])
      const selected = await ctx.agentHub.setDraftRuntime(sessionId, {
        kind: 'adapter',
        adapterId: 'fake-a',
      })
      expect(selected.sessionId).toBe(sessionId)
      expect(selected.config).toEqual({
        model: 'fake-model',
        reasoningEffort: 'low',
        mode: 'default',
        providerOptions: {},
      })
      expect(adapter.launches).toHaveLength(0)
      expect(hubTableRecords(root, 'adapter_sessions').size).toBe(0)
      const catalog = await ctx.agentHub.describeDraftCatalog(sessionId)
      expect(catalog.catalog.models.map((model) => model.id)).toEqual(['fake-model', 'other-model'])
      const configured = await ctx.agentHub.configureDraft(sessionId, {
        model: 'other-model',
        mode: 'plan',
      })
      expect(configured.config).toEqual({
        model: 'other-model',
        reasoningEffort: 'low',
        mode: 'plan',
        providerOptions: {},
      })
      expect(adapter.launches).toHaveLength(0)
      expect((await ctx.agentHub.describe()).drafts[0]?.config).toEqual(configured.config)
      const native = await ctx.agentHub.setDraftRuntime(sessionId, { kind: 'dsh' })
      expect(native.config).toBeNull()
      expect(native.sessionId).toBe(sessionId)
      expect((await ctx.agentHub.describe()).drafts).toHaveLength(1)
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('creates a workspace-owned adapter session with chosen config only on first prompt', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new ResumeWritingAdapter('fake-a')
    configureAdapter(adapter)
    let controller: ReturnType<typeof provideSessionController> | undefined
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        controller = provideTestServices(
          prepareCtx,
          env.workspace,
          handles,
          cwdBySession,
          project,
        ).controller
      },
    })
    try {
      const owner = await workspaceOwner(ctx, project)
      const draft = await ctx.agentHub.beginDraftSession(owner)
      await ctx.agentHub.setDraftRuntime(draft.sessionId, { kind: 'adapter', adapterId: 'fake-a' })
      const configured = await ctx.agentHub.configureDraft(draft.sessionId, {
        model: 'other-model',
        mode: 'plan',
        providerOptions: { approval: 'ask', nested: { flag: true } },
      })
      expect(configured.config?.providerOptions).toEqual({
        approval: 'ask',
        nested: { flag: true },
      })
      expect(adapter.launches).toHaveLength(0)
      if (controller?.prompt === undefined) throw new Error('missing prompt bridge')
      await controller.prompt(
        {
          requestId: 'draft-1',
          sessionId: brandString<SessionId>(draft.sessionId),
          mode: 'queue',
          content: [{ type: 'text', text: 'first message' }],
        },
        new AbortController().signal,
      )
      await waitFor(() => adapterSessionIdOf(root) !== undefined, 'adapter session record')
      const adapterSessionId = adapterSessionIdOf(root)
      if (adapterSessionId === undefined) throw new Error('missing adapter session')
      expect(adapterSessionId).toMatch(/^hub-fake-a-/)
      expect(env.attached).toContain(adapterSessionId)
      expect(env.workspace.sessionIds.map(String)).toContain(adapterSessionId)
      expect(adapter.launches).toHaveLength(1)
      expect(adapter.launches[0]).toMatchObject({
        cwd: project,
        model: 'other-model',
        reasoningEffort: 'low',
        config: { mode: 'plan', providerOptions: { approval: 'ask', nested: { flag: true } } },
      })
      const agent = liveAgent(ctx, adapterSessionId)
      await agent.whenIdle()
      const firstInput = adapter.sessions[0]?.sent.find((entry) =>
        inputText(entry.input).includes('first message'),
      )
      expect(firstInput).toBeDefined()
      const adapterEvents = await storedEvents(ctx, adapterSessionId)
      const firstUserMessage = adapterEvents.find((event) => event.type === 'user/message')
      expect(
        firstUserMessage?.type === 'user/message' ? firstUserMessage.data.source : undefined,
      ).toMatchObject({ kind: 'user', rpcId: 'draft-1' })
      const state = await ctx.agentHub.describe()
      expect(state.drafts).toEqual([])
      expect(
        state.workspaces.find((workspace) => workspace.id === env.workspace.id)?.sessionIds,
      ).toContain(adapterSessionId)
      expect(hubTableRecords(root, 'adapter_sessions').get(adapterSessionId)).toMatchObject({
        adapterType: 'fake',
        adapterId: 'fake-a',
        origin: { kind: 'new' },
      })
      expect(
        hubTableRecords(root, 'session_adapter_resume_handles').get(adapterSessionId),
      ).toMatchObject({
        adapter_resume_protocol_version: 1,
        data_json: { native: 'shell', cwd: project },
      })
      expect(env.registry.archived.has(brandString<SessionId>(draft.sessionId))).toBe(false)
      const placeholderEvents = await storedEvents(ctx, draft.sessionId)
      expect(placeholderEvents.some((event) => event.type === 'turn/start')).toBe(false)
      expect(placeholderEvents.some((event) => event.type === 'user/message')).toBe(false)
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('keeps the same-owner draft runtime and config when beginDraftSession is called again', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new FakeAdapter('fake-a')
    configureAdapter(adapter)
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project)
      },
    })
    try {
      const owner = await workspaceOwner(ctx, project)
      const first = await ctx.agentHub.beginDraftSession(owner)
      await ctx.agentHub.setDraftRuntime(first.sessionId, { kind: 'adapter', adapterId: 'fake-a' })
      const configured = await ctx.agentHub.configureDraft(first.sessionId, {
        model: 'other-model',
        mode: 'plan',
        providerOptions: { approval: 'ask' },
      })
      const again = await ctx.agentHub.beginDraftSession(owner)
      expect(again.sessionId).toBe(first.sessionId)
      const draft = (await ctx.agentHub.describe()).drafts.find(
        (candidate) => candidate.sessionId === first.sessionId,
      )
      expect(draft).toMatchObject({
        runtime: { kind: 'adapter', adapterId: 'fake-a' },
        config: configured.config,
      })
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('keeps the draft and placeholder when adapter session creation fails', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new FakeAdapter('fake-a')
    configureAdapter(adapter)
    adapter.openSession = async () => {
      throw new Error('adapter open failed')
    }
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project)
      },
    })
    try {
      const draft = await ctx.agentHub.beginDraftSession(await workspaceOwner(ctx, project))
      await ctx.agentHub.setDraftRuntime(draft.sessionId, { kind: 'adapter', adapterId: 'fake-a' })
      await expect(
        ctx.agentHub.handleDraftPrompt(
          {
            requestId: 'draft-fail',
            sessionId: brandString<SessionId>(draft.sessionId),
            mode: 'queue',
            content: [{ type: 'text', text: 'will fail' }],
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow(/adapter open failed/)
      expect(env.workspace.sessionIds.map(String)).toContain(draft.sessionId)
      expect(adapterSessionIdOf(root)).toBeUndefined()
      expect((await ctx.agentHub.describe()).drafts).toHaveLength(1)
      expect(ctx.agents.get(brandString<SessionId>(draft.sessionId))).toBeDefined()
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('replays the Forge worktree request onto the adapter session created from the draft', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const newWorktree = join(project, '.worktrees', 'feature')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(newWorktree, { recursive: true })
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new ResumeWritingAdapter('fake-a')
    configureAdapter(adapter)
    let workingDirectory: TestWorkingDirectory | undefined
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        workingDirectory = provideTestServices(
          prepareCtx,
          env.workspace,
          handles,
          cwdBySession,
          project,
        ).workingDirectory
      },
    })
    try {
      const owner = await workspaceOwner(ctx, project)
      const draft = await ctx.agentHub.beginDraftSession(owner)
      const placeholderAgent = liveAgent(ctx, draft.sessionId)
      appendPluginRecord(placeholderAgent.session, 'plugin:client-ui-forge/worktree', {
        action: 'request',
        from: 'main',
      })
      await ctx.agentHub.setDraftRuntime(draft.sessionId, { kind: 'adapter', adapterId: 'fake-a' })
      await ctx.agentHub.configureDraft(draft.sessionId, { model: 'other-model', mode: 'plan' })
      ctx.on('agent/pre-step', async ({ agent }, next) => {
        if (
          String(agent.id).startsWith('hub-fake-a-') &&
          cwdBySession.get(String(agent.id)) !== newWorktree
        ) {
          if (workingDirectory !== undefined) await workingDirectory.set(agent, newWorktree)
          appendPluginRecord(agent.session, 'plugin:worktree/created', {
            path: newWorktree,
            branch: 'feature',
            baseCommit: 'a'.repeat(40),
            repositoryRoot: project,
          })
        }
        return await next()
      })
      await ctx.agentHub.handleDraftPrompt(
        {
          requestId: 'draft-forge',
          sessionId: brandString<SessionId>(draft.sessionId),
          mode: 'queue',
          content: [{ type: 'text', text: 'first message' }],
        },
        new AbortController().signal,
      )
      await waitFor(() => adapterSessionIdOf(root) !== undefined, 'adapter session record')
      const adapterSessionId = adapterSessionIdOf(root)
      if (adapterSessionId === undefined) throw new Error('missing adapter session')
      await liveAgent(ctx, adapterSessionId).whenIdle()
      await waitFor(() => {
        const events =
          ctx.agents.get(brandString<SessionId>(adapterSessionId))?.session.snapshotEvents() ?? []
        return events.some((event) => event.type === 'turn/end')
      }, 'adapter turn end')
      const events = await storedEvents(ctx, adapterSessionId)
      expect(lastTurnEnd(events).data.reason).toEqual({ kind: 'completed' })
      expect(
        events.some((event) => event.type === 'assistant/message' && eventText(event) === 'ok'),
      ).toBe(true)
      expect(
        pluginRecords(events, 'plugin:worktree/request').some(
          (record) =>
            typeof record.data === 'object' &&
            record.data !== null &&
            Reflect.get(record.data, 'action') === 'request',
        ),
      ).toBe(true)
      expect(
        pluginRecords(events, 'plugin:worktree/created').some(
          (record) =>
            typeof record.data === 'object' &&
            record.data !== null &&
            Reflect.get(record.data, 'path') === newWorktree,
        ),
      ).toBe(true)
      expect(adapter.launches).toHaveLength(2)
      expect(adapter.launches.at(-1)).toMatchObject({
        cwd: newWorktree,
        origin: { kind: 'create' },
        model: 'other-model',
        reasoningEffort: 'low',
        config: { mode: 'plan' },
      })
      expect((await ctx.agentHub.describe()).drafts).toEqual([])
      expect(hubTableRecords(root, 'adapter_sessions').get(adapterSessionId)).toMatchObject({
        adapterType: 'fake',
        adapterId: 'fake-a',
        origin: { kind: 'new' },
      })
      expect(
        hubTableRecords(root, 'session_adapter_resume_handles').get(adapterSessionId),
      ).toMatchObject({
        adapter_resume_protocol_version: 1,
        data_json: { native: 'shell', cwd: newWorktree },
      })
      const placeholderEvents = await storedEvents(ctx, draft.sessionId)
      expect(
        pluginRecords(placeholderEvents, 'plugin:client-ui-forge/worktree').some(
          (record) =>
            typeof record.data === 'object' &&
            record.data !== null &&
            Reflect.get(record.data, 'action') === 'request',
        ),
      ).toBe(true)
      expect(
        pluginRecords(placeholderEvents, 'plugin:worktree/request').some(
          (record) =>
            typeof record.data === 'object' &&
            record.data !== null &&
            Reflect.get(record.data, 'action') === 'cancel',
        ),
      ).toBe(true)
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('commits a native draft shell itself and handles its Forge worktree on pre-step', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const newWorktree = join(project, '.worktrees', 'native-pre-step')
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    let services: ReturnType<typeof provideTestServices> | undefined
    const { ctx } = await mount(root, undefined, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        services = provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project)
        prepareCtx.llm.registerAdapter(['native-forge'], new StopLlmAdapter())
      },
    })
    if (services === undefined) throw new Error('missing test services')
    const { workingDirectory, controller } = services
    if (controller.prompt === undefined) throw new Error('missing prompt bridge')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(newWorktree, { recursive: true })
    try {
      const draft = await ctx.agentHub.beginDraftSession(await workspaceOwner(ctx, project))
      const shell = liveAgent(ctx, draft.sessionId)
      shell.model.select({ provider: 'native-forge', model: 'native-model' })
      shell.session.append('session/title', {
        title: '草稿标题',
        messageSeqs: [],
        source: { kind: 'user' },
      })
      appendPluginRecord(shell.session, 'plugin:client-ui-forge/worktree', {
        action: 'request',
        from: 'main',
      })
      ctx.on('agent/pre-step', async ({ agent }, next) => {
        if (String(agent.id) === draft.sessionId) {
          await workingDirectory.set(agent, newWorktree)
          appendPluginRecord(agent.session, 'plugin:worktree/created', {
            path: newWorktree,
            branch: 'native-pre-step',
            baseCommit: 'e'.repeat(40),
            repositoryRoot: project,
          })
        }
        return await next()
      })
      const accepted = await controller.prompt(
        {
          requestId: 'native-forge-draft',
          sessionId: brandString<SessionId>(draft.sessionId),
          mode: 'queue',
          content: [{ type: 'text', text: 'native first message' }],
        },
        new AbortController().signal,
      )
      expect(accepted).toEqual({ accepted: true })
      await shell.whenIdle()
      expect((await ctx.agentHub.describe()).drafts).toEqual([])
      expect(shell.model.current()).toMatchObject({
        provider: 'native-forge',
        model: 'native-model',
      })
      const events = await storedEvents(ctx, draft.sessionId)
      expect(
        events.toReversed().find((event) => event.type === 'workspace-root/change')?.data.cwd,
      ).toBe(newWorktree)
      expect(events.some((event) => event.type === 'user/message')).toBe(true)
      expect(
        events.some(
          (event) =>
            event.type === 'session/title' &&
            typeof event.data === 'object' &&
            event.data !== null &&
            Reflect.get(event.data, 'title') === '草稿标题',
        ),
      ).toBe(true)
      expect(
        pluginRecords(events, 'plugin:client-ui-forge/worktree').some(
          (record) =>
            typeof record.data === 'object' &&
            record.data !== null &&
            Reflect.get(record.data, 'action') === 'request',
        ),
      ).toBe(true)
      expect(
        pluginRecords(events, 'plugin:worktree/created').some(
          (record) =>
            typeof record.data === 'object' &&
            record.data !== null &&
            Reflect.get(record.data, 'path') === newWorktree,
        ),
      ).toBe(true)
      const next = await ctx.agentHub.beginDraftSession(await workspaceOwner(ctx, project))
      expect(next.sessionId).not.toBe(draft.sessionId)
      const nextEvents = await storedEvents(ctx, next.sessionId)
      expect(nextEvents.some((event) => event.type === 'user/message')).toBe(false)
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('handles runtime switches racing with the draft prompt', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new ResumeWritingAdapter('fake-a')
    configureAdapter(adapter)
    const defaultDescribe = adapter.describeCatalog.bind(adapter)
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    let gated = false
    adapter.describeCatalogImpl = async (request, signal) => {
      if (!gated) {
        gated = true
        entered.resolve()
        await gate.promise
      }
      return await defaultDescribe(request, signal)
    }
    let controller: ReturnType<typeof provideSessionController> | undefined
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        controller = provideTestServices(
          prepareCtx,
          env.workspace,
          handles,
          cwdBySession,
          project,
        ).controller
      },
    })
    try {
      const owner = await workspaceOwner(ctx, project)
      const draft = await ctx.agentHub.beginDraftSession(owner)
      const switching = ctx.agentHub.setDraftRuntime(draft.sessionId, {
        kind: 'adapter',
        adapterId: 'fake-a',
      })
      await entered.promise
      if (controller?.prompt === undefined) throw new Error('missing prompt bridge')
      const prompting = controller.prompt(
        {
          requestId: 'race-request',
          sessionId: brandString<SessionId>(draft.sessionId),
          mode: 'queue',
          content: [{ type: 'text', text: 'send after runtime switch' }],
        },
        new AbortController().signal,
      )
      gate.resolve()
      await switching
      expect(await prompting).toEqual({ accepted: true })
      await waitFor(() => adapterSessionIdOf(root) !== undefined, 'adapter session record')
      const adapterSessionId = adapterSessionIdOf(root)
      if (adapterSessionId === undefined) throw new Error('missing adapter session')
      await liveAgent(ctx, adapterSessionId).whenIdle()
      expect((await ctx.agentHub.describe()).drafts).toEqual([])
      const placeholderEvents = await storedEvents(ctx, draft.sessionId)
      expect(placeholderEvents.some((event) => event.type === 'turn/start')).toBe(false)
      expect(placeholderEvents.some((event) => event.type === 'user/message')).toBe(false)

      const pendingDraft = await ctx.agentHub.beginDraftSession(owner)
      liveAgent(ctx, pendingDraft.sessionId).inject(userMessage('pending first message'))
      await expect(
        ctx.agentHub.setDraftRuntime(pendingDraft.sessionId, {
          kind: 'adapter',
          adapterId: 'fake-a',
        }),
      ).rejects.toThrow(/first prompt was accepted/)
      expect((await ctx.agentHub.describe()).drafts).toEqual([
        { sessionId: pendingDraft.sessionId, runtime: { kind: 'dsh' }, owner, config: null },
      ])
    } finally {
      gate.resolve()
      await disposeHarness(ctx, handles)
    }
  })
  it('does not resurrect a draft removed while a catalog query is in flight', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new FakeAdapter('fake-a')
    configureAdapter(adapter)
    const defaultDescribe = adapter.describeCatalog.bind(adapter)
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    let gateNext = false
    adapter.describeCatalogImpl = async (request, signal) => {
      if (gateNext) {
        gateNext = false
        entered.resolve()
        await gate.promise
      }
      return await defaultDescribe(request, signal)
    }
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        provideTestServices(
          prepareCtx,
          env.workspace,
          handles,
          cwdBySession,
          project,
          undefined,
          true,
        )
      },
    })
    try {
      const draft = await ctx.agentHub.beginDraftSession(await workspaceOwner(ctx, project))
      await ctx.agentHub.setDraftRuntime(draft.sessionId, { kind: 'adapter', adapterId: 'fake-a' })
      gateNext = true
      const configuring = ctx.agentHub.configureDraft(draft.sessionId, { model: 'other-model' })
      await entered.promise
      await ctx.parallel('workspace/session-archived', {
        sessionId: brandString<SessionId>(draft.sessionId),
      })
      gate.resolve()
      await expect(configuring).rejects.toThrow(/draft session was removed or replaced/)
      expect((await ctx.agentHub.describe()).drafts).toEqual([])
    } finally {
      gate.resolve()
      await disposeHarness(ctx, handles)
    }
  })

  it('does not block another workspace while an adapter catalog query is pending', async () => {
    const root = await workspaceDir()
    const projectA = await workspaceDir()
    const projectB = await workspaceDir()
    const registry = testWorkspaceRegistry({
      workspaces: [
        { id: 'workspace-a', path: projectA, title: 'A' },
        { id: 'workspace-b', path: projectB, title: 'B' },
      ],
    })
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new FakeAdapter('fake-a')
    configureAdapter(adapter)
    const defaultDescribe = adapter.describeCatalog.bind(adapter)
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    let gated = false
    adapter.describeCatalogImpl = async (request, signal) => {
      if (!gated) {
        gated = true
        entered.resolve()
        await gate.promise
      }
      return await defaultDescribe(request, signal)
    }
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: registry,
      prepare: async (prepareCtx) => {
        provideSessionController(prepareCtx, {
          handles,
          cwdBySession,
          workspacePaths: { 'workspace-a': projectA, 'workspace-b': projectB },
        })
        provideWorkingDirectory(prepareCtx, {
          fallback: projectA,
          cwdBySession,
          appendChange: true,
        })
      },
    })
    try {
      const draftA = await ctx.agentHub.beginDraftSession(await workspaceOwner(ctx, projectA))
      const switching = ctx.agentHub.setDraftRuntime(draftA.sessionId, {
        kind: 'adapter',
        adapterId: 'fake-a',
      })
      await entered.promise
      const ownerB = await workspaceOwner(ctx, projectB)
      const draftB = await Promise.race([
        ctx.agentHub.beginDraftSession(ownerB),
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => {
            reject(new Error('workspace B draft creation was blocked'))
          }, 500)
        }),
      ])
      expect(draftB.sessionId).toBeTruthy()
      gate.resolve()
      await switching
    } finally {
      gate.resolve()
      await disposeHarness(ctx, handles)
    }
  })

  it('skips a busy same-owner draft instead of blocking workspace draft creation', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new FakeAdapter('fake-a')
    configureAdapter(adapter)
    const defaultDescribe = adapter.describeCatalog.bind(adapter)
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    let gated = false
    adapter.describeCatalogImpl = async (request, signal) => {
      if (!gated) {
        gated = true
        entered.resolve()
        await gate.promise
      }
      return await defaultDescribe(request, signal)
    }
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project)
      },
    })
    try {
      const owner = await workspaceOwner(ctx, project)
      const first = await ctx.agentHub.beginDraftSession(owner)
      const switching = ctx.agentHub.setDraftRuntime(first.sessionId, {
        kind: 'adapter',
        adapterId: 'fake-a',
      })
      await entered.promise
      const second = await Promise.race([
        ctx.agentHub.beginDraftSession(owner),
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => {
            reject(new Error('same-workspace draft creation was blocked'))
          }, 500)
        }),
      ])
      expect(second.sessionId).not.toBe(first.sessionId)
      gate.resolve()
      await switching
    } finally {
      gate.resolve()
      await disposeHarness(ctx, handles)
    }
  })

  it('accepts an uploaded image receipt for an adapter that declares image input', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new FakeAdapter('fake-a')
    configureAdapter(adapter)
    adapter.capabilities = { ...adapter.capabilities, inputs: ['text', 'image'] }
    const boundRequests: { readonly receipts: readonly string[]; readonly requestId: string }[] = []
    let committedBindings = 0
    const retiredRequests: string[] = []
    let controller: ReturnType<typeof provideSessionController> | undefined
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        controller = provideTestServices(
          prepareCtx,
          env.workspace,
          handles,
          cwdBySession,
          project,
        ).controller
        prepareCtx.provide('fileUploads', {
          resolve: (_agent: unknown, receiptId: string) =>
            receiptId === 'image-receipt'
              ? {
                  type: 'image' as const,
                  attachment: {
                    attachmentId: 'stub-image',
                    mediaType: 'image/png',
                    bytes: 4,
                    width: 1,
                    height: 1,
                  },
                  encodedBytes: 4,
                }
              : undefined,
          bindPrompt: (_agent: unknown, receipts: readonly string[], requestId: string) => {
            boundRequests.push({ receipts, requestId })
            return {
              commit: () => {
                committedBindings += 1
              },
              [Symbol.dispose]: () => {},
            }
          },
          retirePrompt: (_agent: unknown, requestId: string) => {
            retiredRequests.push(requestId)
          },
        })
      },
    })
    try {
      const draft = await ctx.agentHub.beginDraftSession(await workspaceOwner(ctx, project))
      await ctx.agentHub.setDraftRuntime(draft.sessionId, { kind: 'adapter', adapterId: 'fake-a' })
      if (controller?.prompt === undefined) throw new Error('missing prompt bridge')
      await controller.prompt(
        {
          requestId: 'image-receipt-request',
          sessionId: brandString<SessionId>(draft.sessionId),
          mode: 'queue',
          content: [{ type: 'file', receiptId: 'image-receipt' }],
        },
        new AbortController().signal,
      )
      await waitFor(
        () => adapterSessionIdOf(root) !== undefined,
        'adapter launch from image receipt',
      )
      const adapterSessionId = adapterSessionIdOf(root)
      if (adapterSessionId === undefined) throw new Error('missing adapter session')
      await liveAgent(ctx, adapterSessionId).whenIdle()
      const sent = adapter.sessions[0]?.sent.find((entry) =>
        messageContent(entry.input).some((block) => block.type === 'image'),
      )
      expect(sent).toBeDefined()
      expect(boundRequests).toEqual([
        { receipts: ['image-receipt'], requestId: 'image-receipt-request' },
      ])
      expect(committedBindings).toBe(1)
      expect(retiredRequests).toEqual(['image-receipt-request'])
      expect((await ctx.agentHub.describe()).drafts).toEqual([])
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('submits an adapter draft prompt through the Hub HTTP action with source metadata', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new FakeAdapter('fake-a')
    configureAdapter(adapter)
    const connection = new FakeConnection()
    const { ctx } = await mount(root, adapter, {
      connection,
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project)
      },
    })
    try {
      const draft = await ctx.agentHub.beginDraftSession(await workspaceOwner(ctx, project))
      await ctx.agentHub.setDraftRuntime(draft.sessionId, { kind: 'adapter', adapterId: 'fake-a' })
      const route = connection.routes.get(HUB_ACTION_PATH)
      if (route === undefined) throw new Error('missing Agent Hub action route')
      const invalid = await route.fetch(
        new Request('http://localhost' + HUB_ACTION_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'submitDraftPrompt',
            sessionId: draft.sessionId,
            requestId: 'http-invalid-time-zone',
            mode: 'queue',
            content: [{ type: 'text', text: 'invalid timezone' }],
            clientTimeZone: '+08:00',
          }),
        }),
      )
      expect(invalid.status).toBe(400)
      expect(await invalid.text()).toMatch(/clientTimeZone/)
      expect(adapter.launches).toHaveLength(0)
      const response = await route.fetch(
        new Request('http://localhost' + HUB_ACTION_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'submitDraftPrompt',
            sessionId: draft.sessionId,
            requestId: 'http-draft-prompt',
            mode: 'queue',
            content: [{ type: 'text', text: 'hello via http' }],
            clientTimeZone: 'Asia/Chongqing',
          }),
        }),
      )
      expect(response.status).toBe(200)
      const body: unknown = await response.json()
      if (typeof body !== 'object' || body === null)
        throw new Error('missing HTTP draft prompt body')
      expect(Reflect.get(body, 'accepted')).toBe(true)
      const submittedSessionId = Reflect.get(body, 'sessionId')
      if (typeof submittedSessionId !== 'string') throw new Error('missing submitted session id')
      expect(submittedSessionId).toMatch(/^hub-fake-a-/)
      await waitFor(() => adapterSessionIdOf(root) !== undefined, 'adapter session record')
      await liveAgent(ctx, submittedSessionId).whenIdle()
      const events = await storedEvents(ctx, submittedSessionId)
      const firstUserMessage = events.find((event) => event.type === 'user/message')
      expect(
        firstUserMessage?.type === 'user/message' ? firstUserMessage.data.source : undefined,
      ).toMatchObject({ kind: 'user', rpcId: 'http-draft-prompt', clientTimeZone: 'Asia/Shanghai' })
      expect((await ctx.agentHub.describe()).drafts).toEqual([])
      const placeholderEvents = await storedEvents(ctx, draft.sessionId)
      expect(placeholderEvents.some((event) => event.type === 'user/message')).toBe(false)
      expect(placeholderEvents.some((event) => event.type === 'turn/start')).toBe(false)
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('forwards a non-owner invocation principal through the prompt bridge', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new FakeAdapter('fake-a')
    configureAdapter(adapter)
    let controller: ReturnType<typeof provideSessionController> | undefined
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        controller = provideTestServices(
          prepareCtx,
          env.workspace,
          handles,
          cwdBySession,
          project,
        ).controller
      },
    })
    try {
      const draft = await ctx.agentHub.beginDraftSession(await workspaceOwner(ctx, project))
      await ctx.agentHub.setDraftRuntime(draft.sessionId, { kind: 'adapter', adapterId: 'fake-a' })
      const prompt = controller?.prompt
      if (prompt === undefined) throw new Error('missing prompt bridge')
      const bound = {
        ctx: { invocation: { peer: { principal: { kind: 'user', id: 'remote-a' } } } },
      }
      const request = {
        requestId: 'bridge-principal',
        sessionId: brandString<SessionId>(draft.sessionId),
        mode: 'queue' as const,
        content: [{ type: 'text' as const, text: 'principal prompt' }],
      }
      expect(await Reflect.apply(prompt, bound, [request, new AbortController().signal])).toEqual({
        accepted: true,
      })
      await waitFor(() => adapterSessionIdOf(root) !== undefined, 'adapter session record')
      const adapterSessionId = adapterSessionIdOf(root)
      if (adapterSessionId === undefined) throw new Error('missing adapter session')
      await liveAgent(ctx, adapterSessionId).whenIdle()
      const events = await storedEvents(ctx, adapterSessionId)
      const firstUserMessage = events.find((event) => event.type === 'user/message')
      expect(
        firstUserMessage?.type === 'user/message' ? firstUserMessage.data.source : undefined,
      ).toMatchObject({
        kind: 'user',
        rpcId: 'bridge-principal',
        principal: { kind: 'user', id: 'remote-a' },
      })
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('deduplicates retried and concurrent adapter draft prompts after commit', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new FakeAdapter('fake-a')
    configureAdapter(adapter)
    let controller: ReturnType<typeof provideSessionController> | undefined
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        controller = provideTestServices(
          prepareCtx,
          env.workspace,
          handles,
          cwdBySession,
          project,
        ).controller
      },
    })
    try {
      const draft = await ctx.agentHub.beginDraftSession(await workspaceOwner(ctx, project))
      await ctx.agentHub.setDraftRuntime(draft.sessionId, {
        kind: 'adapter',
        adapterId: 'fake-a',
      })
      if (controller?.prompt === undefined) throw new Error('missing prompt bridge')
      const request = {
        requestId: 'retry-draft',
        sessionId: brandString<SessionId>(draft.sessionId),
        mode: 'queue' as const,
        content: [{ type: 'text' as const, text: 'hello once' }],
      }
      const results = await Promise.all([
        controller.prompt(request, new AbortController().signal),
        controller.prompt(request, new AbortController().signal),
      ])
      expect(results).toEqual([{ accepted: true }, { accepted: true }])
      await waitFor(() => adapterSessionIdOf(root) !== undefined, 'adapter session record')
      const adapterSessionId = adapterSessionIdOf(root)
      if (adapterSessionId === undefined) throw new Error('missing adapter session')
      await liveAgent(ctx, adapterSessionId).whenIdle()
      expect(await controller.prompt(request, new AbortController().signal)).toEqual({
        accepted: true,
      })
      const shellEvents = await storedEvents(ctx, draft.sessionId)
      expect(shellEvents.some((event) => event.type === 'turn/start')).toBe(false)
      expect(shellEvents.some((event) => event.type === 'user/message')).toBe(false)
      expect(hubTableRecords(root, 'adapter_sessions').size).toBe(1)
      expect((await ctx.agentHub.describe()).drafts).toEqual([])
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('reuses the adapter-committed placeholder for the next draft in the same workspace', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new FakeAdapter('fake-a')
    configureAdapter(adapter)
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project)
      },
    })
    try {
      const owner = await workspaceOwner(ctx, project)
      const draftA = await ctx.agentHub.beginDraftSession(owner)
      await ctx.agentHub.setDraftRuntime(draftA.sessionId, { kind: 'adapter', adapterId: 'fake-a' })
      await ctx.agentHub.handleDraftPrompt(
        {
          requestId: 'pool-a-request',
          sessionId: brandString<SessionId>(draftA.sessionId),
          mode: 'queue',
          content: [{ type: 'text', text: 'a' }],
        },
        new AbortController().signal,
      )
      await waitFor(
        () => hubTableRecords(root, 'adapter_sessions').size === 1,
        'first adapter session',
      )
      const draftB = await ctx.agentHub.beginDraftSession(owner)
      expect(draftB.sessionId).toBe(draftA.sessionId)
      await ctx.agentHub.setDraftRuntime(draftB.sessionId, { kind: 'adapter', adapterId: 'fake-a' })
      await ctx.agentHub.handleDraftPrompt(
        {
          requestId: 'pool-b-request',
          sessionId: brandString<SessionId>(draftB.sessionId),
          mode: 'queue',
          content: [{ type: 'text', text: 'b' }],
        },
        new AbortController().signal,
      )
      await waitFor(
        () => hubTableRecords(root, 'adapter_sessions').size === 2,
        'two adapter sessions',
      )
      const state = await ctx.agentHub.describe()
      expect(state.drafts).toEqual([])
      expect(env.workspace.sessionIds.map(String)).toEqual(
        expect.arrayContaining([
          draftA.sessionId,
          ...hubTableRecords(root, 'adapter_sessions').keys(),
        ]),
      )
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('reuses an existing live workspace-main blank member and resets its current directory', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const other = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new FakeAdapter('fake-a')
    configureAdapter(adapter)
    let services: ReturnType<typeof provideTestServices> | undefined
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        services = provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project)
      },
    })
    if (services === undefined) throw new Error('missing test services')
    try {
      const owner = await workspaceOwner(ctx, project)
      const blankId = brandString<SessionId>('session-workspace-blank')
      const blank = await ctx.agents.create({
        sessionId: blankId,
        meta: { cwd: project },
      })
      handles.push(blank)
      await env.workspace.attachSession(blankId)
      await services.workingDirectory.set(blank.agent, other)
      const before = ctx.agents.list().length
      const draft = await ctx.agentHub.beginDraftSession(owner)
      expect(draft.sessionId).toBe(blankId)
      expect(ctx.agents.list()).toHaveLength(before)
      expect(services.workingDirectory.get(blank.agent.session)).toBe(project)
      expect((await ctx.agentHub.describe()).drafts).toEqual([
        { sessionId: blankId, runtime: { kind: 'dsh' }, owner, config: null },
      ])
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('creates a draft shell when the workspace blank is not reusable', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new FakeAdapter('fake-a')
    configureAdapter(adapter)
    const other = await workspaceDir()
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project)
      },
    })
    try {
      const owner = await workspaceOwner(ctx, project)
      const usedId = brandString<SessionId>('session-started-blank')
      const used = await ctx.agents.create({
        sessionId: usedId,
        meta: { cwd: project },
      })
      handles.push(used)
      used.agent.session.append('turn/start', { turn: 1 })
      await env.workspace.attachSession(usedId)
      const outsideId = brandString<SessionId>('session-outside-blank')
      const outside = await ctx.agents.create({
        sessionId: outsideId,
        meta: { cwd: other },
      })
      handles.push(outside)
      await env.workspace.attachSession(outsideId)
      const draft = await ctx.agentHub.beginDraftSession(owner)
      expect(draft.sessionId).not.toBe(usedId)
      expect(draft.sessionId).not.toBe(outsideId)
      expect(env.workspace.sessionIds.map(String)).toContain(draft.sessionId)
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('wakes a cold blank workspace shell through the projection cache', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const createCalls: { readonly sessionId: string; readonly workspaceId: string | undefined }[] =
      []
    const { ctx } = await mount(root, undefined, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        const { controller } = provideTestServices(
          prepareCtx,
          env.workspace,
          handles,
          cwdBySession,
          project,
        )
        const originalCreate = controller.create
        controller.create = async (request) => {
          if (
            request.sessionId !== undefined &&
            prepareCtx.agents.get(request.sessionId) === undefined
          ) {
            createCalls.push({
              sessionId: String(request.sessionId),
              workspaceId: request.workspaceId,
            })
            const resumed = await prepareCtx.agents.resume({
              resumeSessionId: request.sessionId,
            })
            handles.push(resumed)
            const workspace =
              request.workspaceId === undefined ? undefined : env.registry.get(request.workspaceId)
            if (workspace !== undefined) {
              await workspace.attachSession(resumed.agent.session.header.id)
            }
            return { sessionId: resumed.agent.session.header.id }
          }
          return await originalCreate(request)
        }
      },
    })
    try {
      const coldId = brandString<SessionId>('session-cold-blank')
      const cold = await ctx.agents.create({ sessionId: coldId, meta: { cwd: project } })
      await env.workspace.attachSession(coldId)
      await storedEvents(ctx, coldId)
      await cold.dispose()
      expect(ctx.agents.get(coldId)).toBeUndefined()
      vi.spyOn(ctx.sessionProjections, 'getProjectionsFromCache').mockImplementation((header) =>
        String(header.id) === coldId
          ? {
              asOfSeq: SessionSeq(0),
              values: { sessionListMetadata: { blank: true, lastPromptAt: null } },
              meta: {},
            }
          : undefined,
      )
      const owner = await workspaceOwner(ctx, project)
      const draft = await ctx.agentHub.beginDraftSession(owner)
      expect(draft.sessionId).toBe(coldId)
      expect(createCalls).toEqual([{ sessionId: coldId, workspaceId: env.workspace.id }])
      expect(liveAgent(ctx, coldId).session.header.cwd).toBe(project)
      expect(env.workspace.sessionIds.map(String)).toContain(coldId)
      expect((await ctx.agentHub.describe()).drafts).toEqual([
        { sessionId: coldId, runtime: { kind: 'dsh' }, owner, config: null },
      ])
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('reuses the workspace shell for child and grandchild native drafts', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new FakeAdapter()
    let services: ReturnType<typeof provideTestServices> | undefined
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        services = provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project)
        prepareCtx.llm.registerAdapter(['native-forge'], new StopLlmAdapter())
      },
    })
    if (services === undefined) throw new Error('missing test services')
    const { controller } = services
    if (controller.prompt === undefined) throw new Error('missing prompt bridge')
    try {
      const workspace = { kind: 'workspace' as const, workspaceId: env.workspace.id }
      const parent = await ctx.agentHub.startBlankAgent({
        owner: workspace,
        adapterId: 'fake',
      })
      const child = await ctx.agentHub.startBlankAgent({
        owner: { kind: 'agent', sessionId: parent.sessionId },
        adapterId: 'fake',
      })
      const grandchild = await ctx.agentHub.startBlankAgent({
        owner: { kind: 'agent', sessionId: child.sessionId },
        adapterId: 'fake',
      })
      const shellA = brandString<SessionId>('session-lineage-shell-a')
      const shellB = brandString<SessionId>('session-lineage-shell-b')
      for (const shellId of [shellA, shellB]) {
        const blank = await ctx.agents.create({ sessionId: shellId, meta: { cwd: project } })
        handles.push(blank)
        await env.workspace.attachSession(shellId)
      }
      const childDraft = await ctx.agentHub.beginDraftSession({
        kind: 'agent',
        sessionId: child.sessionId,
      })
      expect([shellA, shellB]).toContain(childDraft.sessionId)
      const childShell = liveAgent(ctx, childDraft.sessionId)
      childShell.model.select({ provider: 'native-forge', model: 'native-model' })
      await controller.prompt(
        {
          requestId: 'child-lineage-draft',
          sessionId: brandString<SessionId>(childDraft.sessionId),
          mode: 'queue',
          content: [{ type: 'text', text: 'child native draft' }],
        },
        new AbortController().signal,
      )
      await childShell.whenIdle()
      expect((await ctx.agentHub.describe()).sessionGroups).toContainEqual({
        sessionId: childDraft.sessionId,
        parentSessionId: child.sessionId,
      })
      expect(env.workspace.sessionIds.map(String)).not.toContain(childDraft.sessionId)
      const grandchildDraft = await ctx.agentHub.beginDraftSession({
        kind: 'agent',
        sessionId: grandchild.sessionId,
      })
      expect(grandchildDraft.sessionId).not.toBe(childDraft.sessionId)
      expect([shellA, shellB]).toContain(grandchildDraft.sessionId)
      const grandchildShell = liveAgent(ctx, grandchildDraft.sessionId)
      grandchildShell.model.select({ provider: 'native-forge', model: 'native-model' })
      await controller.prompt(
        {
          requestId: 'grandchild-lineage-draft',
          sessionId: brandString<SessionId>(grandchildDraft.sessionId),
          mode: 'queue',
          content: [{ type: 'text', text: 'grandchild native draft' }],
        },
        new AbortController().signal,
      )
      await grandchildShell.whenIdle()
      expect((await ctx.agentHub.describe()).sessionGroups).toContainEqual({
        sessionId: grandchildDraft.sessionId,
        parentSessionId: grandchild.sessionId,
      })
      expect(env.workspace.sessionIds.map(String)).not.toContain(grandchildDraft.sessionId)
      expect((await ctx.agentHub.describe()).drafts).toEqual([])
      for (const shellId of [childDraft.sessionId, grandchildDraft.sessionId]) {
        const events = await storedEvents(ctx, shellId)
        expect(events.some((event) => event.type === 'user/message')).toBe(true)
      }
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('does not reuse a dirty shell and archives an interactive draft shell after adapter submit', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new FakeAdapter('fake-a')
    configureAdapter(adapter)
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project)
        prepareCtx.llm.registerAdapter(['native-forge'], new StopLlmAdapter())
      },
    })
    try {
      const blankId = brandString<SessionId>('session-forge-blank')
      const blank = await ctx.agents.create({ sessionId: blankId, meta: { cwd: project } })
      handles.push(blank)
      appendPluginRecord(blank.agent.session, 'plugin:client-ui-forge/worktree', {
        action: 'request',
        from: 'main',
      })
      await env.workspace.attachSession(blankId)
      const parentId = brandString<SessionId>('session-forge-owner')
      const parent = await ctx.agents.create({ sessionId: parentId, meta: { cwd: project } })
      handles.push(parent)
      await env.workspace.attachSession(parentId)
      const draft = await ctx.agentHub.beginDraftSession({
        kind: 'agent',
        sessionId: parentId,
      })
      expect(draft.sessionId).not.toBe(blankId)
      const shell = liveAgent(ctx, draft.sessionId)
      shell.model.select({
        provider: 'native-forge',
        model: 'native-model',
      })
      await ctx.agentHub.setDraftRuntime(draft.sessionId, {
        kind: 'adapter',
        adapterId: 'fake-a',
      })
      const submitted = await ctx.agentHub.submitDraftPrompt(
        {
          requestId: 'agent-forge-draft',
          sessionId: brandString<SessionId>(draft.sessionId),
          mode: 'queue',
          content: [{ type: 'text', text: 'agent first message' }],
        },
        new AbortController().signal,
      )
      expect(submitted.sessionId).not.toBe(draft.sessionId)
      await liveAgent(ctx, submitted.sessionId).whenIdle()
      expect((await ctx.agentHub.describe()).sessionGroups).toContainEqual({
        sessionId: submitted.sessionId,
        parentSessionId: parentId,
      })
      expect(env.registry.archived.has(brandString<SessionId>(draft.sessionId))).toBe(true)
      expect(env.registry.archived.has(blankId)).toBe(false)
      expect(shell.session.snapshotEvents().some((event) => event.type === 'user/message')).toBe(
        false,
      )
      expect(
        pluginRecords(await storedEvents(ctx, blankId), 'plugin:client-ui-forge/worktree').some(
          (record) =>
            typeof record.data === 'object' &&
            record.data !== null &&
            Reflect.get(record.data, 'action') === 'request',
        ),
      ).toBe(true)
      expect((await ctx.agentHub.describe()).drafts).toEqual([])
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('does not reuse another owner adapter draft as a native draft', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new FakeAdapter('fake-a')
    configureAdapter(adapter)
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project)
      },
    })
    try {
      const workspaceDraft = await ctx.agentHub.beginDraftSession(
        await workspaceOwner(ctx, project),
      )
      await ctx.agentHub.setDraftRuntime(workspaceDraft.sessionId, {
        kind: 'adapter',
        adapterId: 'fake-a',
      })
      const ownerId = brandString<SessionId>('session-adapter-owner')
      const owner = await ctx.agents.create({ sessionId: ownerId, meta: { cwd: project } })
      handles.push(owner)
      await env.workspace.attachSession(ownerId)
      const draft = await ctx.agentHub.beginDraftSession({
        kind: 'agent',
        sessionId: ownerId,
      })
      expect(draft.sessionId).not.toBe(workspaceDraft.sessionId)
      expect(
        (await ctx.agentHub.describe()).drafts.find(
          (candidate) => candidate.sessionId === workspaceDraft.sessionId,
        ),
      ).toMatchObject({
        sessionId: workspaceDraft.sessionId,
        runtime: { kind: 'adapter', adapterId: 'fake-a' },
        owner: { kind: 'workspace', workspaceId: env.workspace.id },
      })
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('reuses the workspace shell for a worktree owner draft and commits it in the worktree', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const newWorktree = join(project, '.worktrees', 'feature')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(newWorktree, { recursive: true })
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    let services: ReturnType<typeof provideTestServices> | undefined
    let parentId: SessionId | undefined
    const { ctx } = await mount(root, undefined, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        services = provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project)
        prepareCtx.provide('worktrees', {
          sessionState: (session) =>
            String(session.id) === String(parentId)
              ? {
                  created: {
                    path: newWorktree,
                    branch: 'feature',
                    baseCommit: 'a'.repeat(40),
                    repositoryRoot: project,
                  },
                }
              : { created: null },
        })
        prepareCtx.llm.registerAdapter(['native-forge'], new StopLlmAdapter())
      },
    })
    if (services === undefined) throw new Error('missing test services')
    const { workingDirectory, controller } = services
    if (controller.prompt === undefined) throw new Error('missing prompt bridge')
    try {
      const mainBlankId = brandString<SessionId>('session-main-blank')
      const mainBlank = await ctx.agents.create({
        sessionId: mainBlankId,
        meta: { cwd: project },
      })
      handles.push(mainBlank)
      await env.workspace.attachSession(mainBlankId)
      const ownerId = brandString<SessionId>('session-worktree-owner')
      parentId = ownerId
      const parent = await ctx.agents.create({ sessionId: ownerId, meta: { cwd: project } })
      handles.push(parent)
      await env.workspace.attachSession(ownerId)
      await workingDirectory.set(parent.agent, newWorktree)
      appendPluginRecord(parent.agent.session, 'plugin:worktree/created', {
        path: newWorktree,
        branch: 'feature',
        baseCommit: 'a'.repeat(40),
        repositoryRoot: project,
      })
      const first = await ctx.agentHub.beginDraftSession({
        kind: 'agent',
        sessionId: ownerId,
      })
      expect(first.sessionId).toBe(mainBlankId)
      const shell = liveAgent(ctx, first.sessionId)
      expect(workingDirectory.get(shell.session)).toBe(newWorktree)
      expect(shell.session.header.cwd).toBe(project)
      shell.model.select({
        provider: 'native-forge',
        model: 'native-model',
      })
      const accepted = await controller.prompt(
        {
          requestId: 'worktree-native-draft',
          sessionId: brandString<SessionId>(first.sessionId),
          mode: 'queue',
          content: [{ type: 'text', text: 'worktree native message' }],
        },
        new AbortController().signal,
      )
      expect(accepted).toEqual({ accepted: true })
      await shell.whenIdle()
      expect(shell.session.header.cwd).toBe(project)
      expect(workingDirectory.get(shell.session)).toBe(newWorktree)
      expect(env.workspace.sessionIds.map(String)).not.toContain(first.sessionId)
      expect((await ctx.agentHub.describe()).sessionGroups).toContainEqual({
        sessionId: first.sessionId,
        parentSessionId: ownerId,
      })
      const events = await storedEvents(ctx, first.sessionId)
      expect(
        events.toReversed().find((event) => event.type === 'workspace-root/change')?.data.cwd,
      ).toBe(newWorktree)
      expect(events.some((event) => event.type === 'user/message')).toBe(true)
      const second = await ctx.agentHub.beginDraftSession({
        kind: 'agent',
        sessionId: ownerId,
      })
      expect(second.sessionId).not.toBe(first.sessionId)
      const secondShell = liveAgent(ctx, second.sessionId)
      expect(secondShell.session.header.cwd).toBe(project)
      expect(workingDirectory.get(secondShell.session)).toBe(newWorktree)
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('resets the shell current directory when claiming an agent draft for its workspace', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const newWorktree = join(project, '.worktrees', 'claim-dir')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(newWorktree, { recursive: true })
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    let services: ReturnType<typeof provideTestServices> | undefined
    let parentId: SessionId | undefined
    const { ctx } = await mount(root, undefined, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        services = provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project)
        prepareCtx.provide('worktrees', {
          sessionState: (session) =>
            String(session.id) === String(parentId)
              ? {
                  created: {
                    path: newWorktree,
                    branch: 'claim-dir',
                    baseCommit: 'b'.repeat(40),
                    repositoryRoot: project,
                  },
                }
              : { created: null },
        })
      },
    })
    if (services === undefined) throw new Error('missing test services')
    try {
      const ownerId = brandString<SessionId>('session-claim-dir-owner')
      parentId = ownerId
      const parent = await ctx.agents.create({ sessionId: ownerId, meta: { cwd: project } })
      handles.push(parent)
      await env.workspace.attachSession(ownerId)
      await services.workingDirectory.set(parent.agent, newWorktree)
      appendPluginRecord(parent.agent.session, 'plugin:worktree/created', {
        path: newWorktree,
        branch: 'claim-dir',
        baseCommit: 'b'.repeat(40),
        repositoryRoot: project,
      })
      const draft = await ctx.agentHub.beginDraftSession({
        kind: 'agent',
        sessionId: ownerId,
      })
      const shell = liveAgent(ctx, draft.sessionId)
      expect(shell.session.header.cwd).toBe(project)
      expect(services.workingDirectory.get(shell.session)).toBe(newWorktree)
      const claimed = await ctx.agentHub.claimDraftWorkspace(draft.sessionId, env.workspace.id)
      expect(claimed).toMatchObject({
        sessionId: draft.sessionId,
        owner: { kind: 'workspace', workspaceId: env.workspace.id },
        runtime: { kind: 'dsh' },
        config: null,
      })
      expect(services.workingDirectory.get(shell.session)).toBe(project)
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('keeps an existing Agent draft unchanged when native create reuses its session id', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new FakeAdapter('fake-a')
    configureAdapter(adapter)
    let controller: ReturnType<typeof provideSessionController> | undefined
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        controller = provideTestServices(
          prepareCtx,
          env.workspace,
          handles,
          cwdBySession,
          project,
        ).controller
      },
    })
    try {
      const ownerId = brandString<SessionId>('session-native-claim-owner')
      const owner = await ctx.agents.create({ sessionId: ownerId, meta: { cwd: project } })
      handles.push(owner)
      await env.workspace.attachSession(ownerId)
      const draft = await ctx.agentHub.beginDraftSession({
        kind: 'agent',
        sessionId: ownerId,
      })
      await ctx.agentHub.setDraftRuntime(draft.sessionId, { kind: 'adapter', adapterId: 'fake-a' })
      const configured = await ctx.agentHub.configureDraft(draft.sessionId, {
        model: 'other-model',
        mode: 'plan',
      })
      if (controller === undefined) throw new Error('missing session controller')
      await controller.create({
        sessionId: brandString<SessionId>(draft.sessionId),
        workspaceId: env.workspace.id,
      })
      expect(
        (await ctx.agentHub.describe()).drafts.find(
          (candidate) => candidate.sessionId === draft.sessionId,
        ),
      ).toEqual(configured)
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('does not reuse a committed draft request id for another native session', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const otherProject = await workspaceDir()
    const registry = testWorkspaceRegistry({
      workspaces: [
        { id: 'workspace-project', path: project, title: 'Project' },
        { id: 'workspace-other', path: otherProject, title: 'Other' },
      ],
      createId: (path) => 'workspace-' + path,
    })
    const projectWorkspace = registry.workspaces[0]
    if (projectWorkspace === undefined) throw new Error('missing test workspace')
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new FakeAdapter('fake-a')
    configureAdapter(adapter)
    let controller: ReturnType<typeof provideSessionController> | undefined
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: registry,
      prepare: async (prepareCtx) => {
        controller = provideTestServices(
          prepareCtx,
          projectWorkspace,
          handles,
          cwdBySession,
          project,
        ).controller
        prepareCtx.llm.registerAdapter(['native-forge'], new StopLlmAdapter())
      },
    })
    try {
      const projectOwner = await workspaceOwner(ctx, project)
      const otherOwner = await workspaceOwner(ctx, otherProject)
      const adapterDraft = await ctx.agentHub.beginDraftSession(projectOwner)
      await ctx.agentHub.setDraftRuntime(adapterDraft.sessionId, {
        kind: 'adapter',
        adapterId: 'fake-a',
      })
      if (controller?.prompt === undefined) throw new Error('missing prompt bridge')
      await controller.prompt(
        {
          requestId: 'shared-request-id',
          sessionId: brandString<SessionId>(adapterDraft.sessionId),
          mode: 'queue',
          content: [{ type: 'text', text: 'adapter message' }],
        },
        new AbortController().signal,
      )
      await waitFor(() => adapterSessionIdOf(root) !== undefined, 'adapter launch')
      const adapterSessionId = adapterSessionIdOf(root)
      if (adapterSessionId === undefined) throw new Error('missing adapter session')
      await liveAgent(ctx, adapterSessionId).whenIdle()

      const nativeDraft = await ctx.agentHub.beginDraftSession(otherOwner)
      expect(nativeDraft.sessionId).not.toBe(adapterDraft.sessionId)
      const nativeAgent = liveAgent(ctx, nativeDraft.sessionId)
      nativeAgent.model.select({ provider: 'native-forge', model: 'native-model' })
      if (controller?.prompt === undefined) throw new Error('missing prompt bridge')
      const accepted = await controller.prompt(
        {
          requestId: 'shared-request-id',
          sessionId: brandString<SessionId>(nativeDraft.sessionId),
          mode: 'queue',
          content: [{ type: 'text', text: 'native message with same request id' }],
        },
        new AbortController().signal,
      )
      expect(accepted).toEqual({ accepted: true })
      await nativeAgent.whenIdle()
      expect((await ctx.agentHub.describe()).drafts).toEqual([])
      expect(adapterSessionIdOf(root)).toBe(adapterSessionId)
      const nativeEvents = await storedEvents(ctx, nativeDraft.sessionId)
      expect(nativeEvents.some((event) => event.type === 'user/message')).toBe(true)
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('hides DSH commands in adapter sessions and drafts while keeping adapter commands', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    const adapter = new ResumeWritingAdapter('fake-a')
    configureAdapter(adapter)
    adapter.capabilities = { ...adapter.capabilities, commands: true, skills: true }
    adapter.commandList = [{ name: 'review', description: 'Review target' }]
    adapter.skillList = [{ name: 'helper', description: 'Helper skill' }]
    let dshCommandRuns = 0
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        provideTestServices(prepareCtx, env.workspace, handles, cwdBySession, project)
      },
    })
    try {
      ctx.commands.register({
        name: 'dsh-only',
        description: 'DSH host command',
        handler: () => {
          dshCommandRuns += 1
          return { kind: 'success' }
        },
      })
      const draft = await ctx.agentHub.beginDraftSession(await workspaceOwner(ctx, project))
      const placeholder = ctx.agents.get(brandString<SessionId>(draft.sessionId))
      if (placeholder === undefined) throw new Error('missing placeholder agent')
      expect(ctx.commands.list(placeholder).map((command) => command.name)).toContain('dsh-only')
      expect(
        await ctx.commands.execute(placeholder, '/dsh-only', [], new AbortController().signal),
      ).toBeDefined()
      expect(dshCommandRuns).toBe(1)
      await ctx.agentHub.setDraftRuntime(draft.sessionId, { kind: 'adapter', adapterId: 'fake-a' })
      expect(ctx.commands.list(placeholder)).toEqual([])
      expect(ctx.commands.find(placeholder, 'dsh-only')).toBeUndefined()
      expect(
        await ctx.commands.execute(placeholder, '/dsh-only', [], new AbortController().signal),
      ).toBeUndefined()
      expect(dshCommandRuns).toBe(1)
      await ctx.agentHub.handleDraftPrompt(
        {
          requestId: 'commands-draft-request',
          sessionId: brandString<SessionId>(draft.sessionId),
          mode: 'queue',
          content: [{ type: 'text', text: 'start' }],
        },
        new AbortController().signal,
      )
      await waitFor(() => adapterSessionIdOf(root) !== undefined, 'adapter session record')
      const adapterSessionId = adapterSessionIdOf(root)
      if (adapterSessionId === undefined) throw new Error('missing adapter session')
      const agent = liveAgent(ctx, adapterSessionId)
      await agent.whenIdle()
      expect(ctx.commands.list(agent).map((command) => command.name)).toEqual(['helper', 'review'])
      expect(ctx.commands.find(agent, 'dsh-only')).toBeUndefined()
      expect(ctx.commands.find(agent, 'review')?.name).toBe('review')
      expect(
        await ctx.commands.execute(agent, '/dsh-only', [], new AbortController().signal),
      ).toBeUndefined()
      expect(dshCommandRuns).toBe(1)
    } finally {
      await disposeHarness(ctx, handles)
    }
  })
})
