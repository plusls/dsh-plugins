import { access } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  HarnessEvent,
  HarnessInput,
  HarnessInteractionRequest,
  HarnessInteractionResponse,
  HarnessLaunch,
  HarnessPersistence,
  HarnessPersistenceStore,
  HarnessToolCall,
  HarnessToolResult,
} from '@plusls/dsh-agent-hub'
import type { CodexInstance } from '../src/instances.ts'
import type {
  CodexAppServer,
  CodexExitInfo,
  CodexRuntime,
  CodexServerRequest,
  CodexStartOptions,
} from '../src/runtime.ts'
import {
  CodexSession,
  nativePersistence,
  readNativeSession,
  readNativeThreadId,
} from '../src/session.ts'

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function paramsOf(value: unknown): Readonly<Record<string, unknown>> {
  return isRecord(value) ? value : {}
}

class FakeServer implements CodexAppServer {
  readonly requests: { readonly method: string; readonly params: unknown }[] = []
  private notificationHandler: ((method: string, params: unknown) => void) | undefined
  private serverRequestHandler: ((request: CodexServerRequest) => Promise<unknown>) | undefined
  private exitHandler: ((info: CodexExitInfo) => void) | undefined
  closed = false
  threadStartId = 'thread-1'
  forkId = 'fork-thread-1'
  turnCounter = 0
  failNextTurnStart = false
  failNextInterrupt = false
  failNextTurnSteer = false

  async request(method: string, params?: unknown): Promise<unknown> {
    this.requests.push({ method, params })
    const p = paramsOf(params)
    switch (method) {
      case 'config/read':
        return { config: { model: 'gpt-6.2-sol', model_reasoning_effort: 'low' } }
      case 'model/list':
        return {
          data: [
            {
              id: 'gpt-6.2-sol',
              displayName: 'Sol',
              description: 'fast',
              hidden: false,
              supportedReasoningEfforts: [
                { reasoningEffort: 'low', description: '' },
                { reasoningEffort: 'high', description: '' },
              ],
              defaultReasoningEffort: 'low',
              isDefault: true,
            },
            {
              id: 'gpt-6.2-luna',
              displayName: 'Luna',
              description: '',
              hidden: false,
              supportedReasoningEfforts: [],
              defaultReasoningEffort: 'low',
              isDefault: false,
            },
          ],
          nextCursor: null,
        }
      case 'skills/extraRoots/set':
      case 'turn/interrupt':
        if (this.failNextInterrupt) {
          this.failNextInterrupt = false
          throw new Error('turn/interrupt failed')
        }
        return {}
      case 'thread/start':
        return {
          thread: { id: this.threadStartId },
          model: typeof p['model'] === 'string' ? p['model'] : 'gpt-6.2-sol',
        }
      case 'thread/fork':
        return {
          thread: { id: this.forkId },
          model: typeof p['model'] === 'string' ? p['model'] : 'gpt-6.2-sol',
        }
      case 'thread/resume':
        return {
          thread: { id: typeof p['threadId'] === 'string' ? p['threadId'] : 'thread-1' },
          model: typeof p['model'] === 'string' ? p['model'] : 'gpt-6.2-sol',
        }
      case 'turn/start':
        if (this.failNextTurnStart) {
          this.failNextTurnStart = false
          throw new Error('turn/start failed')
        }
        this.turnCounter += 1
        return { turn: { id: 'native-' + String(this.turnCounter) } }
      case 'turn/steer':
        if (this.failNextTurnSteer) {
          this.failNextTurnSteer = false
          throw new Error('turn/steer failed')
        }
        return {
          turnId: typeof p['expectedTurnId'] === 'string' ? p['expectedTurnId'] : 'native-1',
        }
      default:
        return {}
    }
  }

  notify(): void {}

  onNotification(handler: (method: string, params: unknown) => void): () => void {
    this.notificationHandler = handler
    return () => {
      if (this.notificationHandler === handler) this.notificationHandler = undefined
    }
  }

  onServerRequest(handler: (request: CodexServerRequest) => Promise<unknown>): () => void {
    this.serverRequestHandler = handler
    return () => {
      if (this.serverRequestHandler === handler) this.serverRequestHandler = undefined
    }
  }

  onExit(handler: (info: CodexExitInfo) => void): () => void {
    this.exitHandler = handler
    return () => {
      if (this.exitHandler === handler) this.exitHandler = undefined
    }
  }

  async close(): Promise<void> {
    this.closed = true
  }

  stderrTail(): string {
    return ''
  }

  emit(method: string, params: unknown): void {
    this.notificationHandler?.(method, params)
  }

  emitExit(info: CodexExitInfo): void {
    this.exitHandler?.(info)
  }

  async callServerRequest(method: string, params: unknown): Promise<unknown> {
    if (this.serverRequestHandler === undefined) throw new Error('no server request handler')
    return await this.serverRequestHandler({
      method,
      params,
      signal: new AbortController().signal,
    })
  }
}

class FakeRuntime implements CodexRuntime {
  readonly servers: FakeServer[] = []
  readonly startOptions: CodexStartOptions[] = []

  async start(options: CodexStartOptions): Promise<CodexAppServer> {
    this.startOptions.push(options)
    const server = new FakeServer()
    this.servers.push(server)
    return server
  }

  get server(): FakeServer {
    const server = this.servers.at(-1)
    if (server === undefined) throw new Error('no fake server started')
    return server
  }
}

function makeInstance(overrides: Partial<CodexInstance> = {}): CodexInstance {
  return {
    id: 'codex-main',
    displayName: 'Codex',
    executable: null,
    configDir: null,
    env: {},
    defaultModel: 'gpt-6.2-sol',
    defaultMode: 'default',
    defaultReasoningEfforts: { 'gpt-6.2-sol': 'high' },
    disableNativeSubagents: true,
    ...overrides,
  }
}

interface PersistenceBox {
  readonly store: HarnessPersistenceStore
  readonly writes: HarnessPersistence[]
  state: () => HarnessPersistence | null
}

function makePersistence(initial: HarnessPersistence | null = null): PersistenceBox {
  let state = initial
  const writes: HarnessPersistence[] = []
  return {
    store: {
      read: async () => state,
      write: async (next) => {
        state = next
        writes.push(next)
      },
    },
    writes,
    state: () => state,
  }
}

function makeLaunch(options: {
  readonly persistence: HarnessPersistenceStore
  readonly origin?: HarnessLaunch['origin']
  readonly mode?: string | null
  readonly model?: string
  readonly reasoningEffort?: string
  readonly signal?: AbortSignal
}): HarnessLaunch {
  return {
    sessionId: 'hub-session-1',
    cwd: '/tmp',
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
    config: { mode: options.mode ?? null },
    origin: options.origin ?? { kind: 'create' },
    systemPrompt: 'dsh prompt',
    tools: {
      listTools: async () => [
        {
          name: 'smoke_echo',
          description: 'Echo text',
          parameters: { type: 'object', properties: { text: { type: 'string' } } },
        },
      ],
      callTool: async (_request: HarnessToolCall): Promise<HarnessToolResult> => ({
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
      }),
    },
    persistence: options.persistence,
    interactions: {
      request: async (
        _request: HarnessInteractionRequest,
        _signal: AbortSignal,
      ): Promise<HarnessInteractionResponse> => ({
        kind: 'permission',
        decision: 'rejected',
        actionId: null,
        reason: null,
      }),
    },
    attachments: {
      readImage: async (attachment) => ({ attachment, data: new Uint8Array([1, 2, 3]) }),
      readFile: async () => new Uint8Array([1, 2, 3]),
    },
    signal: options.signal ?? new AbortController().signal,
  }
}

function userInput(text: string, kind = 'user'): HarnessInput {
  return {
    type: 'message',
    messages: [
      {
        content: [{ type: 'text', text }],
        source: { kind },
      },
    ],
  }
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let index = 0; index < 500; index++) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  throw new Error('timed out waiting for ' + label)
}

const openSessions: CodexSession[] = []
const pumps: Promise<void>[] = []

afterEach(async () => {
  for (const session of openSessions.splice(0)) await session.dispose()
  await Promise.allSettled(pumps.splice(0))
})

async function openSession(
  runtime: FakeRuntime,
  launch: HarnessLaunch,
  instance: CodexInstance = makeInstance(),
): Promise<{
  readonly session: CodexSession
  readonly events: HarnessEvent[]
  readonly closed: Promise<void>
}> {
  const session = await CodexSession.open({
    launch,
    runtime,
    executable: '/fake/codex',
    version: '0.170.0',
    instance,
    warn: () => undefined,
    baseEnv: process.env,
    newId: () => 'test-id',
    now: () => 0,
  })
  openSessions.push(session)
  const events: HarnessEvent[] = []
  const closed = (async () => {
    for await (const event of session.events()) events.push(event)
  })()
  pumps.push(closed)
  return { session, events, closed }
}

describe('Codex session', () => {
  it('opens a thread, emits translated turn events and cleans up on dispose', async () => {
    const runtime = new FakeRuntime()
    const persistence = makePersistence()
    const { session, events } = await openSession(
      runtime,
      makeLaunch({ persistence: persistence.store, mode: null }),
    )
    const server = runtime.server
    const methods = server.requests.map((request) => request.method)
    expect(methods).toEqual([
      'initialize',
      'skills/extraRoots/set',
      'config/read',
      'model/list',
      'thread/start',
    ])
    const startRequest = server.requests.find((request) => request.method === 'thread/start')
    const startParams = paramsOf(startRequest?.params)
    expect(startParams).toMatchObject({
      cwd: '/tmp',
      model: 'gpt-6.2-sol',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
    })
    const config = paramsOf(startParams['config'])
    expect(config).toMatchObject({
      agents: { enabled: false },
      features: { multi_agent_v2: false },
    })
    const mcpServers = paramsOf(config['mcp_servers'])
    const dsh = paramsOf(mcpServers['dsh'])
    expect(dsh).toMatchObject({ default_tools_approval_mode: 'approve' })
    expect(typeof dsh['command']).toBe('string')
    const bridgeArgs = dsh['args']
    expect(Array.isArray(bridgeArgs)).toBe(true)
    if (Array.isArray(bridgeArgs)) expect(String(bridgeArgs[0])).toMatch(/mcp-bridge\.(js|ts)$/)
    expect(persistence.writes).toEqual([nativePersistence('thread-1')])
    expect(await session.describe()).toMatchObject({
      config: {
        model: 'gpt-6.2-sol',
        reasoningEffort: 'high',
        mode: 'default',
        providerOptions: {},
      },
    })
    const info = await session.describe()
    expect(info.catalog.modes.map((mode) => mode.id)).toEqual([
      'default',
      'auto-review',
      'read-only',
      'full-access',
      'plan',
    ])

    await session.send(userInput('hello'), 'followup', { turnId: 'hub-turn-1' })
    const turnStart = paramsOf(
      server.requests.find((request) => request.method === 'turn/start')?.params,
    )
    expect(turnStart).toMatchObject({
      threadId: 'thread-1',
      model: 'gpt-6.2-sol',
      effort: 'high',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: [],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
    })
    expect(turnStart['input']).toEqual([{ type: 'text', text: 'hello', text_elements: [] }])

    server.emit('turn/started', { threadId: 'thread-1', turn: { id: 'native-1' } })
    server.emit('item/started', {
      threadId: 'thread-1',
      turnId: 'native-1',
      item: { type: 'agentMessage', id: 'msg-1', text: '', phase: 'commentary' },
    })
    server.emit('item/agentMessage/delta', {
      threadId: 'thread-1',
      turnId: 'native-1',
      itemId: 'msg-1',
      delta: 'work',
    })
    server.emit('item/completed', {
      threadId: 'thread-1',
      turnId: 'native-1',
      item: { type: 'agentMessage', id: 'msg-1', text: 'working', phase: 'commentary' },
    })
    server.emit('item/started', {
      threadId: 'thread-1',
      turnId: 'native-1',
      item: {
        type: 'commandExecution',
        id: 'call-cmd-1',
        command: 'ls',
        cwd: '/tmp',
        status: 'inProgress',
        aggregatedOutput: null,
        exitCode: null,
      },
    })
    server.emit('item/completed', {
      threadId: 'thread-1',
      turnId: 'native-1',
      item: {
        type: 'commandExecution',
        id: 'call-cmd-1',
        command: 'ls',
        cwd: '/tmp',
        status: 'completed',
        aggregatedOutput: 'ok',
        exitCode: 0,
      },
    })
    server.emit('thread/tokenUsage/updated', {
      threadId: 'thread-1',
      turnId: 'native-1',
      tokenUsage: {
        last: {
          totalTokens: 15,
          inputTokens: 10,
          cachedInputTokens: 2,
          cacheWriteInputTokens: 0,
          outputTokens: 5,
          reasoningOutputTokens: 1,
        },
      },
    })
    server.emit('item/started', {
      threadId: 'thread-1',
      turnId: 'native-1',
      item: { type: 'agentMessage', id: 'msg-2', text: '', phase: 'final_answer' },
    })
    server.emit('item/agentMessage/delta', {
      threadId: 'thread-1',
      turnId: 'native-1',
      itemId: 'msg-2',
      delta: 'done',
    })
    server.emit('item/completed', {
      threadId: 'thread-1',
      turnId: 'native-1',
      item: { type: 'agentMessage', id: 'msg-2', text: 'done', phase: 'final_answer' },
    })
    server.emit('turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'native-1', status: 'completed', error: null },
    })
    await waitFor(() => events.some((event) => event.type === 'turn-end'), 'turn end')

    expect(events).toContainEqual({
      type: 'assistant-delta',
      turnId: 'hub-turn-1',
      block: 'text',
      index: 0,
      text: 'work',
    })
    expect(events).toContainEqual({
      type: 'assistant',
      turnId: 'hub-turn-1',
      content: [{ type: 'text', text: 'working' }],
      model: 'gpt-6.2-sol',
    })
    expect(events).toContainEqual({
      type: 'external-tool-call',
      turnId: 'hub-turn-1',
      call: {
        id: 'call-cmd-1',
        kind: 'shell',
        kindVersion: 1,
        name: 'shell',
        data: { command: 'ls', cwd: '/tmp', description: null },
      },
    })
    expect(events).toContainEqual({
      type: 'external-tool-result',
      turnId: 'hub-turn-1',
      result: {
        id: 'call-cmd-1',
        kind: 'shell',
        kindVersion: 1,
        outcome: { status: 'completed', output: 'ok', error: null, truncated: false },
        data: { exitCode: 0 },
      },
    })
    const finalAssistant = events.filter((event) => event.type === 'assistant').at(-1)
    expect(finalAssistant).toEqual({
      type: 'assistant',
      turnId: 'hub-turn-1',
      content: [{ type: 'text', text: 'done' }],
      model: 'gpt-6.2-sol',
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        cacheReadTokens: 2,
        cacheWriteTokens: 0,
        reasoningTokens: 1,
      },
      revertToken: { version: 1, lastTurnId: 'native-1' },
    })
    expect(events.at(-1)).toEqual({ type: 'turn-end', turnId: 'hub-turn-1', reason: 'completed' })

    const skillRoot = paramsOf(
      server.requests.find((request) => request.method === 'skills/extraRoots/set')?.params,
    )['extraRoots']
    const skillPath = extraRootsOf(skillRoot)[0]
    if (skillPath === undefined) throw new Error('missing skill root')
    await access(skillPath)
    await session.dispose()
    expect(server.closed).toBe(true)
    await expect(access(skillPath)).rejects.toThrow()
    openSessions.pop()
  })

  it('buffers inject input, applies model and mode changes to the next turn, and supports steer', async () => {
    const runtime = new FakeRuntime()
    const persistence = makePersistence()
    const { session, events } = await openSession(
      runtime,
      makeLaunch({ persistence: persistence.store, mode: null }),
    )
    const server = runtime.server
    const turnStarts = (): number =>
      server.requests.filter((request) => request.method === 'turn/start').length

    await session.send(userInput('context', 'runtime-context'), 'inject', { turnId: 'hub-turn-2' })
    expect(turnStarts()).toBe(0)
    await session.setModel('gpt-6.2-luna')
    expect((await session.describe()).config).toMatchObject({
      model: 'gpt-6.2-luna',
      reasoningEffort: null,
      mode: 'default',
    })
    await session.configure({ mode: 'plan' })
    expect((await session.describe()).config.mode).toBe('plan')

    await expect(
      session.send(userInput('no active'), 'steer', { turnId: 'hub-turn-2' }),
    ).rejects.toThrow(/requires an active turn/)
    await expect(
      session.send(
        { type: 'command', name: 'x', arguments: '', attachments: [], source: { kind: 'user' } },
        'followup',
        { turnId: 'hub-turn-2' },
      ),
    ).rejects.toThrow(/commands/)

    await session.send(userInput('ask'), 'followup', { turnId: 'hub-turn-2' })
    const firstTurnStart = paramsOf(
      server.requests.filter((request) => request.method === 'turn/start').at(-1)?.params,
    )
    expect(firstTurnStart['input']).toEqual([
      { type: 'text', text: 'context', text_elements: [] },
      { type: 'text', text: 'ask', text_elements: [] },
    ])
    expect(firstTurnStart).toMatchObject({
      model: 'gpt-6.2-luna',
      effort: null,
      approvalPolicy: 'on-request',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      collaborationMode: {
        mode: 'plan',
        settings: { model: 'gpt-6.2-luna', reasoning_effort: null, developer_instructions: null },
      },
    })
    await expect(
      session.send(userInput('again'), 'followup', { turnId: 'hub-turn-3' }),
    ).rejects.toThrow(/already active/)
    await session.send(userInput('more'), 'steer', { turnId: 'hub-turn-2' })
    expect(
      paramsOf(server.requests.find((request) => request.method === 'turn/steer')?.params),
    ).toEqual({
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'more', text_elements: [] }],
      expectedTurnId: 'native-1',
    })
    server.emit('turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'native-1', status: 'completed', error: null },
    })
    await waitFor(() => events.some((event) => event.type === 'turn-end'), 'turn end')
    expect(events.find((event) => event.type === 'turn-end')).toEqual({
      type: 'turn-end',
      turnId: 'hub-turn-2',
      reason: 'completed',
    })
    await session.configure({ mode: 'default' })
    await session.send(userInput('next'), 'followup', { turnId: 'hub-turn-2b' })
    const secondStart = paramsOf(
      server.requests.filter((request) => request.method === 'turn/start').at(-1)?.params,
    )
    expect(secondStart).toMatchObject({
      collaborationMode: {
        mode: 'default',
        settings: { model: 'gpt-6.2-luna', reasoning_effort: null, developer_instructions: null },
      },
    })
    server.emit('turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'native-2', status: 'completed', error: null },
    })
    await waitFor(
      () => events.filter((event) => event.type === 'turn-end').length === 2,
      'second turn end',
    )
  })

  it('applies the Auto review mode and resets the reviewer on mode switch', async () => {
    const runtime = new FakeRuntime()
    const persistence = makePersistence()
    const { session, events } = await openSession(
      runtime,
      makeLaunch({ persistence: persistence.store, mode: 'auto-review' }),
    )
    const server = runtime.server
    const startParams = paramsOf(
      server.requests.find((request) => request.method === 'thread/start')?.params,
    )
    expect(startParams).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandbox: 'workspace-write',
    })

    await session.send(userInput('auto'), 'followup', { turnId: 'hub-turn-auto-1' })
    const firstTurn = paramsOf(
      server.requests.filter((request) => request.method === 'turn/start').at(-1)?.params,
    )
    expect(firstTurn).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandboxPolicy: { type: 'workspaceWrite' },
      collaborationMode: {
        mode: 'default',
        settings: {
          model: 'gpt-6.2-sol',
          reasoning_effort: 'high',
          developer_instructions: null,
        },
      },
    })

    server.emit('turn/started', { threadId: 'thread-1', turn: { id: 'native-1' } })
    server.emit('turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'native-1', status: 'completed', error: null },
    })
    await waitFor(() => events.some((event) => event.type === 'turn-end'), 'auto review turn end')

    await session.configure({ mode: 'default' })
    await session.send(userInput('manual'), 'followup', { turnId: 'hub-turn-auto-2' })
    const secondTurn = paramsOf(
      server.requests.filter((request) => request.method === 'turn/start').at(-1)?.params,
    )
    expect(secondTurn).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxPolicy: { type: 'workspaceWrite' },
    })
    server.emit('turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'native-2', status: 'completed', error: null },
    })
    await waitFor(
      () => events.filter((event) => event.type === 'turn-end').length === 2,
      'second turn end',
    )
  })

  it('interrupts a running turn and reports partial output as interrupted', async () => {
    const runtime = new FakeRuntime()
    const persistence = makePersistence()
    const { session, events } = await openSession(
      runtime,
      makeLaunch({ persistence: persistence.store, mode: null }),
    )
    const server = runtime.server
    await session.send(userInput('start'), 'followup', { turnId: 'hub-turn-3' })
    server.emit('turn/started', { threadId: 'thread-1', turn: { id: 'native-1' } })
    server.emit('item/started', {
      threadId: 'thread-1',
      turnId: 'native-1',
      item: { type: 'agentMessage', id: 'msg-1', text: '', phase: 'commentary' },
    })
    server.emit('item/completed', {
      threadId: 'thread-1',
      turnId: 'native-1',
      item: { type: 'agentMessage', id: 'msg-1', text: 'partial', phase: 'commentary' },
    })
    const interrupting = session.interrupt()
    await waitFor(
      () => server.requests.some((request) => request.method === 'turn/interrupt'),
      'interrupt request',
    )
    server.emit('turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'native-1', status: 'interrupted', error: null },
    })
    await interrupting
    await waitFor(() => events.some((event) => event.type === 'turn-end'), 'turn end')
    const assistant = events.find((event) => event.type === 'assistant')
    expect(assistant).toEqual({
      type: 'assistant',
      turnId: 'hub-turn-3',
      content: [{ type: 'text', text: 'partial' }],
      model: 'gpt-6.2-sol',
      interrupted: true,
    })
    expect(events.at(-1)).toEqual({ type: 'turn-end', turnId: 'hub-turn-3', reason: 'aborted' })
  })

  it('forks from a persisted thread for revert tokens and resumes threads', async () => {
    const runtime = new FakeRuntime()
    const persistence = makePersistence({
      version: 1,
      data: { threadId: 'parent-thread', models: [] },
    })
    const { session } = await openSession(
      runtime,
      makeLaunch({
        persistence: persistence.store,
        origin: {
          kind: 'revert',
          parentSessionId: 'parent-session',
          token: { version: 1, lastTurnId: 'turn-5' },
        },
        mode: null,
      }),
    )
    const server = runtime.server
    const fork = paramsOf(
      server.requests.find((request) => request.method === 'thread/fork')?.params,
    )
    expect(paramsOf(fork['config'])).toMatchObject({
      agents: { enabled: false },
      features: { multi_agent_v2: false },
    })
    expect(fork).toMatchObject({
      threadId: 'parent-thread',
      cwd: '/tmp',
      model: 'gpt-6.2-sol',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
      lastTurnId: 'turn-5',
    })
    expect(persistence.writes.at(-1)).toEqual(nativePersistence('fork-thread-1'))
    expect(await session.describe()).toMatchObject({
      config: { model: 'gpt-6.2-sol', reasoningEffort: 'high' },
    })

    const resumeRuntime = new FakeRuntime()
    const resumePersistence = makePersistence({
      version: 1,
      data: { threadId: 'existing-thread', models: ['gpt-6.2-luna'] },
    })
    const { session: resumed } = await openSession(
      resumeRuntime,
      makeLaunch({
        persistence: resumePersistence.store,
        origin: { kind: 'resume' },
        mode: null,
      }),
    )
    const resumeRequest = paramsOf(
      resumeRuntime.server.requests.find((request) => request.method === 'thread/resume')?.params,
    )
    expect(resumeRequest).toMatchObject({
      threadId: 'existing-thread',
      cwd: '/tmp',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
    })
    expect(paramsOf(resumeRequest['config'])).toMatchObject({
      agents: { enabled: false },
      features: { multi_agent_v2: false },
    })
    expect((await resumed.describe()).config.model).toBe('gpt-6.2-sol')
    expect(readNativeSession({ version: 1, data: { threadId: 't', models: [] } })).toEqual({
      threadId: 't',
      explicitModels: [],
    })
    expect(readNativeThreadId({ version: 1, data: { threadId: 't', models: [] } })).toBe('t')
    expect(readNativeSession({ version: 1, data: { threadId: 't' } })).toEqual({
      threadId: 't',
      explicitModels: [],
    })
    expect(
      readNativeSession({
        version: 1,
        data: { threadId: 't', models: ['default', 'gpt-6.2-sol'] },
      }),
    ).toEqual({ threadId: 't', explicitModels: ['gpt-6.2-sol'] })
    expect(readNativeSession({ version: 2, data: { threadId: 't', models: ['default'] } })).toEqual(
      { threadId: 't', explicitModels: ['default'] },
    )
    expect(() => readNativeSession(null)).toThrow(/missing/)
    expect(() => readNativeSession({ version: 3, data: { threadId: 't', models: [] } })).toThrow(
      /invalid Codex native session handle/,
    )
    expect(() => readNativeSession({ version: 1, data: { threadId: 1, models: [] } })).toThrow(
      /invalid Codex native session handle/,
    )
  })

  it('passes the selected reviewer when forking a persisted thread', async () => {
    const runtime = new FakeRuntime()
    const persistence = makePersistence({
      version: 1,
      data: { threadId: 'parent-thread', models: [] },
    })
    await openSession(
      runtime,
      makeLaunch({
        persistence: persistence.store,
        origin: { kind: 'fork', parentSessionId: 'parent-session' },
        mode: 'auto-review',
      }),
    )
    const fork = paramsOf(
      runtime.server.requests.find((request) => request.method === 'thread/fork')?.params,
    )
    expect(fork).toMatchObject({
      threadId: 'parent-thread',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandbox: 'workspace-write',
    })
  })

  it('submits plan output and reasoning when no final answer exists', async () => {
    const runtime = new FakeRuntime()
    const persistence = makePersistence()
    const { session, events } = await openSession(
      runtime,
      makeLaunch({ persistence: persistence.store, mode: null }),
    )
    const server = runtime.server
    await session.send(userInput('plan it'), 'followup', { turnId: 'hub-turn-plan' })
    server.emit('item/completed', {
      threadId: 'thread-1',
      turnId: 'native-1',
      item: { type: 'reasoning', id: 'reason-1', summary: ['think'], content: [] },
    })
    server.emit('item/started', {
      threadId: 'thread-1',
      turnId: 'native-1',
      item: { type: 'plan', id: 'plan-1', text: '' },
    })
    server.emit('item/completed', {
      threadId: 'thread-1',
      turnId: 'native-1',
      item: { type: 'plan', id: 'plan-1', text: '- step one\n- step two' },
    })
    server.emit('turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'native-1', status: 'completed', error: null },
    })
    await waitFor(() => events.some((event) => event.type === 'turn-end'), 'turn end')
    const assistant = events.find((event) => event.type === 'assistant')
    expect(assistant).toEqual({
      type: 'assistant',
      turnId: 'hub-turn-plan',
      content: [
        { type: 'reasoning', text: 'think' },
        { type: 'text', text: '- step one\n- step two' },
      ],
      model: 'gpt-6.2-sol',
      revertToken: { version: 1, lastTurnId: 'native-1' },
    })
  })

  it('emits an assistant revert token on a completed turn without output', async () => {
    const runtime = new FakeRuntime()
    const persistence = makePersistence()
    const { session, events } = await openSession(
      runtime,
      makeLaunch({ persistence: persistence.store, mode: null }),
    )
    const server = runtime.server
    await session.send(userInput('nothing'), 'followup', { turnId: 'hub-turn-empty' })
    server.emit('turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'native-1', status: 'completed', error: null },
    })
    await waitFor(() => events.some((event) => event.type === 'turn-end'), 'turn end')
    expect(events.filter((event) => event.type === 'assistant')).toEqual([
      {
        type: 'assistant',
        turnId: 'hub-turn-empty',
        content: [],
        model: 'gpt-6.2-sol',
        revertToken: { version: 1, lastTurnId: 'native-1' },
      },
    ])
  })

  it('keeps the turn model snapshot when Hub switches model mid-turn', async () => {
    const runtime = new FakeRuntime()
    const persistence = makePersistence()
    const { session, events } = await openSession(
      runtime,
      makeLaunch({ persistence: persistence.store, mode: null }),
    )
    const server = runtime.server
    await session.send(userInput('hello'), 'followup', { turnId: 'hub-turn-model' })
    await session.setModel('gpt-6.2-luna')
    server.emit('item/completed', {
      threadId: 'thread-1',
      turnId: 'native-1',
      item: { type: 'agentMessage', id: 'msg-1', text: 'answer', phase: 'final_answer' },
    })
    server.emit('turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'native-1', status: 'completed', error: null },
    })
    await waitFor(() => events.some((event) => event.type === 'turn-end'), 'turn end')
    expect(events.find((event) => event.type === 'assistant')).toEqual({
      type: 'assistant',
      turnId: 'hub-turn-model',
      content: [{ type: 'text', text: 'answer' }],
      model: 'gpt-6.2-sol',
      revertToken: { version: 1, lastTurnId: 'native-1' },
    })
    expect((await session.describe()).config.model).toBe('gpt-6.2-luna')
  })

  it('restores buffered inject input when turn start or steer fails', async () => {
    const runtime = new FakeRuntime()
    const persistence = makePersistence()
    const { session, events } = await openSession(
      runtime,
      makeLaunch({ persistence: persistence.store, mode: null }),
    )
    const server = runtime.server
    await session.send(userInput('context'), 'inject', { turnId: 'hub-turn-inject' })
    server.failNextTurnStart = true
    await expect(
      session.send(userInput('ask'), 'followup', { turnId: 'hub-turn-inject' }),
    ).rejects.toThrow(/turn\/start failed/)
    await session.send(userInput('ask again'), 'followup', { turnId: 'hub-turn-inject' })
    const turnStart = paramsOf(
      server.requests.filter((request) => request.method === 'turn/start').at(-1)?.params,
    )
    expect(turnStart['input']).toEqual([
      { type: 'text', text: 'context', text_elements: [] },
      { type: 'text', text: 'ask again', text_elements: [] },
    ])
    await session.send(userInput('later context'), 'inject', { turnId: 'hub-turn-inject' })
    server.failNextTurnSteer = true
    await expect(
      session.send(userInput('more'), 'steer', { turnId: 'hub-turn-inject' }),
    ).rejects.toThrow(/turn\/steer failed/)
    await session.send(userInput('more again'), 'steer', { turnId: 'hub-turn-inject' })
    const steer = paramsOf(
      server.requests.filter((request) => request.method === 'turn/steer').at(-1)?.params,
    )
    expect(steer['input']).toEqual([
      { type: 'text', text: 'later context', text_elements: [] },
      { type: 'text', text: 'more again', text_elements: [] },
    ])
    server.emit('turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'native-1', status: 'completed', error: null },
    })
    await waitFor(() => events.some((event) => event.type === 'turn-end'), 'turn end')
  })

  it('keeps injected context when refreshing tools before a followup fails', async () => {
    const runtime = new FakeRuntime()
    const persistence = makePersistence()
    const baseLaunch = makeLaunch({ persistence: persistence.store, mode: null })
    let failRefresh = false
    const launch: HarnessLaunch = {
      ...baseLaunch,
      tools: {
        ...baseLaunch.tools,
        listTools: async () => {
          if (failRefresh) {
            failRefresh = false
            throw new Error('listTools failed')
          }
          return [
            {
              name: 'smoke_echo',
              description: 'Echo text',
              parameters: { type: 'object', properties: { text: { type: 'string' } } },
            },
          ]
        },
      },
    }
    const { session, events } = await openSession(runtime, launch)
    const server = runtime.server
    await session.send(userInput('context'), 'inject', { turnId: 'hub-turn-refresh' })
    failRefresh = true
    await expect(
      session.send(userInput('ask'), 'followup', { turnId: 'hub-turn-refresh' }),
    ).rejects.toThrow(/listTools failed/)
    expect(server.requests.some((request) => request.method === 'turn/start')).toBe(false)
    await session.send(userInput('ask again'), 'followup', { turnId: 'hub-turn-refresh' })
    const turnStart = paramsOf(
      server.requests.find((request) => request.method === 'turn/start')?.params,
    )
    expect(turnStart['input']).toEqual([
      { type: 'text', text: 'context', text_elements: [] },
      { type: 'text', text: 'ask again', text_elements: [] },
    ])
    server.emit('turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'native-1', status: 'completed', error: null },
    })
    await waitFor(() => events.some((event) => event.type === 'turn-end'), 'turn end')
  })

  it('omits Codex subagent overrides when the instance allows native subagents', async () => {
    const runtime = new FakeRuntime()
    const persistence = makePersistence()
    await openSession(
      runtime,
      makeLaunch({ persistence: persistence.store, mode: null }),
      makeInstance({ disableNativeSubagents: false }),
    )
    const startParams = paramsOf(
      runtime.server.requests.find((request) => request.method === 'thread/start')?.params,
    )
    const config = paramsOf(startParams['config'])
    expect(config['agents']).toBeUndefined()
    expect(config['features']).toBeUndefined()
  })

  it('rejects invalid launch reasoning before creating a native thread', async () => {
    const runtime = new FakeRuntime()
    const persistence = makePersistence()
    await expect(
      openSession(
        runtime,
        makeLaunch({
          persistence: persistence.store,
          mode: null,
          model: 'gpt-6.2-luna',
          reasoningEffort: 'high',
        }),
      ),
    ).rejects.toThrow(/unknown Codex reasoning effort/)
    expect(runtime.servers).toHaveLength(1)
    expect(runtime.server.requests.some((request) => request.method === 'thread/start')).toBe(false)
  })

  it('closes the event stream on app-server exit so Hub can resume next turn', async () => {
    const runtime = new FakeRuntime()
    const persistence = makePersistence()
    const { session, events, closed } = await openSession(
      runtime,
      makeLaunch({ persistence: persistence.store, mode: null }),
    )
    const server = runtime.server
    await session.send(userInput('crash'), 'followup', { turnId: 'hub-turn-exit' })
    server.emitExit({ kind: 'exited', code: 1, signal: null })
    await closed
    expect(events.at(-1)).toMatchObject({
      type: 'turn-end',
      turnId: 'hub-turn-exit',
      reason: 'error',
      error: { code: 'CODEX_PROCESS' },
    })
    await session.dispose()
    openSessions.pop()

    const idleRuntime = new FakeRuntime()
    const idle = await openSession(
      idleRuntime,
      makeLaunch({ persistence: makePersistence().store, mode: null }),
    )
    idleRuntime.server.emitExit({ kind: 'exited', code: 0, signal: null })
    await idle.closed
    expect(idle.events).toEqual([])
    await idle.session.dispose()
    openSessions.pop()
  })

  it('rejects malformed thread responses at the zod boundary', async () => {
    const bad = new FakeRuntime()
    const originalStart = bad.start.bind(bad)
    bad.start = async (options) => {
      const server = await originalStart(options)
      const originalRequest = server.request.bind(server)
      server.request = async (method, params) => {
        if (method === 'thread/start') {
          return { thread: {} }
        }
        return originalRequest(method, params)
      }
      return server
    }
    const persistence = makePersistence()
    await expect(
      CodexSession.open({
        launch: makeLaunch({ persistence: persistence.store, mode: null }),
        runtime: bad,
        executable: '/fake/codex',
        version: '0.170.0',
        instance: makeInstance(),
        warn: () => undefined,
        baseEnv: process.env,
        newId: () => 'test-id',
        now: () => 0,
      }),
    ).rejects.toThrow(/Codex session startup failed/)
  })

  it('fails the active turn when a notification cannot be parsed', async () => {
    const runtime = new FakeRuntime()
    const persistence = makePersistence()
    const { session, events, closed } = await openSession(
      runtime,
      makeLaunch({ persistence: persistence.store, mode: null }),
    )
    const server = runtime.server
    await session.send(userInput('hello'), 'followup', { turnId: 'hub-turn-bad' })
    server.emit('item/completed', {
      threadId: 'thread-1',
      turnId: 'native-1',
      item: { type: 'agentMessage', id: 'm', text: 'x', phase: 'invalid-phase' },
    })
    await closed
    expect(events.at(-1)).toMatchObject({
      type: 'turn-end',
      turnId: 'hub-turn-bad',
      reason: 'error',
      error: { code: 'CODEX_PROTOCOL' },
    })
    expect(server.closed).toBe(true)
  })

  it('fails interrupt without unhandled rejection and closes a desynced stream', async () => {
    const runtime = new FakeRuntime()
    const persistence = makePersistence()
    const { session, events, closed } = await openSession(
      runtime,
      makeLaunch({ persistence: persistence.store, mode: null }),
    )
    const server = runtime.server
    await session.send(userInput('run'), 'followup', { turnId: 'hub-turn-int-fail' })
    server.emit('turn/started', { threadId: 'thread-1', turn: { id: 'native-1' } })
    server.failNextInterrupt = true
    await expect(session.interrupt()).rejects.toThrow(/turn\/interrupt failed/)
    await closed
    expect(events.at(-1)).toEqual({
      type: 'turn-end',
      turnId: 'hub-turn-int-fail',
      reason: 'aborted',
    })
    await session.dispose()
    openSessions.pop()
  })
})

function extraRootsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const roots: string[] = []
  for (const entry of value) {
    if (typeof entry === 'string' && entry.length > 0) roots.push(entry)
  }
  return roots
}
