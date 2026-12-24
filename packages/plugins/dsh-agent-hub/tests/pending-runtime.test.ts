/** 草稿会话测试：空白 DSH 占位、运行时配置目录、回车创建 adapter 会话与 Forge 工作树。 */

import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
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
        pluginRecords(placeholderEvents, 'plugin:client-ui-forge/worktree').some(
          (record) =>
            typeof record.data === 'object' &&
            record.data !== null &&
            Reflect.get(record.data, 'action') === 'cancel',
        ),
      ).toBe(false)
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('defers native draft commit until pre-step creates the forge worktree', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const newWorktree = join(project, '.worktrees', 'native-pre-step')
    const env = createWorkspaceEnv(project)
    const handles: AgentHandle[] = []
    const cwdBySession = new Map<string, string>()
    let nativeHandle: AgentHandle | undefined
    let workingDirectory: TestWorkingDirectory | undefined
    const { ctx } = await mount(root, undefined, {
      workspaceRegistry: env.registry,
      prepare: async (prepareCtx) => {
        workingDirectory = provideTestServices(
          prepareCtx,
          env.workspace,
          handles,
          cwdBySession,
          project,
          (handle) => {
            nativeHandle = handle
          },
        ).workingDirectory
        prepareCtx.llm.registerAdapter(['native-forge'], new StopLlmAdapter())
      },
    })
    const { mkdir } = await import('node:fs/promises')
    await mkdir(newWorktree, { recursive: true })
    try {
      const pending = await ctx.agentHub.beginDraftSession(await workspaceOwner(ctx, project))
      const handle = nativeHandle
      if (handle === undefined || workingDirectory === undefined)
        throw new Error('missing native fixture')
      handle.agent.model.select({ provider: 'native-forge', model: 'native-model' })
      appendPluginRecord(handle.agent.session, 'plugin:client-ui-forge/worktree', {
        action: 'request',
        from: 'main',
      })
      ctx.on('agent/pre-step', async ({ agent }, next) => {
        await workingDirectory!.set(agent, newWorktree)
        appendPluginRecord(agent.session, 'plugin:worktree/created', {
          path: newWorktree,
          branch: 'native-pre-step',
          baseCommit: 'e'.repeat(40),
          repositoryRoot: project,
        })
        return await next()
      })
      handle.agent.followup(userMessage('native first message'))
      await handle.agent.whenIdle()
      expect((await ctx.agentHub.describe()).drafts).toEqual([])
      expect(env.workspace.sessionIds.map(String)).toContain(pending.sessionId)
      const events = await storedEvents(ctx, pending.sessionId)
      expect(
        events.toReversed().find((event) => event.type === 'workspace-root/change')?.data.cwd,
      ).toBe(newWorktree)
    } finally {
      await disposeHarness(ctx, handles)
    }
  })

  it('waits for a pending runtime switch before routing the draft prompt', async () => {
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
      const draft = await ctx.agentHub.beginDraftSession(await workspaceOwner(ctx, project))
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
      const nativeAgent = ctx.agents.get(brandString<SessionId>(nativeDraft.sessionId))
      if (nativeAgent === undefined) throw new Error('missing native draft agent')
      nativeAgent.model.select({ provider: 'native-forge', model: 'native-model' })
      expect(
        await controller.prompt(
          {
            requestId: 'shared-request-id',
            sessionId: brandString<SessionId>(nativeDraft.sessionId),
            mode: 'queue',
            content: [{ type: 'text', text: 'native message with same request id' }],
          },
          new AbortController().signal,
        ),
      ).toEqual({ accepted: true })
      await nativeAgent.whenIdle()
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
