/** Workspace/session_group 归属下的原生 DSH 会话管理工具集成测试。 */

import { afterEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  LlmAdapter,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type ReasoningEffortId,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import {
  cleanupRoots,
  ensureWorkspace,
  liveAgent,
  mount,
  provideWorkingDirectory,
  storedEvents,
  waitFor,
  workspaceDir,
  type ContentBlock,
  type HostTestContext,
} from './support/hub-harness.ts'

afterEach(cleanupRoots)

let toolCounter = 0
const requireFromSessionController = createRequire(
  createRequire(import.meta.url).resolve('@deepseek-ai/dsh-api-session-controller'),
)
const sessionQueryModule: unknown = requireFromSessionController('@deepseek-ai/dsh-session-query')
function isSessionQueryErrorConstructor(
  value: unknown,
): value is new (message: string, code: string) => Error {
  return typeof value === 'function'
}
function sessionQueryErrorConstructor(): new (message: string, code: string) => Error {
  if (typeof sessionQueryModule !== 'object' || sessionQueryModule === null) {
    throw new Error('session-query module has an unsupported shape')
  }
  const constructor = Reflect.get(sessionQueryModule, 'SessionQueryError')
  if (!isSessionQueryErrorConstructor(constructor)) {
    throw new Error('session-query module has no SessionQueryError')
  }
  return constructor
}
const SessionQueryError = sessionQueryErrorConstructor()

class TestLlmAdapter extends LlmAdapter {
  readonly held: { readonly options: GenerateOptions; readonly release: () => void }[] = []
  hold = false

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (this.hold) {
      await new Promise<void>((resolve) => {
        this.held.push({ options, release: resolve })
        options.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      reasoning: { efforts: [{ id: brandString<ReasoningEffortId>('high'), name: 'High' }] },
    })
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    if (provider === 'native-a') {
      return Promise.resolve([
        { provider, id: 'model-1', name: 'model-1' },
        { provider, id: 'model-2', name: 'model-2' },
        { provider, id: 'family/model-1', name: 'family/model-1' },
      ])
    }
    if (provider === 'native-b') {
      return Promise.resolve([{ provider, id: 'model-2', name: 'model-2' }])
    }
    return Promise.resolve([])
  }
}

interface PresetMount {
  readonly id: string
  readonly agentCtx: unknown
}

interface NativeFixture {
  readonly ctx: HostTestContext
  readonly adapter: TestLlmAdapter
  readonly handles: AgentHandle[]
  readonly workspaceId: string
  readonly sessionId: string
  readonly cwd: string
  readonly sender: Agent
  readonly presetResolves: (string | undefined)[]
  readonly presetMounts: PresetMount[]
  readonly lookupCalls: SessionId[]
  dispose: () => Promise<void>
}

interface FixtureOptions {
  readonly withController?: boolean
  readonly wake?: boolean
  readonly withDefaultModel?: boolean
  readonly prepare?: (ctx: Context) => void | Promise<void>
}

function agentPresetOf(header: SessionHeader, events: readonly SessionEvent[]): string | null {
  let preset = header.agentPreset ?? null
  for (const event of events) {
    if ((event.type as string) !== 'agent-preset/selected') continue
    const data: unknown = event.data
    if (
      typeof data === 'object' &&
      data !== null &&
      'agentPreset' in data &&
      typeof data.agentPreset === 'string'
    ) {
      preset = data.agentPreset
    }
  }
  return preset
}

async function mountNativeFixture(options: FixtureOptions = {}): Promise<NativeFixture> {
  const root = await workspaceDir()
  const cwd = await workspaceDir()
  const provider = 'native-a'
  const model = 'model-1'
  const withController = options.withController ?? true
  const wake = options.wake ?? withController
  const adapter = new TestLlmAdapter()
  const handles: AgentHandle[] = []
  const presetResolves: (string | undefined)[] = []
  const presetMounts: PresetMount[] = []
  const lookupCalls: SessionId[] = []
  const targetId = brandString<SessionId>('session-native-target')
  const senderId = brandString<SessionId>('session-native-sender')
  const mounted = await mount(root, undefined, {
    prepare: async (prepareCtx) => {
      prepareCtx.llm.registerAdapter(['native-a', 'native-b'], adapter)
      prepareCtx.provide('shell', {
        sandboxMode: 'workspace-write',
        resolve() {
          throw new Error('native test does not execute shell')
        },
        run() {
          throw new Error('native test does not execute shell')
        },
        start() {
          throw new Error('native test does not execute shell')
        },
      })
      await prepareCtx.plugin(PermissionPresetService, {})
      await prepareCtx.plugin(SessionTitleService, {
        fallbackMaxWords: 5,
        fallbackMaxBytes: 40,
        maxTitleBytes: 80,
      })
      if (options.withDefaultModel !== false) {
        prepareCtx.provide('agentDefaultModel', {
          currentSelection: () => ({ provider, model }),
          saveSelection: async () => {},
        })
      }
      prepareCtx.provide('agentPresets', {
        resolve: async (id?: string) => {
          presetResolves.push(id)
          return { id: id ?? 'native-default-preset' }
        },
        mount: async (agentCtx: unknown, id: string) => {
          presetMounts.push({ id, agentCtx })
        },
        presetForSession: (session: {
          readonly header: SessionHeader
          snapshotEvents: () => readonly SessionEvent[]
        }) => agentPresetOf(session.header, session.snapshotEvents()),
        select: async () => {},
      })
      if (withController) {
        const resolvers = new Map<string, (sessionId: SessionId) => unknown>()
        prepareCtx.provide('typert', {
          resources: { register: () => () => {} },
          contexts: { configureHost: () => () => {} },
          lookups: {
            configure: (key: string, resolver: (sessionId: SessionId) => unknown) => {
              resolvers.set(key, resolver)
              return () => {
                resolvers.delete(key)
              }
            },
            get: (key: string) => {
              const resolver = resolvers.get(key)
              if (resolver === undefined) return undefined
              return {
                resolve: (sessionId: SessionId) => {
                  lookupCalls.push(sessionId)
                  return resolver(sessionId)
                },
              }
            },
          },
        })
        prepareCtx.provide('typertGateway', { getPendingRemoteEvents: () => [] })
        prepareCtx.provide('fileUploads', { registerAgentResolver: () => () => {} })
        prepareCtx.provide('remoteAccess', { allows: () => true })
        prepareCtx.provide('sessionQuery', {
          observeSession: async (sessionId: SessionId) => {
            const live = prepareCtx.sessions.get(sessionId)
            let header: SessionHeader
            let events: readonly SessionEvent[]
            if (live !== undefined) {
              header = live.header
              events = live.snapshotEvents()
            } else {
              try {
                const data = await prepareCtx.sessionData.open(sessionId, { mode: 'read' })
                header = data.header
                events = await data.readEvents()
              } catch {
                throw new SessionQueryError(
                  'session "' + String(sessionId) + '" not found',
                  'SESSION_QUERY_SESSION_NOT_FOUND',
                )
              }
            }
            return {
              header,
              events,
              cursor: events.at(-1)?.seq ?? -1,
              data: { readEvents: async () => events },
              projections: { values: { agentPreset: agentPresetOf(header, events) } },
              [Symbol.dispose]() {},
            }
          },
          getListMetadata: () => ({ blank: false }),
          listSessions: async () => [],
          traceSession: async () => ({}),
        })
        prepareCtx.provide('connection', { fetch: { register: () => () => {} } })
        prepareCtx.provide('fs', {
          resolve: async (path: string) => path,
          processPath: (path: string) => path,
        })
        provideWorkingDirectory(prepareCtx, {
          fallback: cwd,
          includeDefaultDirectory: true,
          includeEnsure: true,
        })
        await prepareCtx.plugin(SessionController, {})
      }
      if (options.prepare !== undefined) await options.prepare(prepareCtx)
      const target = await prepareCtx.agents.create({
        sessionId: targetId,
        meta: { cwd, agentPreset: 'native-preset' },
      })
      target.agent.session.append('turn/start', { turn: 1 })
      target.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await target.dispose()
      await prepareCtx.sessionPersistence.flush()
    },
  })
  const workspace = await ensureWorkspace(mounted.ctx, cwd)
  await workspace.attachSession(targetId)
  const senderHandle = await mounted.ctx.agents.create({
    sessionId: senderId,
    meta: { cwd },
    agentOptions: { provider, model },
  })
  handles.push(senderHandle)
  if (wake) {
    const typert: unknown = mounted.ctx.get('typert')
    const providerLookup =
      typeof typert === 'object' &&
      typert !== null &&
      'lookups' in typert &&
      typeof typert.lookups === 'object' &&
      typert.lookups !== null &&
      'get' in typert.lookups &&
      typeof typert.lookups.get === 'function'
        ? typert.lookups.get('agent')
        : undefined
    if (
      typeof providerLookup !== 'object' ||
      providerLookup === null ||
      !('resolve' in providerLookup) ||
      typeof providerLookup.resolve !== 'function'
    ) {
      throw new Error('missing agent lookup for fixture wake')
    }
    await providerLookup.resolve(targetId)
  }
  return {
    ctx: mounted.ctx,
    adapter,
    handles,
    workspaceId: workspace.id,
    sessionId: String(targetId),
    cwd,
    sender: senderHandle.agent,
    presetResolves,
    presetMounts,
    lookupCalls,
    dispose: async () => {
      for (const handle of handles) await handle.dispose()
      await mounted.ctx.fiber.dispose()
    },
  }
}

function expectRecord(value: unknown, label = 'record'): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('expected ' + label + ' to be an object')
  }
  return Object.fromEntries(Object.entries(value))
}

function expectArray(value: unknown, label = 'array'): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected ' + label + ' to be an array')
  return value
}

function expectRecords(value: unknown, label = 'records'): Record<string, unknown>[] {
  return expectArray(value, label).map((item) => expectRecord(item, label + ' item'))
}

function blocksText(blocks: readonly ContentBlock[]): string {
  return blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
}

async function runHubTool(
  ctx: Context,
  name: string,
  args: Record<string, unknown>,
  agent?: Agent,
) {
  const batch = await ctx.tools.execute({
    signal: new AbortController().signal,
    ...(agent === undefined ? {} : { agent }),
    calls: [
      {
        type: 'tool-call',
        id: brandString<ToolCallId>('native-tool-' + String(++toolCounter)),
        name,
        arguments: JSON.stringify(args),
      },
    ],
  })
  const outcome = batch.results[0]
  if (outcome === undefined) throw new Error('missing tool outcome')
  return outcome.result
}

async function callHubTool(
  ctx: Context,
  name: string,
  args: Record<string, unknown>,
  agent?: Agent,
): Promise<unknown> {
  const result = await runHubTool(ctx, name, args, agent)
  if (result.isError) throw new Error(result.error.message)
  if (typeof result.value !== 'string') throw new Error('expected JSON string tool output')
  const parsed: unknown = JSON.parse(result.value)
  return parsed
}

async function callHubToolError(
  ctx: Context,
  name: string,
  args: Record<string, unknown>,
  agent?: Agent,
): Promise<string> {
  const result = await runHubTool(ctx, name, args, agent)
  if (!result.isError) throw new Error('expected tool failure from ' + name)
  return result.error.message
}

describe('native session management tools', () => {
  it('lists, reads, configures, sends to, and reports activity for bound native sessions', async () => {
    const fixture = await mountNativeFixture()
    try {
      const initial = expectRecord(await callHubTool(fixture.ctx, 'hub_list_agents', {}))
      const initialAgents = expectRecords(initial['agents'])
      expect(initialAgents.find((agent) => agent['sessionId'] === fixture.sessionId)).toMatchObject(
        {
          sessionId: fixture.sessionId,
          adapterId: null,
          parentSessionId: null,
          workspaceId: fixture.workspaceId,
          status: 'idle',
          cwd: fixture.cwd,
          model: 'model-1',
          archived: false,
        },
      )
      expect(initialAgents.some((agent) => agent['sessionId'] === String(fixture.sender.id))).toBe(
        false,
      )

      const state = expectRecord(
        await callHubTool(fixture.ctx, 'hub_session_state', { sessionId: fixture.sessionId }),
      )
      expect(state).toMatchObject({
        sessionId: fixture.sessionId,
        runtime: 'dsh',
        adapterId: null,
        parentSessionId: null,
        workspaceId: fixture.workspaceId,
        status: 'idle',
        archived: false,
        config: { model: 'model-1', reasoningEffort: null, mode: 'workspace-write' },
      })

      const configured = expectRecord(
        await callHubTool(fixture.ctx, 'hub_configure_agent', {
          sessionId: fixture.sessionId,
          title: 'Native Plan',
          model: 'model-2',
          reasoningEffort: 'high',
          mode: 'danger-full-access',
        }),
      )
      expect(configured).toMatchObject({
        sessionId: fixture.sessionId,
        title: 'Native Plan',
        adapterId: null,
        parentSessionId: null,
        workspaceId: fixture.workspaceId,
        status: 'idle',
        cwd: fixture.cwd,
        config: {
          model: 'model-2',
          reasoningEffort: 'high',
          mode: 'danger-full-access',
        },
      })
      const target = liveAgent(fixture.ctx, fixture.sessionId)
      expect(target.model.current()).toMatchObject({
        provider: 'native-a',
        model: 'model-2',
        reasoningEffort: 'high',
      })
      expect(fixture.ctx.permissionPresets.current(target.session)).toBe('danger-full-access')
      expect(
        await callHubToolError(fixture.ctx, 'hub_configure_agent', {
          sessionId: fixture.sessionId,
          providerOptions: {},
        }),
      ).toContain('providerOptions')
      expect(
        await callHubToolError(fixture.ctx, 'hub_revert_agent', {
          sessionId: fixture.sessionId,
          messageId: 'missing',
        }),
      ).toContain('no adapter session record')

      const sent = expectRecord(
        await callHubTool(
          fixture.ctx,
          'hub_send_message',
          {
            sessionId: fixture.sessionId,
            text: 'hello native',
          },
          fixture.sender,
        ),
      )
      expect(sent).toMatchObject({ disposition: 'started', status: 'running', resumed: false })
      await target.whenIdle()
      const events = await storedEvents(fixture.ctx, fixture.sessionId)
      const delivered = events.findLast(
        (event) =>
          event.type === 'user/message' && blocksText(event.data.content).includes('hello native'),
      )
      if (delivered?.type !== 'user/message') throw new Error('missing delivered native message')
      expect(delivered.data.source).toEqual({
        kind: 'agent-message',
        form: 'relay',
        senderSessionId: fixture.sender.id,
      })
      expect(blocksText(delivered.data.content)).toContain(
        'Session ' + String(fixture.sender.id) + ' sent a message: ',
      )

      const activity = expectRecord(
        await callHubTool(fixture.ctx, 'hub_session_activity', {
          sessionId: fixture.sessionId,
        }),
      )
      const entries = expectRecords(activity['entries'], 'entries')
      expect(
        entries.some(
          (entry) =>
            entry['kind'] === 'message' &&
            typeof entry['text'] === 'string' &&
            entry['text'].includes('hello native') &&
            entry['senderSessionId'] === String(fixture.sender.id),
        ),
      ).toBe(true)
      expect(
        entries.some((entry) => entry['kind'] === 'turn-end' && entry['reason'] === 'completed'),
      ).toBe(true)

      expect(
        await callHubToolError(fixture.ctx, 'hub_session_state', {
          sessionId: 'session-missing',
        }),
      ).toMatch(/not found/)
      expect(
        await callHubToolError(fixture.ctx, 'hub_session_activity', {
          sessionId: 'session-missing',
        }),
      ).toMatch(/not found/)
    } finally {
      await fixture.dispose()
    }
  })

  it('lists cold native sessions and wakes them through the typert agent lookup with preset mount', async () => {
    const fixture = await mountNativeFixture({ wake: false })
    try {
      expect(fixture.ctx.agents.get(brandString<SessionId>(fixture.sessionId))).toBeUndefined()
      expect(fixture.presetMounts).toHaveLength(0)

      const listed = expectRecord(
        await callHubTool(fixture.ctx, 'hub_list_agents', { statuses: ['cold'] }),
      )
      expect(
        expectRecords(listed['agents']).find((agent) => agent['sessionId'] === fixture.sessionId),
      ).toMatchObject({
        adapterId: null,
        status: 'cold',
        parentSessionId: null,
        workspaceId: fixture.workspaceId,
      })
      const state = expectRecord(
        await callHubTool(fixture.ctx, 'hub_session_state', {
          sessionId: fixture.sessionId,
        }),
      )
      expect(state).toMatchObject({
        runtime: 'dsh',
        adapterId: null,
        status: 'cold',
        parentSessionId: null,
        workspaceId: fixture.workspaceId,
        config: {
          model: null,
          reasoningEffort: null,
          mode: 'workspace-write',
        },
      })

      const sent = expectRecord(
        await callHubTool(
          fixture.ctx,
          'hub_send_message',
          {
            sessionId: fixture.sessionId,
            text: 'wake native',
          },
          fixture.sender,
        ),
      )
      expect(sent).toMatchObject({ disposition: 'started', resumed: true })
      expect(fixture.lookupCalls).toContain(brandString<SessionId>(fixture.sessionId))
      expect(fixture.presetMounts.at(-1)).toMatchObject({ id: 'native-preset' })
      const target = liveAgent(fixture.ctx, fixture.sessionId)
      expect(fixture.presetMounts.at(-1)?.agentCtx).toBe(target.ctx)
      expect(target.model.current()).toMatchObject({ provider: 'native-a', model: 'model-1' })
      await target.whenIdle()
    } finally {
      await fixture.dispose()
    }
  })

  it('wakes a cold native session with the saved preset and default model without typert', async () => {
    const fixture = await mountNativeFixture({ withController: false, wake: false })
    try {
      expect(fixture.ctx.agents.get(brandString<SessionId>(fixture.sessionId))).toBeUndefined()
      expect(fixture.presetMounts).toHaveLength(0)
      const sent = expectRecord(
        await callHubTool(
          fixture.ctx,
          'hub_send_message',
          {
            sessionId: fixture.sessionId,
            text: 'fallback wake',
          },
          fixture.sender,
        ),
      )
      expect(sent).toMatchObject({ disposition: 'started', resumed: true })
      expect(fixture.presetResolves).toContain('native-preset')
      expect(fixture.presetMounts.at(-1)).toMatchObject({ id: 'native-preset' })
      const target = liveAgent(fixture.ctx, fixture.sessionId)
      expect(fixture.presetMounts.at(-1)?.agentCtx).toBe(target.ctx)
      expect(target.model.current()).toMatchObject({ provider: 'native-a', model: 'model-1' })
      await target.whenIdle()
    } finally {
      await fixture.dispose()
    }
  })

  it('starts a native DSH session through hub_start_agent with runtime dsh', async () => {
    const fixture = await mountNativeFixture({ withController: false, wake: false })
    try {
      const started = expectRecord(
        await callHubTool(
          fixture.ctx,
          'hub_start_agent',
          {
            runtime: { kind: 'dsh' },
            message: 'start native task',
            title: 'Started Native',
            owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
            model: 'native-b/model-2',
            reasoningEffort: 'high',
            mode: 'danger-full-access',
            agentPreset: 'native-preset',
          },
          fixture.sender,
        ),
      )
      const sessionId = started['sessionId']
      if (typeof sessionId !== 'string') throw new Error('missing started session id')
      expect(started).toMatchObject({
        sessionId,
        adapterId: null,
        parentSessionId: null,
        status: 'running',
        model: 'model-2',
        cwd: fixture.cwd,
        createdBy: String(fixture.sender.id),
      })
      const target = liveAgent(fixture.ctx, sessionId)
      await target.whenIdle()
      expect(target.model.current()).toMatchObject({
        provider: 'native-b',
        model: 'model-2',
        reasoningEffort: 'high',
      })
      expect(fixture.ctx.permissionPresets.current(target.session)).toBe('danger-full-access')
      expect(
        fixture.presetMounts.some(
          (entry) => entry.id === 'native-preset' && entry.agentCtx === target.ctx,
        ),
      ).toBe(true)
      const events = await storedEvents(fixture.ctx, sessionId)
      expect(
        events.some(
          (event) => event.type === 'session/title' && event.data.title === 'Started Native',
        ),
      ).toBe(true)
      expect(
        events.some(
          (event) =>
            event.type === 'user/message' &&
            blocksText(event.data.content).includes('start native task'),
        ),
      ).toBe(true)
      const listed = expectRecord(
        await callHubTool(fixture.ctx, 'hub_list_agents', {
          parentSessionId: null,
        }),
      )
      expect(
        expectRecords(listed['agents']).find((agent) => agent['sessionId'] === sessionId),
      ).toMatchObject({
        adapterId: null,
        title: 'Started Native',
        createdBy: String(fixture.sender.id),
        model: 'model-2',
      })

      const emptyCwd = await workspaceDir()
      const emptyWorkspace = await ensureWorkspace(fixture.ctx, emptyCwd)
      expect(
        await callHubToolError(fixture.ctx, 'hub_start_agent', {
          runtime: { kind: 'dsh' },
          message: 'bad preset',
          owner: { kind: 'workspace', workspaceId: emptyWorkspace.id },
          mode: 'missing-preset',
        }),
      ).toContain('unknown preset')
      expect(emptyWorkspace.sessionIds).toEqual([])

      const newCwd = await workspaceDir()
      const newWorkspace = await ensureWorkspace(fixture.ctx, newCwd)
      const fromCwd = expectRecord(
        await callHubTool(
          fixture.ctx,
          'hub_start_agent',
          {
            runtime: { kind: 'dsh' },
            message: 'new workspace task',
            owner: { kind: 'workspace', workspaceId: newWorkspace.id },
            title: 'New Workspace Native',
          },
          fixture.sender,
        ),
      )
      expect(fromCwd).toMatchObject({
        adapterId: null,
        parentSessionId: null,
      })
      await liveAgent(fixture.ctx, String(fromCwd['sessionId'])).whenIdle()
      expect(newWorkspace.sessionIds).toContain(
        brandString<SessionId>(String(fromCwd['sessionId'])),
      )

      const badCwd = await workspaceDir()
      const badWorkspace = await ensureWorkspace(fixture.ctx, badCwd)
      expect(
        await callHubToolError(fixture.ctx, 'hub_start_agent', {
          runtime: { kind: 'dsh' },
          message: 'bad model',
          owner: { kind: 'workspace', workspaceId: badWorkspace.id },
          model: 'missing-provider/missing-model',
        }),
      ).toContain('unavailable for provider')
      expect(badWorkspace.sessionIds).toEqual([])
    } finally {
      await fixture.dispose()
    }
  })

  it('starts a native DSH session in a requested worktree and waits for creation', async () => {
    const worktreePath = await workspaceDir()
    let repositoryRoot = ''
    let state: {
      request: { from: string | null; name: string | null } | null
      created: {
        path: string
        branch: string
        from: string | null
        baseCommit: string
        repositoryRoot: string
      } | null
      failure: { message: string } | null
    } = { request: null, created: null, failure: null }
    const requests: { from: string | null; name: string | null }[] = []
    const fixture = await mountNativeFixture({
      withController: false,
      wake: false,
      prepare: (prepareCtx) => {
        prepareCtx.provide('worktrees', {
          sessionState: () => state,
          request: async (session, from, name) => {
            requests.push({ from, name })
            state = { request: { from, name }, created: null, failure: null }
            appendPluginRecord(session, 'plugin:worktree/request', {
              action: 'request',
              from,
              ...(name === null ? {} : { name }),
            })
          },
        })
        prepareCtx.on('agent/pre-step', async ({ agent }, next) => {
          if (state.request !== null && state.created === null) {
            const created = {
              path: worktreePath,
              branch: 'native-wt',
              from: state.request.from,
              baseCommit: 'b'.repeat(40),
              repositoryRoot,
            }
            agent.session.append('workspace-root/change', { cwd: worktreePath })
            appendPluginRecord(agent.session, 'plugin:worktree/created', {
              path: created.path,
              branch: created.branch,
              baseCommit: created.baseCommit,
              repositoryRoot: created.repositoryRoot,
            })
            state = { ...state, created }
            prepareCtx.emit('worktree/session-changed', agent.session)
          }
          return await next()
        })
      },
    })
    try {
      repositoryRoot = fixture.cwd
      const started = expectRecord(
        await callHubTool(
          fixture.ctx,
          'hub_start_agent',
          {
            runtime: { kind: 'dsh' },
            message: 'worktree native task',
            owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
            worktree: {},
          },
          fixture.sender,
        ),
      )
      expect(requests).toEqual([{ from: null, name: null }])
      expect(started).toMatchObject({ runtime: 'dsh', adapterId: null, cwd: worktreePath })
      const sessionId = String(started['sessionId'])
      await liveAgent(fixture.ctx, sessionId).whenIdle()
      const events = await storedEvents(fixture.ctx, sessionId)
      const changeIndex = events.findIndex(
        (event) => event.type === 'workspace-root/change' && event.data.cwd === worktreePath,
      )
      const messageIndex = events.findIndex(
        (event) =>
          event.type === 'user/message' &&
          blocksText(event.data.content).includes('worktree native task'),
      )
      expect(changeIndex).toBeGreaterThanOrEqual(0)
      expect(messageIndex).toBeGreaterThan(changeIndex)
    } finally {
      await fixture.dispose()
    }
  })

  it('fails hub_start_agent when native worktree creation fails', async () => {
    let state: {
      request: { from: string | null; name: string | null } | null
      created: null
      failure: { message: string } | null
    } = { request: null, created: null, failure: null }
    const fixture = await mountNativeFixture({
      withController: false,
      wake: false,
      prepare: (prepareCtx) => {
        prepareCtx.provide('worktrees', {
          sessionState: () => state,
          request: async (session, from, name) => {
            state = { request: { from, name }, created: null, failure: null }
            appendPluginRecord(session, 'plugin:worktree/request', {
              action: 'request',
              from,
              ...(name === null ? {} : { name }),
            })
          },
        })
        prepareCtx.on('agent/pre-step', async (_event, next) => {
          if (state.request !== null && state.created === null) {
            throw new Error('worktree checkout failed')
          }
          return await next()
        })
      },
    })
    try {
      const failure = await callHubToolError(
        fixture.ctx,
        'hub_start_agent',
        {
          runtime: { kind: 'dsh' },
          message: 'failing worktree native task',
          owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
          worktree: { name: 'broken-wt' },
        },
        fixture.sender,
      )
      expect(failure).toMatch(
        /creation committed \(sessionId=session-[^)]+\): worktree creation failed:/,
      )
      expect(failure).toContain('worktree checkout failed')
    } finally {
      await fixture.dispose()
    }
  })

  it('fails promptly when worktree wait sees an early turn error', async () => {
    let state: {
      request: { from: string | null; name: string | null } | null
      created: null
      failure: null
    } = { request: null, created: null, failure: null }
    const fixture = await mountNativeFixture({
      withController: false,
      wake: false,
      withDefaultModel: false,
      prepare: (prepareCtx) => {
        prepareCtx.provide('worktrees', {
          sessionState: () => state,
          request: async (session, from, name) => {
            state = { request: { from, name }, created: null, failure: null }
            appendPluginRecord(session, 'plugin:worktree/request', {
              action: 'request',
              from,
              ...(name === null ? {} : { name }),
            })
          },
        })
      },
    })
    try {
      const failure = await callHubToolError(
        fixture.ctx,
        'hub_start_agent',
        {
          runtime: { kind: 'dsh' },
          message: 'no model worktree task',
          owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
          worktree: {},
        },
        fixture.sender,
      )
      expect(failure).toMatch(
        /creation committed \(sessionId=session-[^)]+\): worktree creation failed:/,
      )
      expect(failure).toContain('no provider/model')
    } finally {
      await fixture.dispose()
    }
  })

  it('switches native models across providers and keeps slash model ids within the current provider', async () => {
    const fixture = await mountNativeFixture()
    try {
      const target = liveAgent(fixture.ctx, fixture.sessionId)
      const local = expectRecord(
        await callHubTool(fixture.ctx, 'hub_configure_agent', {
          sessionId: fixture.sessionId,
          model: 'family/model-1',
        }),
      )
      expect(local).toMatchObject({ runtime: 'dsh', config: { model: 'family/model-1' } })
      expect(target.model.current()).toMatchObject({
        provider: 'native-a',
        model: 'family/model-1',
      })

      const switched = expectRecord(
        await callHubTool(fixture.ctx, 'hub_configure_agent', {
          sessionId: fixture.sessionId,
          model: 'native-b/model-2',
          reasoningEffort: 'high',
        }),
      )
      expect(switched).toMatchObject({
        runtime: 'dsh',
        config: { model: 'model-2', reasoningEffort: 'high' },
      })
      expect(target.model.current()).toMatchObject({
        provider: 'native-b',
        model: 'model-2',
        reasoningEffort: 'high',
      })

      expect(
        await callHubToolError(fixture.ctx, 'hub_configure_agent', {
          sessionId: fixture.sessionId,
          model: 'native-b/',
        }),
      ).toContain('non-empty provider and model')
    } finally {
      await fixture.dispose()
    }
  })

  it('validates native start before creating sessions in the real SessionController path', async () => {
    const fixture = await mountNativeFixture({ withController: true, wake: false })
    try {
      const beforeAgents = fixture.ctx.agents.list().length
      const badCwd = await workspaceDir()
      const badWorkspace = await ensureWorkspace(fixture.ctx, badCwd)
      expect(
        await callHubToolError(fixture.ctx, 'hub_start_agent', {
          runtime: { kind: 'dsh' },
          message: 'bad model',
          owner: { kind: 'workspace', workspaceId: badWorkspace.id },
          model: 'missing-provider/missing-model',
        }),
      ).toContain('unavailable for provider')
      expect(fixture.ctx.agents.list()).toHaveLength(beforeAgents)
      expect(badWorkspace.sessionIds).toEqual([])

      const startCwd = await workspaceDir()
      const startWorkspace = await ensureWorkspace(fixture.ctx, startCwd)
      const started = expectRecord(
        await callHubTool(
          fixture.ctx,
          'hub_start_agent',
          {
            runtime: { kind: 'dsh' },
            message: 'controller started',
            owner: { kind: 'workspace', workspaceId: startWorkspace.id },
            title: 'Controller Native',
            agentPreset: 'native-controller-preset',
            model: 'native-b/model-2',
            mode: 'danger-full-access',
          },
          fixture.sender,
        ),
      )
      const sessionId = started['sessionId']
      if (typeof sessionId !== 'string') throw new Error('missing controller start session id')
      expect(started).toMatchObject({
        sessionId,
        adapterId: null,
        parentSessionId: null,
        status: 'running',
        model: 'model-2',
        cwd: startCwd,
      })
      const target = liveAgent(fixture.ctx, sessionId)
      await target.whenIdle()
      expect(fixture.presetResolves).toContain('native-controller-preset')
      expect(
        fixture.presetMounts.some(
          (entry) => entry.id === 'native-controller-preset' && entry.agentCtx === target.ctx,
        ),
      ).toBe(true)
      expect(target.model.current()).toMatchObject({ provider: 'native-b', model: 'model-2' })
      expect(fixture.ctx.permissionPresets.current(target.session)).toBe('danger-full-access')
    } finally {
      await fixture.dispose()
    }
  })

  it('supports queue, steer, and interrupt delivery to a running native session', async () => {
    const fixture = await mountNativeFixture()
    try {
      fixture.adapter.hold = true
      const started = expectRecord(
        await callHubTool(
          fixture.ctx,
          'hub_send_message',
          {
            sessionId: fixture.sessionId,
            text: 'hold first',
          },
          fixture.sender,
        ),
      )
      expect(started).toMatchObject({ disposition: 'started', status: 'running', resumed: false })
      await waitFor(() => fixture.adapter.held.length === 1, 'held native stream')
      const target = liveAgent(fixture.ctx, fixture.sessionId)
      expect(target.status).toBe('running')

      const queued = expectRecord(
        await callHubTool(
          fixture.ctx,
          'hub_send_message',
          {
            sessionId: fixture.sessionId,
            text: 'queued text',
            activeTurnBehavior: 'queue',
          },
          fixture.sender,
        ),
      )
      expect(queued).toMatchObject({ disposition: 'queued', status: 'running' })
      const steered = expectRecord(
        await callHubTool(
          fixture.ctx,
          'hub_send_message',
          {
            sessionId: fixture.sessionId,
            text: 'steer text',
            activeTurnBehavior: 'steer',
          },
          fixture.sender,
        ),
      )
      expect(steered).toMatchObject({ disposition: 'steered', status: 'running' })
      const queuedMessage = target.inbox.nextTurn.find((message) =>
        blocksText(message.content).includes('queued text'),
      )
      expect(queuedMessage?.source).toEqual({
        kind: 'agent-message',
        form: 'relay',
        senderSessionId: fixture.sender.id,
      })
      expect(
        target.inbox.nextStep.some((message) => blocksText(message.content).includes('steer text')),
      ).toBe(true)

      const interrupted = expectRecord(
        await callHubTool(
          fixture.ctx,
          'hub_send_message',
          {
            sessionId: fixture.sessionId,
            text: 'stop and replace',
            activeTurnBehavior: 'interrupt',
          },
          fixture.sender,
        ),
      )
      expect(interrupted).toMatchObject({ disposition: 'interrupted' })

      fixture.adapter.hold = false
      for (const held of fixture.adapter.held) held.release()
      await target.whenIdle()
    } finally {
      await fixture.dispose()
    }
  })

  it('cancels a running native session and rejects missing session cancellation', async () => {
    const fixture = await mountNativeFixture()
    try {
      fixture.adapter.hold = true
      await callHubTool(
        fixture.ctx,
        'hub_send_message',
        {
          sessionId: fixture.sessionId,
          text: 'hold until cancel',
        },
        fixture.sender,
      )
      await waitFor(() => fixture.adapter.held.length === 1, 'held native stream')
      const target = liveAgent(fixture.ctx, fixture.sessionId)
      expect(target.status).toBe('running')
      expect(
        await callHubToolError(fixture.ctx, 'hub_cancel_agent', {
          sessionId: 'session-missing',
        }),
      ).toContain('agent is not running')
      expect(
        await callHubTool(fixture.ctx, 'hub_cancel_agent', { sessionId: fixture.sessionId }),
      ).toEqual({ ok: true })
      await waitFor(() => target.status === 'idle', 'native idle after cancel')
      const events = await storedEvents(fixture.ctx, fixture.sessionId)
      expect(
        events.some((event) => event.type === 'turn/end' && event.data.reason.kind === 'aborted'),
      ).toBe(true)
    } finally {
      await fixture.dispose()
    }
  })
})
