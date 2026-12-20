import { afterEach, describe, expect, it } from 'vitest'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  CwdChangedHookInput,
  Options,
  PermissionMode,
  PostModelSwitchHookInput,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  readSharedSkill,
  type ContentBlock,
  type HarnessAttachments,
  type HarnessCatalogInfo,
  type HarnessEvent,
  type HarnessInput,
  type HarnessInteractionRequest,
  type HarnessInteractionResponse,
  type HarnessInteractions,
  type HarnessLaunch,
  type HarnessLaunchConfig,
  type HarnessLaunchOrigin,
  type HarnessPersistence,
  type HarnessPersistenceStore,
  type HarnessSession,
  type HarnessToolCall,
  type HarnessToolDefinition,
  type HarnessToolResult,
  type HarnessToolServer,
} from '@plusls/dsh-agent-hub'
import { validateAdapter, validateSession } from '../../dsh-agent-hub/src/host/models.ts'
import { ClaudeCodeAdapter, queryClaudeCatalog } from '../src/adapter.ts'
import { PROVIDER_OPTIONS_SCHEMA } from '../src/catalog.ts'
import type { ClaudeInstance } from '../src/instances.ts'
import type {
  ClaudeFlagSettings,
  ClaudeHistoryEntry,
  ClaudeQuery,
  ClaudeRuntime,
  ClaudeSessionSummary,
} from '../src/runtime.ts'
import { nativePersistence } from '../src/session.ts'

class AsyncQueue<T> implements AsyncIterableIterator<T> {
  private readonly items: T[] = []
  private readonly waiters: ((result: IteratorResult<T>) => void)[] = []
  private closed = false

  push(item: T): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter({ value: item, done: false })
    else this.items.push(item)
  }

  close(): void {
    this.closed = true
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true })
  }

  next(): Promise<IteratorResult<T>> {
    const item = this.items.shift()
    if (item !== undefined) return Promise.resolve({ value: item, done: false })
    if (this.closed) return Promise.resolve({ value: undefined, done: true })
    return new Promise((resolve) => {
      this.waiters.push(resolve)
    })
  }

  return(): Promise<IteratorResult<T>> {
    this.close()
    return Promise.resolve({ value: undefined, done: true })
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<T> {
    return this
  }
}

const INIT = {
  models: [
    {
      value: 'default',
      displayName: 'Default',
      description: 'default',
      resolvedModel: 'claude-sonnet-5-5',
      supportedEffortLevels: ['low', 'high'],
    },
    {
      value: 'sonnet',
      displayName: 'Sonnet',
      description: 'sonnet',
      resolvedModel: 'claude-sonnet-5-5',
      supportedEffortLevels: ['low', 'high'],
    },
  ],
}

class FakeQuery implements ClaudeQuery {
  readonly events = new AsyncQueue<unknown>()
  readonly setModelCalls: (string | undefined)[] = []
  readonly flagCalls: ClaudeFlagSettings[] = []
  readonly permissionModes: PermissionMode[] = []
  interruptCalls = 0
  closed = false

  constructor(
    private readonly init: unknown,
    private readonly initError?: Error,
  ) {}

  initializationResult(): Promise<unknown> {
    return this.initError === undefined
      ? Promise.resolve(this.init)
      : Promise.reject(this.initError)
  }

  setModel(model?: string): Promise<void> {
    this.setModelCalls.push(model)
    return Promise.resolve()
  }

  setPermissionMode(mode: PermissionMode): Promise<void> {
    this.permissionModes.push(mode)
    return Promise.resolve()
  }

  applyFlagSettings(settings: ClaudeFlagSettings): Promise<void> {
    this.flagCalls.push(settings)
    return Promise.resolve()
  }

  interrupt(): Promise<unknown> {
    this.interruptCalls++
    return Promise.resolve(undefined)
  }

  close(): void {
    this.closed = true
    this.events.close()
  }

  push(message: unknown): void {
    this.events.push(message)
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return this.events
  }
}

class FakeRuntime implements ClaudeRuntime {
  readonly queries: FakeQuery[] = []
  readonly options: Options[] = []
  readonly inputs: SDKUserMessage[] = []
  init: unknown = INIT
  initError: Error | undefined = undefined
  onQuery: ((options: Options) => void) | undefined = undefined
  listResult: ClaudeSessionSummary[] = []
  historyResult: ClaudeHistoryEntry[] = []

  query(params: Parameters<ClaudeRuntime['query']>[0]): ClaudeQuery {
    if (params.options === undefined) throw new Error('missing options')
    this.options.push(params.options)
    this.onQuery?.(params.options)
    if (typeof params.prompt === 'string') throw new Error('expected streaming input')
    const fake = new FakeQuery(this.init, this.initError)
    this.queries.push(fake)
    void this.consume(params.prompt)
    return fake
  }

  listSessions(): ReturnType<ClaudeRuntime['listSessions']> {
    return Promise.resolve(this.listResult)
  }
  getSessionMessages(): ReturnType<ClaudeRuntime['getSessionMessages']> {
    return Promise.resolve(this.historyResult)
  }

  private async consume(prompt: AsyncIterable<SDKUserMessage>): Promise<void> {
    try {
      for await (const message of prompt) this.inputs.push(message)
    } catch {
      // dispose closes the stream
    }
  }
}

class FakeInteractions implements HarnessInteractions {
  readonly requests: HarnessInteractionRequest[] = []
  constructor(
    private readonly respond: (
      request: HarnessInteractionRequest,
    ) => HarnessInteractionResponse | Promise<HarnessInteractionResponse> = () => {
      throw new Error('unexpected interaction')
    },
  ) {}

  async request(request: HarnessInteractionRequest): Promise<HarnessInteractionResponse> {
    this.requests.push(request)
    return await this.respond(request)
  }
}

class MemoryPersistence implements HarnessPersistenceStore {
  readonly writes: HarnessPersistence[] = []
  private state: HarnessPersistence | null
  constructor(state?: HarnessPersistence) {
    this.state = state ?? null
  }
  read(): Promise<HarnessPersistence | null> {
    return Promise.resolve(this.state)
  }
  write(value: HarnessPersistence): Promise<void> {
    this.writes.push(value)
    this.state = value
    return Promise.resolve()
  }
}

const DEFINITIONS: readonly HarnessToolDefinition[] = [
  {
    name: 'read',
    description: 'Read a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'smoke echo',
    description: 'Echo',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
  },
]

class FakeTools implements HarnessToolServer {
  listCalls = 0
  readonly calls: HarnessToolCall[] = []
  definitions: readonly HarnessToolDefinition[] = DEFINITIONS
  result: HarnessToolResult = { content: [{ type: 'text', text: 'tool result' }], isError: false }

  listTools(): Promise<readonly HarnessToolDefinition[]> {
    this.listCalls++
    return Promise.resolve(this.definitions)
  }

  callTool(request: HarnessToolCall): Promise<HarnessToolResult> {
    this.calls.push(request)
    return Promise.resolve(this.result)
  }
}

const readImages: unknown[] = []
const ATTACHMENTS: HarnessAttachments = {
  readImage: async (attachment) => {
    readImages.push(attachment)
    return { attachment, data: new Uint8Array([1, 2, 3]) }
  },
  readFile: async () => new Uint8Array([4, 5]),
}

function imageBlock(): ContentBlock {
  const id =
    brandString<Extract<ContentBlock, { type: 'image' }>['attachment']['attachmentId']>('image-1')
  return {
    type: 'image',
    attachment: { attachmentId: id, mediaType: 'image/png', bytes: 3, width: 1, height: 1 },
  }
}

interface LaunchOptions {
  readonly origin?: HarnessLaunchOrigin
  readonly model?: string
  readonly reasoningEffort?: string
  readonly config?: HarnessLaunchConfig
  readonly tools?: HarnessToolServer
  readonly interactions?: HarnessInteractions
}

function makeLaunch(
  persistence: HarnessPersistenceStore,
  options: LaunchOptions = {},
): HarnessLaunch {
  return {
    sessionId: 'hub-claude-code-test',
    cwd: '/tmp',
    config: options.config ?? { mode: null },
    origin: options.origin ?? { kind: 'create' },
    systemPrompt: 'DSH system prompt',
    tools: options.tools ?? new FakeTools(),
    persistence,
    interactions: options.interactions ?? new FakeInteractions(),
    attachments: ATTACHMENTS,
    signal: new AbortController().signal,
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
  }
}

const sessions: HarnessSession[] = []
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.dispose()
})
function track<T extends HarnessSession>(session: T): T {
  sessions.push(session)
  return session
}

function instanceOf(overrides: Partial<ClaudeInstance> = {}): ClaudeInstance {
  return {
    id: 'claude-code',
    displayName: 'Claude Code',
    executable: null,
    configDir: null,
    env: {},
    defaultModel: 'sonnet',
    defaultMode: 'default',
    defaultReasoningEfforts: { sonnet: 'low' },
    ...overrides,
  }
}

function adapterFor(
  runtime: FakeRuntime,
  discover = async () => ({ executable: '/fake/claude', version: '2.1.336' }),
  instance: ClaudeInstance = instanceOf(),
): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter({ instance, runtime, discover, warn: () => undefined })
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let index = 0; index < 200; index++) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  throw new Error('timed out waiting for ' + label)
}

async function nextEvent(
  iterator: AsyncIterator<HarnessEvent>,
  label: string,
): Promise<HarnessEvent> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      iterator.next().then((result) => {
        if (result.done) throw new Error('event stream closed while waiting for ' + label)
        return result.value
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timed out waiting for ' + label)), 1000)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function textInput(text: string): HarnessInput {
  return {
    type: 'message',
    messages: [{ content: [{ type: 'text', text }], source: { kind: 'user' } }],
  }
}

function cwdHookInput(sessionId: string, oldCwd: string, newCwd: string): CwdChangedHookInput {
  return {
    hook_event_name: 'CwdChanged',
    session_id: sessionId,
    transcript_path: '/tmp/transcript.jsonl',
    cwd: newCwd,
    old_cwd: oldCwd,
    new_cwd: newCwd,
  }
}

function modelSwitchHookInput(
  requestedModel: string | null,
  toModel: string,
  source: PostModelSwitchHookInput['source'] = 'command',
): PostModelSwitchHookInput {
  return {
    hook_event_name: 'PostModelSwitch',
    session_id: 'session-id',
    transcript_path: '/tmp/transcript.jsonl',
    cwd: '/tmp',
    from_model: 'claude-opus-5-5',
    to_model: toModel,
    requested_model: requestedModel,
    source,
    context_tokens: 0,
    prompt_cache_warm: false,
    cache_ttl: '5m',
    estimated_cache_write_usd: 0,
    pricing: 'default',
  }
}

describe('Claude Code adapter', () => {
  it('satisfies the Hub adapter and session contract', async () => {
    const runtime = new FakeRuntime()
    const adapter = adapterFor(runtime)
    const registered = await validateAdapter(adapter)
    expect(registered.info.protocolVersion).toBe(4)
    expect(registered.info.displayName).toBe('Claude Code')
    expect(registered.info.capabilities).toMatchObject({
      steer: true,
      modelSwitch: true,
      modes: true,
      resume: true,
      fork: true,
      revertConversation: true,
      streaming: true,
      timeline: false,
      externalTools: true,
      commands: false,
      skills: false,
      listSessions: true,
      history: true,
      configure: true,
      archive: false,
      describeCatalog: true,
      inputs: ['text', 'image'],
    })
    const session = track(await adapter.openSession(makeLaunch(new MemoryPersistence())))
    validateSession(session, registered.info.capabilities)
    expect(await session.activity()).toEqual([])
  })

  it('reports discovery failure through status', async () => {
    const adapter = new ClaudeCodeAdapter({
      instance: instanceOf(),
      runtime: new FakeRuntime(),
      discover: async () => {
        throw new Error('no claude')
      },
    })
    await expect(adapter.status()).resolves.toEqual({
      available: false,
      diagnostic: 'no claude',
      warnings: [],
      info: [],
    })
  })

  it('reports discovered executable and version through status info', async () => {
    await expect(adapterFor(new FakeRuntime()).status()).resolves.toEqual({
      available: true,
      warnings: [],
      info: [
        { label: '可执行文件', value: '/fake/claude', description: null },
        { label: '版本', value: '2.1.336', description: null },
        { label: '配置目录', value: 'Claude Code 默认', description: null },
        { label: '默认模型', value: 'sonnet', description: null },
        { label: '默认权限模式', value: 'default', description: null },
      ],
    })
  })

  it('applies launch selection, tool server and persistence', async () => {
    const runtime = new FakeRuntime()
    const persistence = new MemoryPersistence()
    const tools = new FakeTools()
    const adapter = adapterFor(runtime)
    const session = track(
      await adapter.openSession(
        makeLaunch(persistence, {
          model: 'sonnet',
          reasoningEffort: 'high',
          config: { mode: 'plan' },
          tools,
        }),
      ),
    )
    const info = await session.describe()
    expect(info.config).toEqual({
      model: 'sonnet',
      reasoningEffort: 'high',
      mode: 'plan',
      providerOptions: {},
    })
    expect(info.catalog.models.map((model) => model.id)).toEqual(['sonnet'])
    expect(info.catalog.modes.map((mode) => mode.id)).toContain('plan')
    expect(info.catalog.providerOptionsSchema).toEqual(PROVIDER_OPTIONS_SCHEMA)
    expect(tools.listCalls).toBeGreaterThan(0)
    const query = runtime.queries[0]!
    expect(query.setModelCalls).toEqual(['sonnet'])
    expect(query.flagCalls).toEqual([{ effortLevel: 'high' }])
    const options = runtime.options[0]!
    expect(options.pathToClaudeCodeExecutable).toBe('/fake/claude')
    expect(options.cwd).toBe('/tmp')
    expect(options.tools).toEqual({ type: 'preset', preset: 'claude_code' })
    expect(options.disallowedTools).toEqual([
      'Agent',
      'Workflow',
      'ListAgents',
      'SendMessage',
      'SubagentHandback',
    ])
    expect(options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' })
    expect(options.settingSources).toEqual(['user', 'project', 'local'])
    expect(options.settings).toBeUndefined()
    expect(options.skills).toBeUndefined()
    expect(options.strictMcpConfig).toBeUndefined()
    expect(options.canUseTool).toBeTypeOf('function')
    expect(options.permissionMode).toBe('plan')
    expect(options.env?.['CLAUDE_CODE_ENTRYPOINT']).toBe(
      process.env['CLAUDE_CODE_ENTRYPOINT'] ?? 'cli',
    )
    const server = options.mcpServers?.['dsh']
    expect(server).toMatchObject({ type: 'sdk', name: 'dsh' })
    expect(server?.type === 'sdk' && server.instance).toBeDefined()
    expect(options.sessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(options.resume).toBeUndefined()
    expect(persistence.writes).toEqual([nativePersistence(options.sessionId!)])
  })

  it('uses instance defaults and environment for catalog and session', async () => {
    const runtime = new FakeRuntime()
    const instance = instanceOf({
      id: 'claude-ds',
      displayName: 'Claude (DS)',
      executable: '/opt/claude',
      configDir: '/tmp/claude-ds',
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1234' },
      defaultModel: 'sonnet',
      defaultMode: 'auto',
      defaultReasoningEfforts: { sonnet: 'low' },
    })
    const adapter = adapterFor(runtime, undefined, instance)
    expect(adapter.id).toBe('claude-ds')
    expect(adapter.type).toBe('claude-code')
    expect((await adapter.describe()).displayName).toBe('Claude (DS)')
    await expect(adapter.status()).resolves.toEqual({
      available: true,
      warnings: [],
      info: [
        { label: '可执行文件', value: '/fake/claude', description: null },
        { label: '版本', value: '2.1.336', description: null },
        { label: '配置目录', value: '/tmp/claude-ds', description: null },
        { label: '默认模型', value: 'sonnet', description: null },
        { label: '默认权限模式', value: 'auto', description: null },
      ],
    })
    const catalog = await adapter.describeCatalog(
      { cwd: '/tmp', config: { mode: null } },
      new AbortController().signal,
    )
    expect(catalog.config).toEqual({
      model: 'sonnet',
      reasoningEffort: 'low',
      mode: 'auto',
      providerOptions: {},
    })
    const catalogOptions = runtime.options[0]!
    expect(catalogOptions.env?.['CLAUDE_CONFIG_DIR']).toBe('/tmp/claude-ds')
    expect(catalogOptions.env?.['ANTHROPIC_BASE_URL']).toBe('http://127.0.0.1:1234')
    expect(catalogOptions.permissionMode).toBe('auto')
    const session = track(await adapter.openSession(makeLaunch(new MemoryPersistence())))
    expect((await session.describe()).config).toEqual({
      model: 'sonnet',
      reasoningEffort: 'low',
      mode: 'auto',
      providerOptions: {},
    })
    const sessionOptions = runtime.options[1]!
    expect(sessionOptions.env?.['CLAUDE_CONFIG_DIR']).toBe('/tmp/claude-ds')
    expect(sessionOptions.env?.['ANTHROPIC_BASE_URL']).toBe('http://127.0.0.1:1234')
    expect(sessionOptions.permissionMode).toBe('auto')
    expect(runtime.queries[1]!.setModelCalls).toEqual(['sonnet'])
    expect(runtime.queries[1]!.flagCalls).toEqual([{ effortLevel: 'low' }])
    const configure = session.configure?.bind(session)
    if (configure === undefined) throw new Error('missing configure')
    await configure({ mode: 'plan' })
    expect(runtime.queries[1]!.permissionModes).toEqual(['plan'])
    await configure({ mode: null })
    expect(runtime.queries[1]!.permissionModes).toEqual(['plan', 'auto'])
    expect((await session.describe()).config.mode).toBe('auto')
  })

  it('updates instance defaults in place without changing the adapter id', async () => {
    const runtime = new FakeRuntime()
    const adapter = adapterFor(runtime)
    adapter.updateInstance(
      instanceOf({
        displayName: 'Renamed',
        configDir: '/tmp/new',
        env: { ANTHROPIC_BASE_URL: 'http://new' },
        defaultModel: 'sonnet',
        defaultMode: 'plan',
      }),
    )
    expect((await adapter.describe()).displayName).toBe('Renamed')
    const catalog = await adapter.describeCatalog(
      { cwd: '/tmp', config: { mode: null } },
      new AbortController().signal,
    )
    expect(catalog.config).toEqual({
      model: 'sonnet',
      reasoningEffort: 'low',
      mode: 'plan',
      providerOptions: {},
    })
    expect(runtime.options[0]!.env?.['CLAUDE_CONFIG_DIR']).toBe('/tmp/new')
    expect(runtime.options[0]!.env?.['ANTHROPIC_BASE_URL']).toBe('http://new')
    expect(() => {
      adapter.updateInstance(instanceOf({ id: 'other' }))
    }).toThrow(/adapter id/)
  })

  it('returns concrete reasoning efforts only for models that support them', async () => {
    const runtime = new FakeRuntime()
    runtime.init = {
      models: [
        { value: 'default', displayName: 'Default' },
        { value: 'haiku', displayName: 'Haiku' },
        { value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: ['low', 'high'] },
      ],
    }
    const adapter = adapterFor(
      runtime,
      undefined,
      instanceOf({
        defaultModel: 'sonnet',
        defaultReasoningEfforts: { sonnet: 'low' },
      }),
    )
    const supported = await adapter.describeCatalog(
      { cwd: '/tmp', model: 'sonnet', config: { mode: null } },
      new AbortController().signal,
    )
    expect(supported.config).toEqual({
      model: 'sonnet',
      reasoningEffort: 'low',
      mode: 'default',
      providerOptions: {},
    })
    expect(supported.catalog.models).toEqual([
      { id: 'haiku', name: 'Haiku', reasoningEfforts: [], defaultReasoningEffort: null },
      {
        id: 'sonnet',
        name: 'Sonnet',
        reasoningEfforts: [{ id: 'low' }, { id: 'high' }],
        defaultReasoningEffort: 'low',
      },
    ])
    const unsupported = await adapter.describeCatalog(
      { cwd: '/tmp', model: 'haiku', config: { mode: null } },
      new AbortController().signal,
    )
    expect(unsupported.config).toEqual({
      model: 'haiku',
      reasoningEffort: null,
      mode: 'default',
      providerOptions: {},
    })
    const session = track(
      await adapter.openSession(makeLaunch(new MemoryPersistence(), { model: 'haiku' })),
    )
    expect((await session.describe()).config).toEqual({
      model: 'haiku',
      reasoningEffort: null,
      mode: 'default',
      providerOptions: {},
    })
    await expect(
      adapter.describeCatalog(
        { cwd: '/tmp', model: 'haiku', reasoningEffort: 'low', config: { mode: null } },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/unknown Claude Code reasoning effort/)
  })

  it('disables native session discovery for instances with custom config directories', async () => {
    const configured = adapterFor(
      new FakeRuntime(),
      undefined,
      instanceOf({ configDir: '/tmp/claude-ds' }),
    )
    expect((await configured.describe()).capabilities).toMatchObject({
      listSessions: false,
      history: false,
    })
    const envConfigured = adapterFor(
      new FakeRuntime(),
      undefined,
      instanceOf({ env: { CLAUDE_CONFIG_DIR: '/tmp/claude-ds' } }),
    )
    expect((await envConfigured.describe()).capabilities).toMatchObject({
      listSessions: false,
      history: false,
    })
    expect((await adapterFor(new FakeRuntime()).describe()).capabilities).toMatchObject({
      listSessions: true,
      history: true,
    })
  })

  it('keeps one instance snapshot across an in-flight discovery', async () => {
    const runtime = new FakeRuntime()
    let release: (() => void) | undefined
    const adapter = adapterFor(
      runtime,
      () =>
        new Promise((resolve) => {
          release = () => {
            resolve({ executable: '/old/claude', version: '2.1.336' })
          }
        }),
      instanceOf({ configDir: '/old-dir', env: { CUSTOM: 'old' }, defaultMode: 'plan' }),
    )
    const catalogPromise = adapter.describeCatalog(
      { cwd: '/tmp', config: { mode: null } },
      new AbortController().signal,
    )
    adapter.updateInstance(
      instanceOf({ configDir: '/new-dir', env: { CUSTOM: 'new' }, defaultMode: 'auto' }),
    )
    if (release === undefined) throw new Error('discovery did not start')
    release()
    const catalog = await catalogPromise
    expect(catalog.config.mode).toBe('plan')
    expect(runtime.options[0]!.env?.['CLAUDE_CONFIG_DIR']).toBe('/old-dir')
    expect(runtime.options[0]!.env?.['CUSTOM']).toBe('old')
  })

  it('routes native tool permissions through Hub interactions', async () => {
    const runtime = new FakeRuntime()
    const interactions = new FakeInteractions(() => ({
      kind: 'permission',
      decision: 'allowed-once',
      actionId: 'allow',
      updatedInput: null,
    }))
    track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence(), { interactions })),
    )
    const canUseTool = runtime.options[0]?.canUseTool
    if (canUseTool === undefined) throw new Error('missing canUseTool')
    const result = await canUseTool(
      'Bash',
      { command: 'ls' },
      {
        signal: new AbortController().signal,
        toolUseID: 'tool-1',
        requestId: 'request-1',
        title: 'Claude wants to run ls',
      },
    )
    expect(result).toEqual({
      behavior: 'allow',
      updatedInput: { command: 'ls' },
      decisionClassification: 'user_temporary',
    })
    expect(interactions.requests).toEqual([
      {
        kind: 'permission',
        title: 'Claude wants to run ls',
        description: '{"command":"ls"}',
        actions: [
          { id: 'allow', label: 'Allow', behavior: 'allow', variant: 'primary' },
          { id: 'deny', label: 'Deny', behavior: 'deny', variant: 'danger' },
        ],
      },
    ])
  })

  it('forwards Claude permission suggestions as an always-allow action with updatedPermissions', async () => {
    const runtime = new FakeRuntime()
    const interactions = new FakeInteractions(() => ({
      kind: 'permission',
      decision: 'allowed-once',
      actionId: 'allow-always',
      updatedInput: null,
    }))
    track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence(), { interactions })),
    )
    const canUseTool = runtime.options[0]?.canUseTool
    if (canUseTool === undefined) throw new Error('missing canUseTool')
    const suggestions = [
      {
        type: 'addRules' as const,
        rules: [{ toolName: 'Bash', ruleContent: 'ls' }],
        behavior: 'allow' as const,
        destination: 'session' as const,
      },
    ]
    const result = await canUseTool(
      'Bash',
      { command: 'ls' },
      {
        signal: new AbortController().signal,
        toolUseID: 'tool-1',
        requestId: 'request-1',
        title: 'Claude wants to run ls',
        suggestions,
      },
    )
    expect(result).toEqual({
      behavior: 'allow',
      updatedInput: { command: 'ls' },
      updatedPermissions: suggestions,
      decisionClassification: 'user_permanent',
    })
    expect(interactions.requests).toEqual([
      {
        kind: 'permission',
        title: 'Claude wants to run ls',
        description: '{"command":"ls"}',
        actions: [
          { id: 'allow', label: 'Allow', behavior: 'allow', variant: 'primary' },
          {
            id: 'allow-always',
            label: 'Always allow this session',
            behavior: 'allow',
            variant: 'secondary',
          },
          { id: 'deny', label: 'Deny', behavior: 'deny', variant: 'danger' },
        ],
      },
    ])
  })

  it('omits the always-allow action when Claude suppresses persistent rules', async () => {
    const runtime = new FakeRuntime()
    const interactions = new FakeInteractions(() => ({
      kind: 'permission',
      decision: 'allowed-once',
      actionId: 'allow',
      updatedInput: null,
    }))
    track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence(), { interactions })),
    )
    const canUseTool = runtime.options[0]?.canUseTool
    if (canUseTool === undefined) throw new Error('missing canUseTool')
    const result = await canUseTool(
      'Bash',
      { command: 'ls' },
      {
        signal: new AbortController().signal,
        toolUseID: 'tool-1',
        requestId: 'request-1',
        title: 'Claude wants to run ls',
        suppressAlwaysAllowRule: true,
        suggestions: [
          {
            type: 'addRules',
            rules: [{ toolName: 'Bash', ruleContent: 'ls' }],
            behavior: 'allow',
            destination: 'projectSettings',
          },
        ],
      },
    )
    expect(result).toEqual({
      behavior: 'allow',
      updatedInput: { command: 'ls' },
      decisionClassification: 'user_temporary',
    })
    const request = interactions.requests[0]
    expect(request?.kind).toBe('permission')
    if (request?.kind !== 'permission') throw new Error('expected permission request')
    expect(request.actions.map((action) => action.id)).toEqual(['allow', 'deny'])
  })

  it('fails closed on denied or failed permissions', async () => {
    const deniedRuntime = new FakeRuntime()
    const deniedInteractions = new FakeInteractions(() => ({
      kind: 'permission',
      decision: 'rejected',
      actionId: null,
      reason: 'nope',
    }))
    track(
      await adapterFor(deniedRuntime).openSession(
        makeLaunch(new MemoryPersistence(), { interactions: deniedInteractions }),
      ),
    )
    const deniedTool = deniedRuntime.options[0]?.canUseTool
    if (deniedTool === undefined) throw new Error('missing canUseTool')
    const baseOptions = {
      signal: new AbortController().signal,
      toolUseID: 'tool-1',
      requestId: 'request-1',
    }
    await expect(deniedTool('Read', { file_path: '/tmp/a' }, baseOptions)).resolves.toEqual({
      behavior: 'deny',
      message: 'nope',
    })
    const failedRuntime = new FakeRuntime()
    const failedInteractions = new FakeInteractions(() => {
      throw new Error('no answerer')
    })
    track(
      await adapterFor(failedRuntime).openSession(
        makeLaunch(new MemoryPersistence(), { interactions: failedInteractions }),
      ),
    )
    const failedTool = failedRuntime.options[0]?.canUseTool
    if (failedTool === undefined) throw new Error('missing canUseTool')
    await expect(failedTool('Read', { file_path: '/tmp/a' }, baseOptions)).resolves.toEqual({
      behavior: 'deny',
      message: 'no answerer',
    })
  })

  it('maps AskUserQuestion to Hub questions and fills updated input answers', async () => {
    const runtime = new FakeRuntime()
    const interactions = new FakeInteractions(() => ({
      kind: 'questions',
      answers: [
        { id: 'q1', selected: ['B'] },
        { id: 'q2', selected: ['A', 'B'], custom: 'other' },
      ],
    }))
    track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence(), { interactions })),
    )
    const canUseTool = runtime.options[0]?.canUseTool
    if (canUseTool === undefined) throw new Error('missing canUseTool')
    const input = {
      questions: [
        {
          question: 'Pick one',
          header: 'Pick',
          options: [{ label: 'A', description: 'first' }, { label: 'B' }],
        },
        { question: 'Pick many', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true },
      ],
    }
    const result = await canUseTool('AskUserQuestion', input, {
      signal: new AbortController().signal,
      toolUseID: 'tool-2',
      requestId: 'request-2',
    })
    expect(interactions.requests).toEqual([
      {
        kind: 'questions',
        questions: [
          {
            id: 'q1',
            question: 'Pick one',
            header: 'Pick',
            options: [{ label: 'A', description: 'first' }, { label: 'B' }],
          },
          {
            id: 'q2',
            question: 'Pick many',
            options: [{ label: 'A' }, { label: 'B' }],
            multiSelect: true,
          },
        ],
      },
    ])
    expect(result).toEqual({
      behavior: 'allow',
      updatedInput: { ...input, answers: { 'Pick one': 'B', 'Pick many': 'A, B, other' } },
    })
  })

  it('maps ExitPlanMode to Hub plan decisions and leaves plan mode on approval', async () => {
    const runtime = new FakeRuntime()
    const interactions = new FakeInteractions(() => ({ kind: 'plan', approved: true }))
    const session = track(
      await adapterFor(runtime).openSession(
        makeLaunch(new MemoryPersistence(), {
          config: { mode: 'plan' },
          interactions,
        }),
      ),
    )
    const canUseTool = runtime.options[0]?.canUseTool
    if (canUseTool === undefined) throw new Error('missing canUseTool')
    const input = { plan: '# Plan\nDo it.' }
    const result = await canUseTool('ExitPlanMode', input, {
      signal: new AbortController().signal,
      toolUseID: 'tool-3',
      requestId: 'request-3',
    })
    expect(result).toEqual({ behavior: 'allow', updatedInput: input })
    expect(interactions.requests).toEqual([{ kind: 'plan', plan: input.plan }])
    expect(runtime.queries[0]!.permissionModes).toEqual(['acceptEdits'])
    expect((await session.describe()).config.mode).toBe('acceptEdits')
  })

  it('denies a rejected plan without switching mode', async () => {
    const runtime = new FakeRuntime()
    const interactions = new FakeInteractions(() => ({
      kind: 'plan',
      approved: false,
      feedback: 'add tests',
    }))
    const session = track(
      await adapterFor(runtime).openSession(
        makeLaunch(new MemoryPersistence(), {
          config: { mode: 'plan' },
          interactions,
        }),
      ),
    )
    const canUseTool = runtime.options[0]?.canUseTool
    if (canUseTool === undefined) throw new Error('missing canUseTool')
    const result = await canUseTool(
      'ExitPlanMode',
      { plan: 'Do it.' },
      {
        signal: new AbortController().signal,
        toolUseID: 'tool-4',
        requestId: 'request-4',
      },
    )
    expect(result).toEqual({ behavior: 'deny', message: 'add tests' })
    expect(runtime.queries[0]!.permissionModes).toEqual([])
    expect((await session.describe()).config.mode).toBe('plan')
  })

  it('marks resumed sessions to render the current preset append fresh', async () => {
    const runtime = new FakeRuntime()
    const store = new MemoryPersistence(nativePersistence('parent'))
    track(await adapterFor(runtime).openSession(makeLaunch(store, { origin: { kind: 'resume' } })))
    expect(runtime.options[0]?.systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
      snapshot: false,
    })
  })

  it('hides the Claude Code default alias and resolves it to a concrete model', async () => {
    const runtime = new FakeRuntime()
    runtime.init = {
      models: [
        { value: 'default', displayName: 'Default', resolvedModel: 'claude-sonnet-5-5' },
        {
          value: 'sonnet',
          displayName: 'Sonnet',
          resolvedModel: 'claude-sonnet-5-5',
          supportedEffortLevels: ['low', 'high'],
        },
      ],
    }
    const adapter = adapterFor(
      runtime,
      undefined,
      instanceOf({
        defaultModel: 'default',
        defaultReasoningEfforts: { default: 'low' },
      }),
    )
    const catalog = await adapter.describeCatalog(
      { cwd: '/tmp', model: 'default', config: { mode: null } },
      new AbortController().signal,
    )
    expect(catalog.config).toEqual({
      model: 'sonnet',
      reasoningEffort: 'low',
      mode: 'default',
      providerOptions: {},
    })
    expect(catalog.catalog.models.map((model) => model.id)).toEqual(['sonnet'])
    expect(catalog.catalog.models[0]).toMatchObject({ id: 'sonnet', defaultReasoningEffort: 'low' })
    const session = track(
      await adapter.openSession(makeLaunch(new MemoryPersistence(), { model: 'default' })),
    )
    expect((await session.describe()).config).toEqual({
      model: 'sonnet',
      reasoningEffort: 'low',
      mode: 'default',
      providerOptions: {},
    })
    expect((await session.describe()).catalog.models.map((model) => model.id)).toEqual(['sonnet'])
    expect(runtime.queries.at(-1)!.setModelCalls).toEqual(['sonnet'])
  })

  it('preserves requested resolved model ids and accepts explicit model ids', async () => {
    const runtime = new FakeRuntime()
    runtime.init = {
      models: [
        { value: 'default', displayName: 'Default', resolvedModel: 'claude-opus-5-5' },
        {
          value: 'sonnet',
          displayName: 'Sonnet',
          resolvedModel: 'claude-sonnet-5-5',
          supportedEffortLevels: ['low', 'high'],
        },
      ],
    }
    const adapter = adapterFor(runtime)
    const mapped = await adapter.describeCatalog(
      { cwd: '/tmp', model: 'claude-sonnet-5-5', config: { mode: null } },
      new AbortController().signal,
    )
    expect(mapped.config).toEqual({
      model: 'sonnet',
      reasoningEffort: 'low',
      mode: 'default',
      providerOptions: {},
    })
    expect(mapped.catalog.models.map((model) => model.id)).toEqual(['sonnet'])
    const explicit = await adapter.describeCatalog(
      { cwd: '/tmp', model: 'deepseek-flash', config: { mode: null } },
      new AbortController().signal,
    )
    expect(explicit.config).toEqual({
      model: 'deepseek-flash',
      reasoningEffort: 'low',
      mode: 'default',
      providerOptions: {},
    })
    expect(explicit.catalog.models.map((model) => model.id)).toEqual(['sonnet', 'deepseek-flash'])
    expect(explicit.catalog.models.find((model) => model.id === 'deepseek-flash')).toEqual({
      id: 'deepseek-flash',
      reasoningEfforts: [
        { id: 'low' },
        { id: 'medium' },
        { id: 'high' },
        { id: 'xhigh' },
        { id: 'max' },
      ],
      defaultReasoningEffort: 'low',
    })
    const session = track(
      await adapter.openSession(makeLaunch(new MemoryPersistence(), { model: 'deepseek-flash' })),
    )
    expect((await session.describe()).config).toEqual({
      model: 'deepseek-flash',
      reasoningEffort: 'low',
      mode: 'default',
      providerOptions: {},
    })
    expect((await session.describe()).catalog.models.map((model) => model.id)).toEqual([
      'sonnet',
      'deepseek-flash',
    ])
    expect(runtime.queries.at(-1)!.setModelCalls).toEqual(['deepseek-flash'])
    const fullSession = track(
      await adapter.openSession(
        makeLaunch(new MemoryPersistence(), { model: 'claude-sonnet-5-5' }),
      ),
    )
    expect((await fullSession.describe()).config.model).toBe('sonnet')
    expect((await fullSession.describe()).catalog.models.map((model) => model.id)).toEqual([
      'sonnet',
    ])
    expect(runtime.queries.at(-1)!.setModelCalls).toEqual(['sonnet'])
  })

  it('exposes pre-create catalog through describeCatalog', async () => {
    const runtime = new FakeRuntime()
    const adapter = adapterFor(runtime)
    const controller = new AbortController()
    const info: HarnessCatalogInfo = await adapter.describeCatalog(
      {
        cwd: '/tmp',
        model: 'sonnet',
        reasoningEffort: 'low',
        config: { mode: 'plan' },
      },
      controller.signal,
    )
    expect(info.config).toEqual({
      model: 'sonnet',
      reasoningEffort: 'low',
      mode: 'plan',
      providerOptions: {},
    })
    expect(info.catalog.models.map((model) => model.id)).toEqual(['sonnet'])
    expect(info.catalog.modes.map((mode) => mode.id)).toContain('plan')
    expect(info.commands).toEqual([])
    expect(info.skills).toEqual([])
    expect(runtime.options[0]?.persistSession).toBe(false)
    expect(runtime.queries[0]!.closed).toBe(true)
    const explicit = await adapter.describeCatalog(
      { cwd: '/tmp', model: 'missing', config: { mode: null } },
      controller.signal,
    )
    expect(explicit.config.model).toBe('missing')
    expect(explicit.catalog.models.map((model) => model.id)).toContain('missing')
    await expect(
      adapter.describeCatalog(
        { cwd: '/tmp', config: { mode: null, providerOptions: { x: true } } },
        controller.signal,
      ),
    ).rejects.toThrow(/provider options/)
  })

  it('translates a full streamed turn and tool call', async () => {
    const runtime = new FakeRuntime()
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    const iterator = session.events()[Symbol.asyncIterator]()
    await session.send(textInput('hi'), 'followup', { turnId: 'turn-1' })
    await waitFor(() => runtime.inputs.length === 1, 'followup input')
    const input = runtime.inputs[0]!
    expect(input.type).toBe('user')
    expect(input.message).toEqual({ role: 'user', content: [{ type: 'text', text: 'hi' }] })
    expect(input.origin).toEqual({ kind: 'human' })
    expect(input.shouldQuery).toBeUndefined()
    expect(input.priority).toBeUndefined()
    expect(input.session_id).toBe(runtime.options[0]!.sessionId)
    const query = runtime.queries[0]!
    query.push({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'he' } },
    })
    query.push({
      type: 'assistant',
      uuid: 'assistant-1',
      message: {
        role: 'assistant',
        model: 'claude-sonnet',
        usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 3 },
        content: [
          { type: 'text', text: 'hello' },
          { type: 'tool_use', id: 't1', name: 'mcp__dsh__read', input: { path: 'x' } },
        ],
      },
    })
    expect(await nextEvent(iterator, 'delta')).toEqual({
      type: 'assistant-delta',
      turnId: 'turn-1',
      block: 'text',
      index: 0,
      text: 'he',
    })
    const assistant = await nextEvent(iterator, 'assistant')
    expect(assistant).toMatchObject({
      type: 'assistant',
      turnId: 'turn-1',
      model: 'claude-sonnet',
      content: [
        { type: 'text', text: 'hello' },
        { type: 'tool-call', id: 't1', name: 'read', arguments: JSON.stringify({ path: 'x' }) },
      ],
      usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3 },
    })
    expect('revertToken' in assistant).toBe(false)
    query.push({
      type: 'assistant',
      uuid: 'assistant-2',
      message: {
        role: 'assistant',
        model: 'claude-sonnet',
        content: [{ type: 'text', text: 'done' }],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    })
    expect(await nextEvent(iterator, 'final assistant')).toMatchObject({
      type: 'assistant',
      turnId: 'turn-1',
      revertToken: 'assistant-2',
    })
    query.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      queued_turn_count: 0,
    })
    expect(await nextEvent(iterator, 'turn end')).toEqual({
      type: 'turn-end',
      turnId: 'turn-1',
      reason: 'completed',
    })
  })

  it('merges split assistant blocks of one Claude message before committing', async () => {
    const runtime = new FakeRuntime()
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    const iterator = session.events()[Symbol.asyncIterator]()
    await session.send(textInput('hi'), 'followup', { turnId: 'turn-merge' })
    await waitFor(() => runtime.inputs.length === 1, 'input')
    const query = runtime.queries[0]!
    const base = {
      role: 'assistant',
      id: 'msg-1',
      model: 'claude-opus',
      usage: { input_tokens: 5, output_tokens: 1 },
    }
    query.push({
      type: 'assistant',
      uuid: 'u-think',
      message: { ...base, content: [{ type: 'thinking', thinking: '' }] },
    })
    query.push({
      type: 'assistant',
      uuid: 'u-text',
      message: { ...base, content: [{ type: 'text', text: 'checking' }] },
    })
    query.push({
      type: 'assistant',
      uuid: 'u-tool',
      message: {
        ...base,
        content: [{ type: 'tool_use', id: 't1', name: 'mcp__dsh__read', input: { path: 'x' } }],
      },
    })
    const assistant = await nextEvent(iterator, 'merged assistant')
    expect(assistant).toEqual({
      type: 'assistant',
      turnId: 'turn-merge',
      model: 'claude-opus',
      usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 },
      content: [
        { type: 'text', text: 'checking' },
        { type: 'tool-call', id: 't1', name: 'read', arguments: JSON.stringify({ path: 'x' }) },
      ],
    })
    query.push({
      type: 'assistant',
      uuid: 'u-done',
      message: {
        role: 'assistant',
        id: 'msg-2',
        model: 'claude-opus',
        content: [{ type: 'text', text: 'done' }],
      },
    })
    query.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      queued_turn_count: 0,
    })
    expect(await nextEvent(iterator, 'final assistant')).toEqual({
      type: 'assistant',
      turnId: 'turn-merge',
      model: 'claude-opus',
      content: [{ type: 'text', text: 'done' }],
      revertToken: 'u-done',
    })
    expect(await nextEvent(iterator, 'turn end')).toEqual({
      type: 'turn-end',
      turnId: 'turn-merge',
      reason: 'completed',
    })
  })

  it('flushes merged text-only assistant blocks before turn end', async () => {
    const runtime = new FakeRuntime()
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    const iterator = session.events()[Symbol.asyncIterator]()
    await session.send(textInput('hi'), 'followup', { turnId: 'turn-text' })
    await waitFor(() => runtime.inputs.length === 1, 'input')
    const query = runtime.queries[0]!
    query.push({
      type: 'assistant',
      uuid: 'u-1',
      message: { id: 'msg-1', role: 'assistant', content: [{ type: 'text', text: 'hel' }] },
    })
    query.push({
      type: 'assistant',
      uuid: 'u-2',
      message: { id: 'msg-1', role: 'assistant', content: [{ type: 'text', text: 'lo' }] },
    })
    query.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      queued_turn_count: 0,
    })
    expect(await nextEvent(iterator, 'assistant')).toEqual({
      type: 'assistant',
      turnId: 'turn-text',
      content: [
        { type: 'text', text: 'hel' },
        { type: 'text', text: 'lo' },
      ],
      revertToken: 'u-2',
    })
    expect(await nextEvent(iterator, 'turn end')).toEqual({
      type: 'turn-end',
      turnId: 'turn-text',
      reason: 'completed',
    })
  })

  it('keeps stream block indexes stable across claude messages in one step', async () => {
    const runtime = new FakeRuntime()
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    const iterator = session.events()[Symbol.asyncIterator]()
    await session.send(textInput('hi'), 'followup', { turnId: 'turn-stream' })
    await waitFor(() => runtime.inputs.length === 1, 'input')
    const query = runtime.queries[0]!
    const stream = (event: unknown): void => {
      query.push({ type: 'stream_event', event })
    }
    stream({ type: 'message_start', message: { id: 'msg-1' } })
    stream({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: '' },
    })
    stream({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'plan' },
    })
    query.push({
      type: 'assistant',
      uuid: 'u1',
      message: {
        id: 'msg-1',
        role: 'assistant',
        model: 'claude-opus',
        content: [{ type: 'thinking', thinking: 'plan' }],
      },
    })
    stream({ type: 'message_start', message: { id: 'msg-2' } })
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })
    query.push({
      type: 'assistant',
      uuid: 'u2',
      message: {
        id: 'msg-2',
        role: 'assistant',
        model: 'claude-opus',
        content: [{ type: 'text', text: 'ok' }],
      },
    })
    query.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      queued_turn_count: 0,
    })
    const events: HarnessEvent[] = []
    for (let i = 0; i < 5; i++) events.push(await nextEvent(iterator, 'stream event ' + i))
    expect(events).toEqual([
      {
        type: 'assistant-delta',
        turnId: 'turn-stream',
        block: 'reasoning',
        index: 0,
        text: 'plan',
      },
      {
        type: 'assistant',
        turnId: 'turn-stream',
        content: [{ type: 'reasoning', text: 'plan' }],
        model: 'claude-opus',
        revertToken: 'u1',
      },
      { type: 'assistant-delta', turnId: 'turn-stream', block: 'text', index: 0, text: 'ok' },
      {
        type: 'assistant',
        turnId: 'turn-stream',
        content: [{ type: 'text', text: 'ok' }],
        model: 'claude-opus',
        revertToken: 'u2',
      },
      { type: 'turn-end', turnId: 'turn-stream', reason: 'completed' },
    ])
  })

  it('assigns distinct hub block indexes across claude messages without a committed assistant', async () => {
    const runtime = new FakeRuntime()
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    const iterator = session.events()[Symbol.asyncIterator]()
    await session.send(textInput('hi'), 'followup', { turnId: 'turn-reindex' })
    await waitFor(() => runtime.inputs.length === 1, 'input')
    const query = runtime.queries[0]!
    query.push({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-1' } } })
    query.push({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'hmm' },
      },
    })
    query.push({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-2' } } })
    query.push({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } },
    })
    const first = await nextEvent(iterator, 'first delta')
    expect(first).toEqual({
      type: 'assistant-delta',
      turnId: 'turn-reindex',
      block: 'reasoning',
      index: 0,
      text: 'hmm',
    })
    const second = await nextEvent(iterator, 'second delta')
    expect(second).toEqual({
      type: 'assistant-delta',
      turnId: 'turn-reindex',
      block: 'text',
      index: 1,
      text: 'done',
    })
  })

  it('reports native Claude Code tool calls through Hub external tool events', async () => {
    const runtime = new FakeRuntime()
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    const iterator = session.events()[Symbol.asyncIterator]()
    await session.send(textInput('run ls'), 'followup', { turnId: 'turn-native' })
    await waitFor(() => runtime.inputs.length === 1, 'input')
    const query = runtime.queries[0]!
    query.push({
      type: 'assistant',
      uuid: 'native-tool',
      message: {
        id: 'msg-native-1',
        role: 'assistant',
        model: 'claude-opus',
        content: [{ type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: { command: 'ls' } }],
      },
    })
    expect(await nextEvent(iterator, 'external tool call')).toEqual({
      type: 'external-tool-call',
      turnId: 'turn-native',
      call: {
        id: 'toolu_bash',
        kind: 'shell',
        kindVersion: 1,
        name: 'Bash',
        data: { command: 'ls', cwd: null, description: null },
      },
    })
    query.push({
      type: 'user',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_bash', content: 'README.md' }],
      },
    })
    expect(await nextEvent(iterator, 'external tool result')).toEqual({
      type: 'external-tool-result',
      turnId: 'turn-native',
      result: {
        id: 'toolu_bash',
        kind: 'shell',
        kindVersion: 1,
        outcome: { status: 'completed', output: 'README.md', error: null, truncated: false },
        data: { exitCode: 0 },
      },
    })
    query.push({
      type: 'user',
      isReplay: true,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_bash', content: 'old replay' }],
      },
    })
    query.push({
      type: 'assistant',
      uuid: 'native-done',
      message: {
        id: 'msg-native-2',
        role: 'assistant',
        model: 'claude-opus',
        content: [{ type: 'text', text: 'done' }],
      },
    })
    query.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      queued_turn_count: 0,
    })
    const assistant = await nextEvent(iterator, 'assistant after native tool')
    expect(assistant).toMatchObject({
      type: 'assistant',
      turnId: 'turn-native',
      content: [{ type: 'text', text: 'done' }],
    })
    expect(await nextEvent(iterator, 'turn end')).toEqual({
      type: 'turn-end',
      turnId: 'turn-native',
      reason: 'completed',
    })
  })

  it('settles unfinished native tool calls before turn end and on cancellation', async () => {
    const runtime = new FakeRuntime()
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    const iterator = session.events()[Symbol.asyncIterator]()
    await session.send(textInput('first'), 'followup', { turnId: 'turn-missing' })
    await waitFor(() => runtime.inputs.length === 1, 'first input')
    const query = runtime.queries[0]!
    query.push({
      type: 'assistant',
      uuid: 'native-missing',
      message: {
        id: 'msg-missing',
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'toolu_missing', name: 'Read', input: { file_path: 'a' } },
        ],
      },
    })
    expect(await nextEvent(iterator, 'external tool call')).toEqual({
      type: 'external-tool-call',
      turnId: 'turn-missing',
      call: {
        id: 'toolu_missing',
        kind: 'read',
        kindVersion: 1,
        name: 'Read',
        data: { path: 'a', offset: null, limit: null },
      },
    })
    query.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      queued_turn_count: 0,
    })
    expect(await nextEvent(iterator, 'failed external tool result')).toEqual({
      type: 'external-tool-result',
      turnId: 'turn-missing',
      result: {
        id: 'toolu_missing',
        kind: 'read',
        kindVersion: 1,
        outcome: {
          status: 'failed',
          output: null,
          error: 'Tool result was not reported',
          truncated: false,
        },
        data: null,
      },
    })
    expect(await nextEvent(iterator, 'turn end')).toEqual({
      type: 'turn-end',
      turnId: 'turn-missing',
      reason: 'completed',
    })

    await session.send(textInput('second'), 'followup', { turnId: 'turn-cancel' })
    await waitFor(() => runtime.inputs.length === 2, 'second input')
    query.push({
      type: 'assistant',
      uuid: 'native-cancel',
      message: {
        id: 'msg-cancel',
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'toolu_cancel', name: 'Bash', input: { command: 'sleep 5' } },
        ],
      },
    })
    expect(await nextEvent(iterator, 'cancel external tool call')).toEqual({
      type: 'external-tool-call',
      turnId: 'turn-cancel',
      call: {
        id: 'toolu_cancel',
        kind: 'shell',
        kindVersion: 1,
        name: 'Bash',
        data: { command: 'sleep 5', cwd: null, description: null },
      },
    })
    const interrupt = session.interrupt()
    await waitFor(() => query.interruptCalls === 1, 'interrupt call')
    query.push({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['aborted'],
    })
    expect(await nextEvent(iterator, 'cancelled external tool result')).toEqual({
      type: 'external-tool-result',
      turnId: 'turn-cancel',
      result: {
        id: 'toolu_cancel',
        kind: 'shell',
        kindVersion: 1,
        outcome: { status: 'cancelled', output: null, error: null, truncated: false },
        data: { exitCode: null },
      },
    })
    expect(await nextEvent(iterator, 'aborted turn')).toEqual({
      type: 'turn-end',
      turnId: 'turn-cancel',
      reason: 'aborted',
    })
    await interrupt
  })

  it('reports Claude Code working directory changes as Hub cwd events', async () => {
    const runtime = new FakeRuntime()
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    const iterator = session.events()[Symbol.asyncIterator]()
    const matchers = runtime.options[0]?.hooks?.CwdChanged
    expect(matchers).toHaveLength(1)
    const callback = matchers?.[0]?.hooks[0]
    if (callback === undefined) throw new Error('missing CwdChanged hook')
    const options = { signal: new AbortController().signal }
    expect(
      await callback(cwdHookInput('session-id', '/tmp', '/tmp/next'), undefined, options),
    ).toEqual({ continue: true })
    expect(await nextEvent(iterator, 'cwd event')).toEqual({ type: 'cwd', cwd: '/tmp/next' })
    await callback(cwdHookInput('session-id', '/tmp/next', '/tmp/next'), undefined, options)
    await callback(cwdHookInput('session-id', '/tmp/next', '/tmp/third'), undefined, options)
    expect(await nextEvent(iterator, 'second cwd event')).toEqual({
      type: 'cwd',
      cwd: '/tmp/third',
    })
  })

  it('replays a working directory change reported during initialization', async () => {
    const runtime = new FakeRuntime()
    runtime.onQuery = (options) => {
      const callback = options.hooks?.CwdChanged?.[0]?.hooks[0]
      if (callback !== undefined) {
        void callback(cwdHookInput('session-id', '/tmp', '/tmp/restored'), undefined, {
          signal: new AbortController().signal,
        })
      }
    }
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    const iterator = session.events()[Symbol.asyncIterator]()
    expect(await nextEvent(iterator, 'initial cwd event')).toEqual({
      type: 'cwd',
      cwd: '/tmp/restored',
    })
  })

  it('reports native Claude Code model switches and explicit models to Hub', async () => {
    const runtime = new FakeRuntime()
    runtime.init = {
      models: [
        {
          value: 'default',
          displayName: 'Default',
          resolvedModel: 'claude-opus-5-5',
          supportedEffortLevels: ['low', 'high'],
        },
        {
          value: 'sonnet',
          displayName: 'Sonnet',
          resolvedModel: 'claude-sonnet-5-5',
          supportedEffortLevels: ['low', 'high'],
        },
      ],
    }
    const session = track(
      await adapterFor(runtime).openSession(
        makeLaunch(new MemoryPersistence(), { model: 'default', reasoningEffort: 'high' }),
      ),
    )
    const iterator = session.events()[Symbol.asyncIterator]()
    const matchers = runtime.options[0]?.hooks?.PostModelSwitch
    expect(matchers).toHaveLength(1)
    const callback = matchers?.[0]?.hooks[0]
    if (callback === undefined) throw new Error('missing PostModelSwitch hook')
    const options = { signal: new AbortController().signal }
    expect(
      await callback(
        modelSwitchHookInput('claude-sonnet-5-5', 'claude-sonnet-5-5'),
        undefined,
        options,
      ),
    ).toEqual({ continue: true })
    const switched = await nextEvent(iterator, 'model switch event')
    expect(switched).toMatchObject({
      type: 'config',
      config: { model: 'sonnet', reasoningEffort: 'low', mode: 'default', providerOptions: {} },
    })
    if (switched.type !== 'config') throw new Error('expected config event')
    expect(switched.catalog.models.map((model) => model.id)).toEqual(['sonnet', 'claude-opus-5-5'])
    expect((await session.describe()).config).toEqual({
      model: 'sonnet',
      reasoningEffort: 'low',
      mode: 'default',
      providerOptions: {},
    })
    expect(
      await callback(modelSwitchHookInput('deepseek-flash', 'deepseek-flash'), undefined, options),
    ).toEqual({ continue: true })
    const explicit = await nextEvent(iterator, 'explicit model switch event')
    expect(explicit).toMatchObject({
      type: 'config',
      config: {
        model: 'deepseek-flash',
        reasoningEffort: 'low',
        mode: 'default',
        providerOptions: {},
      },
    })
    if (explicit.type !== 'config') throw new Error('expected config event')
    expect(explicit.catalog.models.map((model) => model.id)).toEqual([
      'sonnet',
      'claude-opus-5-5',
      'deepseek-flash',
    ])
    expect(
      explicit.catalog.models.find((model) => model.id === 'deepseek-flash')
        ?.defaultReasoningEffort,
    ).toBe('low')
    expect((await session.describe()).catalog.models.map((model) => model.id)).toEqual([
      'sonnet',
      'claude-opus-5-5',
      'deepseek-flash',
    ])
    expect(runtime.queries[0]!.flagCalls).toEqual([
      { effortLevel: 'high' },
      { effortLevel: 'low' },
      { effortLevel: 'low' },
    ])
  })

  it('ignores sdk and resume model switch hooks when an explicit model was selected', async () => {
    const runtime = new FakeRuntime()
    const session = track(
      await adapterFor(runtime).openSession(
        makeLaunch(new MemoryPersistence(), { model: 'default' }),
      ),
    )
    const iterator = session.events()[Symbol.asyncIterator]()
    const callback = runtime.options[0]?.hooks?.PostModelSwitch?.[0]?.hooks[0]
    if (callback === undefined) throw new Error('missing PostModelSwitch hook')
    const options = { signal: new AbortController().signal }
    await callback(modelSwitchHookInput('sonnet', 'claude-sonnet-5-5', 'sdk'), undefined, options)
    await callback(
      modelSwitchHookInput('sonnet', 'claude-sonnet-5-5', 'resume'),
      undefined,
      options,
    )
    expect((await session.describe()).config.model).toBe('sonnet')
    await callback(modelSwitchHookInput('custom-model', 'custom-model'), undefined, options)
    expect(await nextEvent(iterator, 'native model switch')).toMatchObject({
      type: 'config',
      config: { model: 'custom-model', reasoningEffort: 'low' },
    })
  })

  it('replays a native model switch reported during initialization', async () => {
    const runtime = new FakeRuntime()
    runtime.onQuery = (options) => {
      const callback = options.hooks?.PostModelSwitch?.[0]?.hooks[0]
      if (callback !== undefined) {
        void callback(modelSwitchHookInput('deepseek-flash', 'deepseek-flash'), undefined, {
          signal: new AbortController().signal,
        })
      }
    }
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    const iterator = session.events()[Symbol.asyncIterator]()
    const event = await nextEvent(iterator, 'initial model switch event')
    expect(event).toMatchObject({
      type: 'config',
      config: { model: 'deepseek-flash', reasoningEffort: 'low' },
    })
    if (event.type !== 'config') throw new Error('expected config event')
    expect(event.catalog.models.map((model) => model.id)).toContain('deepseek-flash')
  })

  it('adopts the model restored by a native resume during initialization', async () => {
    const runtime = new FakeRuntime()
    runtime.init = {
      models: [
        { value: 'default', displayName: 'Default', resolvedModel: 'claude-opus-5-5' },
        { value: 'sonnet', displayName: 'Sonnet', resolvedModel: 'claude-sonnet-5-5' },
      ],
    }
    runtime.onQuery = (options) => {
      const callback = options.hooks?.PostModelSwitch?.[0]?.hooks[0]
      if (callback !== undefined) {
        void callback(
          modelSwitchHookInput('claude-sonnet-5-5', 'claude-sonnet-5-5', 'resume'),
          undefined,
          { signal: new AbortController().signal },
        )
      }
    }
    const store = new MemoryPersistence(nativePersistence('imported'))
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(store, { origin: { kind: 'import' } })),
    )
    expect((await session.describe()).config.model).toBe('sonnet')
    expect(runtime.queries[0]!.setModelCalls).toEqual([])
    expect(store.writes).toEqual([])
  })

  it('uses a resumed model before applying effort and does not force a fallback model', async () => {
    const runtime = new FakeRuntime()
    runtime.init = {
      models: [
        { value: 'haiku', displayName: 'Haiku', supportedEffortLevels: ['max'] },
        {
          value: 'sonnet',
          displayName: 'Sonnet',
          resolvedModel: 'claude-sonnet-5-5',
          supportedEffortLevels: ['low', 'high'],
        },
      ],
    }
    runtime.onQuery = (options) => {
      const callback = options.hooks?.PostModelSwitch?.[0]?.hooks[0]
      if (callback !== undefined) {
        void callback(
          modelSwitchHookInput('claude-sonnet-5-5', 'claude-sonnet-5-5', 'resume'),
          undefined,
          { signal: new AbortController().signal },
        )
      }
    }
    const instance = instanceOf({
      defaultModel: 'haiku',
      defaultReasoningEfforts: { haiku: 'max' },
    })
    const store = new MemoryPersistence(nativePersistence('imported'))
    const session = track(
      await adapterFor(runtime, undefined, instance).openSession(
        makeLaunch(store, { origin: { kind: 'import' } }),
      ),
    )
    expect((await session.describe()).config).toEqual({
      model: 'sonnet',
      reasoningEffort: 'low',
      mode: 'default',
      providerOptions: {},
    })
    expect(runtime.queries[0]!.setModelCalls).toEqual([])
    expect(runtime.queries[0]!.flagCalls).toEqual([{ effortLevel: 'low' }])
  })

  it('persists explicit native-switch models for cold resume', async () => {
    const runtime = new FakeRuntime()
    const store = new MemoryPersistence()
    const session = track(await adapterFor(runtime).openSession(makeLaunch(store)))
    const callback = runtime.options[0]?.hooks?.PostModelSwitch?.[0]?.hooks[0]
    if (callback === undefined) throw new Error('missing PostModelSwitch hook')
    await callback(modelSwitchHookInput('deepseek-flash', 'deepseek-flash'), undefined, {
      signal: new AbortController().signal,
    })
    expect(
      await nextEvent(session.events()[Symbol.asyncIterator](), 'explicit model switch'),
    ).toMatchObject({
      type: 'config',
      config: { model: 'deepseek-flash' },
    })
    const resumedRuntime = new FakeRuntime()
    const resumed = track(
      await adapterFor(
        resumedRuntime,
        undefined,
        instanceOf({ defaultModel: 'sonnet' }),
      ).openSession(makeLaunch(store, { origin: { kind: 'resume' } })),
    )
    expect((await resumed.describe()).config.model).toBe('sonnet')
    expect((await resumed.describe()).catalog.models.map((model) => model.id)).toEqual([
      'sonnet',
      'deepseek-flash',
    ])
    const setModel = resumed.setModel?.bind(resumed)
    if (setModel === undefined) throw new Error('missing setModel')
    await setModel('deepseek-flash')
    expect((await resumed.describe()).config.model).toBe('deepseek-flash')
    expect(resumedRuntime.queries[0]!.setModelCalls).toEqual(['sonnet', 'deepseek-flash'])
  })

  it('persists a custom instance default model so later resumes keep it in the catalog', async () => {
    const runtime = new FakeRuntime()
    const store = new MemoryPersistence()
    const custom = instanceOf({
      defaultModel: 'custom-default',
      defaultReasoningEfforts: { 'custom-default': 'low' },
    })
    const session = track(
      await adapterFor(runtime, undefined, custom).openSession(makeLaunch(store)),
    )
    expect((await session.describe()).config).toEqual({
      model: 'custom-default',
      reasoningEffort: 'low',
      mode: 'default',
      providerOptions: {},
    })
    expect(store.writes.at(-1)).toMatchObject({ data: { models: ['custom-default'] } })
    const resumedRuntime = new FakeRuntime()
    const resumed = track(
      await adapterFor(resumedRuntime).openSession(
        makeLaunch(store, { origin: { kind: 'resume' } }),
      ),
    )
    expect((await resumed.describe()).config.model).toBe('sonnet')
    expect((await resumed.describe()).catalog.models.map((model) => model.id)).toEqual([
      'sonnet',
      'custom-default',
    ])
    const setModel = resumed.setModel?.bind(resumed)
    if (setModel === undefined) throw new Error('missing setModel')
    await setModel('custom-default')
    expect((await resumed.describe()).config.model).toBe('custom-default')
  })

  it('maps image input through launch attachments', async () => {
    const runtime = new FakeRuntime()
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    await session.send(
      {
        type: 'message',
        messages: [{ content: [imageBlock()], source: { kind: 'user' } }],
      },
      'followup',
      { turnId: 'turn-image' },
    )
    await waitFor(() => runtime.inputs.length === 1, 'image input')
    expect(readImages.length).toBeGreaterThan(0)
    expect(runtime.inputs[0]!.message).toEqual({
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } },
      ],
    })
  })

  it('mounts the Hub shared DSH skill as a temporary Claude Code plugin', async () => {
    const runtime = new FakeRuntime()
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    const plugins = runtime.options[0]?.plugins
    expect(plugins).toHaveLength(1)
    const plugin = plugins?.[0]
    if (plugin?.type !== 'local') throw new Error('expected one local Claude Code plugin')
    const manifest: unknown = JSON.parse(
      await readFile(join(plugin.path, '.claude-plugin', 'plugin.json'), 'utf8'),
    )
    expect(manifest).toEqual(expect.objectContaining({ name: 'dsh-agent-hub' }))
    const skill = await readFile(join(plugin.path, 'skills', 'dsh', 'SKILL.md'), 'utf8')
    expect(skill).toBe(readSharedSkill().content)
    await session.dispose()
    await expect(stat(plugin.path)).rejects.toThrow()
  })

  it('cleans up the temporary shared skill plugin when startup fails', async () => {
    const runtime = new FakeRuntime()
    runtime.initError = new Error('init failed')
    await expect(
      adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    ).rejects.toThrow(/init failed/)
    const plugin = runtime.options[0]?.plugins?.[0]
    if (plugin?.type !== 'local') throw new Error('expected one local Claude Code plugin')
    await expect(stat(plugin.path)).rejects.toThrow()
  })

  it('skips time-context input while forwarding other DSH source kinds in order', async () => {
    const runtime = new FakeRuntime()
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    await session.send(
      {
        type: 'message',
        messages: [
          { content: [{ type: 'text', text: 'clock' }], source: { kind: 'time-context' } },
          { content: [{ type: 'text', text: 'from user' }], source: { kind: 'user' } },
          {
            content: [{ type: 'text', text: 'workspace rules' }],
            source: { kind: 'agent-instructions' },
          },
          {
            content: [{ type: 'text', text: 'runtime fact' }],
            source: { kind: 'runtime-context' },
          },
          {
            content: [{ type: 'text', text: 'hub snapshot' }],
            source: { kind: 'agent-hub-context', form: 'snapshot', sections: [] },
          },
          {
            content: [{ type: 'text', text: 'task reminder' }],
            source: { kind: 'timeline-reminder' },
          },
        ],
      },
      'followup',
      { turnId: 'turn-sources' },
    )
    await waitFor(() => runtime.inputs.length === 1, 'source input')
    expect(runtime.inputs[0]!.message).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'from user' },
        { type: 'text', text: 'workspace rules' },
        { type: 'text', text: 'runtime fact' },
        { type: 'text', text: 'hub snapshot' },
        { type: 'text', text: 'task reminder' },
      ],
    })
  })

  it('drops filtered time-context inject input and rejects empty followup input', async () => {
    const runtime = new FakeRuntime()
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    const clockOnly: HarnessInput = {
      type: 'message',
      messages: [{ content: [{ type: 'text', text: 'clock' }], source: { kind: 'time-context' } }],
    }
    await session.send(clockOnly, 'inject', { turnId: 'turn-inject' })
    expect(runtime.inputs).toHaveLength(0)
    await expect(session.send(clockOnly, 'followup', { turnId: 'turn-empty' })).rejects.toThrow(
      /deliverable content/,
    )
  })

  it('keeps one DSH turn while Claude Code drains queued steer turns', async () => {
    const runtime = new FakeRuntime()
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    const iterator = session.events()[Symbol.asyncIterator]()
    await session.send(textInput('start'), 'followup', { turnId: 'turn-steer' })
    await waitFor(() => runtime.inputs.length === 1, 'first input')
    await session.send(textInput('steer'), 'steer', { turnId: 'turn-steer' })
    await waitFor(() => runtime.inputs.length === 2, 'steer input')
    expect(runtime.inputs[1]!.priority).toBe('next')
    const query = runtime.queries[0]!
    query.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      queued_turn_count: 1,
    })
    query.push({
      type: 'assistant',
      uuid: 'a',
      message: { role: 'assistant', content: [{ type: 'text', text: 'steered' }] },
    })
    expect(await nextEvent(iterator, 'steered assistant')).toMatchObject({
      type: 'assistant',
      turnId: 'turn-steer',
    })
    query.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      queued_turn_count: 0,
    })
    expect(await nextEvent(iterator, 'turn end')).toEqual({
      type: 'turn-end',
      turnId: 'turn-steer',
      reason: 'completed',
    })
  })

  it('waits for native settle on interrupt and drops late events', async () => {
    const runtime = new FakeRuntime()
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    const iterator = session.events()[Symbol.asyncIterator]()
    await session.send(textInput('first'), 'followup', { turnId: 'turn-a' })
    await waitFor(() => runtime.inputs.length === 1, 'first input')
    const query = runtime.queries[0]!
    let settled = false
    const interrupt = session.interrupt().then(() => {
      settled = true
    })
    await waitFor(() => query.interruptCalls === 1, 'interrupt call')
    expect(settled).toBe(false)
    query.push({
      type: 'assistant',
      uuid: 'partial',
      message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] },
    })
    expect(await nextEvent(iterator, 'interrupted assistant')).toMatchObject({
      type: 'assistant',
      turnId: 'turn-a',
      interrupted: true,
      content: [{ type: 'text', text: 'partial' }],
    })
    query.push({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['aborted'],
    })
    expect(await nextEvent(iterator, 'aborted turn')).toEqual({
      type: 'turn-end',
      turnId: 'turn-a',
      reason: 'aborted',
    })
    await interrupt
    expect(settled).toBe(true)
    query.push({
      type: 'assistant',
      uuid: 'late',
      message: { role: 'assistant', content: [{ type: 'text', text: 'late' }] },
    })
    await session.send(textInput('second'), 'followup', { turnId: 'turn-b' })
    await waitFor(() => runtime.inputs.length === 2, 'second input')
    query.push({
      type: 'assistant',
      uuid: 'fresh',
      message: { role: 'assistant', content: [{ type: 'text', text: 'fresh' }] },
    })
    const assistant = await nextEvent(iterator, 'fresh assistant')
    expect(assistant).toMatchObject({
      type: 'assistant',
      turnId: 'turn-b',
      content: [{ type: 'text', text: 'fresh' }],
    })
    query.push({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' })
    expect(await nextEvent(iterator, 'fresh result')).toEqual({
      type: 'turn-end',
      turnId: 'turn-b',
      reason: 'completed',
    })
  })

  it('rejects inject or steer input for another turn', async () => {
    const runtime = new FakeRuntime()
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    await session.send(textInput('first'), 'followup', { turnId: 'turn-a' })
    await expect(session.send(textInput('bad'), 'steer', { turnId: 'turn-b' })).rejects.toThrow(
      /another turn/,
    )
    await session.send(textInput('context'), 'inject', { turnId: 'turn-a' })
    await session.send(textInput('next'), 'inject', { turnId: 'turn-a' })
    await waitFor(() => runtime.inputs.length === 3, 'inject inputs')
    expect(runtime.inputs[1]!.shouldQuery).toBe(false)
    expect(runtime.inputs[2]!.shouldQuery).toBe(false)
  })

  it('maps API error results to a turn-end error', async () => {
    const runtime = new FakeRuntime()
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    const iterator = session.events()[Symbol.asyncIterator]()
    await session.send(textInput('hi'), 'followup', { turnId: 'turn-error' })
    await waitFor(() => runtime.inputs.length === 1, 'input')
    runtime.queries[0]!.push({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['boom'],
    })
    const end = await nextEvent(iterator, 'error turn')
    expect(end).toMatchObject({
      type: 'turn-end',
      turnId: 'turn-error',
      reason: 'error',
      error: {
        message: expect.stringContaining('boom'),
        code: 'CLAUDE_CODE_ERROR_DURING_EXECUTION',
      },
    })
  })

  it('switches model, effort and permission mode', async () => {
    const runtime = new FakeRuntime()
    runtime.init = {
      models: [
        {
          value: 'default',
          displayName: 'Default',
          resolvedModel: 'claude-sonnet-5-5',
          supportedEffortLevels: ['low', 'high'],
        },
        {
          value: 'sonnet',
          displayName: 'Sonnet',
          resolvedModel: 'claude-sonnet-5-5',
          supportedEffortLevels: ['low', 'high'],
        },
        {
          value: 'haiku',
          displayName: 'Haiku',
          resolvedModel: 'claude-haiku-5-5',
          supportedEffortLevels: ['low', 'high'],
        },
        { value: 'plain', displayName: 'Plain', resolvedModel: 'claude-plain' },
      ],
    }
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    const setModel = session.setModel?.bind(session)
    const configure = session.configure?.bind(session)
    if (setModel === undefined || configure === undefined)
      throw new Error('missing control methods')
    await expect(setModel('missing')).rejects.toThrow(/unknown Claude Code model/)
    await setModel('haiku', 'high')
    let info = await session.describe()
    expect(info.config).toMatchObject({ model: 'haiku', reasoningEffort: 'high' })
    expect(runtime.queries[0]!.setModelCalls).toEqual(['sonnet', 'haiku'])
    expect(runtime.queries[0]!.flagCalls).toEqual([{ effortLevel: 'low' }, { effortLevel: 'high' }])
    await setModel('haiku', undefined)
    info = await session.describe()
    expect(info.config).toEqual({
      model: 'haiku',
      reasoningEffort: 'low',
      mode: 'default',
      providerOptions: {},
    })
    expect(runtime.queries[0]!.flagCalls[2]).toEqual({ effortLevel: 'low' })
    await setModel('plain')
    info = await session.describe()
    expect(info.config).toEqual({
      model: 'plain',
      reasoningEffort: null,
      mode: 'default',
      providerOptions: {},
    })
    expect(runtime.queries[0]!.flagCalls[3]).toEqual({ effortLevel: null })
    await configure({ mode: 'plan' })
    expect(runtime.queries[0]!.permissionModes).toEqual(['plan'])
    expect((await session.describe()).config.mode).toBe('plan')
    await configure({ mode: null })
    expect(runtime.queries[0]!.permissionModes).toEqual(['plan', 'default'])
    expect((await session.describe()).config.mode).toBe('default')
    await expect(configure({ mode: 'bypassPermissions' })).rejects.toThrow(
      /unknown Claude Code mode/,
    )
    await expect(configure({ providerOptions: { x: true } })).rejects.toThrow(/provider options/)
  })

  it('resumes, forks, reverts and rejects missing native handles', async () => {
    const adapter = adapterFor(new FakeRuntime())
    await expect(
      adapter.openSession(makeLaunch(new MemoryPersistence(), { origin: { kind: 'resume' } })),
    ).rejects.toThrow(/handle is missing/)
    const parent = nativePersistence('parent-native')
    const resumeRuntime = new FakeRuntime()
    const resumeStore = new MemoryPersistence(parent)
    const resumed = track(
      await adapterFor(resumeRuntime).openSession(
        makeLaunch(resumeStore, { origin: { kind: 'resume' } }),
      ),
    )
    expect(runtimeOptions(resumeRuntime).resume).toBe('parent-native')
    expect(runtimeOptions(resumeRuntime).sessionId).toBeUndefined()
    expect(resumeStore.writes).toEqual([])
    const forkRuntime = new FakeRuntime()
    const forkStore = new MemoryPersistence(parent)
    const fork = track(
      await adapterFor(forkRuntime).openSession(
        makeLaunch(forkStore, {
          origin: { kind: 'fork', parentSessionId: 'hub-parent' },
        }),
      ),
    )
    const forkOptions = runtimeOptions(forkRuntime)
    expect(forkOptions.resume).toBe('parent-native')
    expect(forkOptions.forkSession).toBe(true)
    expect(forkOptions.resumeSessionAt).toBeUndefined()
    expect(forkOptions.sessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(forkStore.writes).toEqual([nativePersistence(forkOptions.sessionId!)])
    await fork.describe()
    const revertRuntime = new FakeRuntime()
    const revertStore = new MemoryPersistence(parent)
    const revert = track(
      await adapterFor(revertRuntime).openSession(
        makeLaunch(revertStore, {
          origin: { kind: 'revert', parentSessionId: 'hub-parent', token: 'assistant-chain-uuid' },
        }),
      ),
    )
    const revertOptions = runtimeOptions(revertRuntime)
    expect(revertOptions.resume).toBe('parent-native')
    expect(revertOptions.forkSession).toBe(true)
    expect(revertOptions.resumeSessionAt).toBe('assistant-chain-uuid')
    expect(revertStore.writes).toEqual([nativePersistence(revertOptions.sessionId!)])
    await revert.describe()
    await resumed.describe()
  })

  it('lists and imports native Claude Code sessions', async () => {
    const runtime = new FakeRuntime()
    runtime.listResult = [
      {
        sessionId: 's1',
        summary: 'first session',
        customTitle: 'My title',
        cwd: '/work',
        firstPrompt: 'hello',
        lastModified: 1000,
      },
      { sessionId: 's2', summary: 'other', cwd: '/work', lastModified: 2000 },
      { sessionId: 's3', summary: 'no cwd', lastModified: 3000 },
    ]
    runtime.historyResult = [
      { type: 'user', message: { role: 'user', content: 'hi' } },
      {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
      },
      { type: 'system', message: { content: 'ignored' } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'x' }] } },
    ]
    const adapter = adapterFor(runtime)
    const summaries = await adapter.listSessions({ cwd: '/work', query: 'my title', limit: 10 })
    expect(summaries).toEqual([
      {
        persistence: nativePersistence('s1'),
        cwd: '/work',
        title: 'My title',
        description: 'hello',
        updatedAt: new Date(1000).toISOString(),
      },
    ])
    await expect(adapter.readHistory(nativePersistence('s1'))).resolves.toEqual([
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
    ])
    runtime.historyResult = []
    await expect(adapter.readHistory(nativePersistence('s1'))).rejects.toThrow(
      /no importable text history/,
    )
    await expect(adapter.readHistory({ version: 2, data: { sessionId: 's1' } })).rejects.toThrow(
      /unsupported/,
    )
  })

  it('queries a draft instance model catalog without exposing the default alias', async () => {
    const runtime = new FakeRuntime()
    const result = await queryClaudeCatalog(
      { executable: null, configDir: null, env: {} },
      new AbortController().signal,
      runtime,
      () => undefined,
      async () => ({ executable: '/fake/claude', version: '2.1.336' }),
    )
    expect(result).toEqual({
      models: [
        { id: 'sonnet', name: 'Sonnet', description: 'sonnet', reasoningEfforts: ['low', 'high'] },
      ],
      defaultModel: 'sonnet',
    })
    expect(runtime.options[0]?.persistSession).toBe(false)
    expect(runtime.queries[0]?.closed).toBe(true)
  })

  it('rejects a catalog whose default model has no explicit default effort', async () => {
    const runtime = new FakeRuntime()
    runtime.init = {
      models: [
        {
          value: 'default',
          displayName: 'Default',
          resolvedModel: 'claude-opus-5-5',
          supportedEffortLevels: ['low', 'high'],
        },
        {
          value: 'sonnet',
          displayName: 'Sonnet',
          resolvedModel: 'claude-sonnet-5-5',
          supportedEffortLevels: ['low', 'high'],
        },
      ],
    }
    const adapter = adapterFor(
      runtime,
      undefined,
      instanceOf({
        defaultModel: 'sonnet',
        defaultReasoningEfforts: {},
      }),
    )
    await expect(
      adapter.describeCatalog(
        { cwd: '/tmp', config: { mode: null } },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/requires a default reasoning effort/)
  })

  it('maps native /model default and clears effort for models without reasoning efforts', async () => {
    const runtime = new FakeRuntime()
    runtime.init = {
      models: [
        { value: 'default', displayName: 'Default', resolvedModel: 'claude-opus-5-5' },
        {
          value: 'opus',
          displayName: 'Opus',
          resolvedModel: 'claude-opus-5-5',
          supportedEffortLevels: ['low', 'high'],
        },
        {
          value: 'sonnet',
          displayName: 'Sonnet',
          resolvedModel: 'claude-sonnet-5-5',
          supportedEffortLevels: ['low', 'high'],
        },
        { value: 'haiku', displayName: 'Haiku', resolvedModel: 'claude-haiku-5-5' },
      ],
    }
    const session = track(
      await adapterFor(runtime).openSession(makeLaunch(new MemoryPersistence())),
    )
    const iterator = session.events()[Symbol.asyncIterator]()
    const callback = runtime.options[0]?.hooks?.PostModelSwitch?.[0]?.hooks[0]
    if (callback === undefined) throw new Error('missing PostModelSwitch hook')
    const options = { signal: new AbortController().signal }
    await callback(modelSwitchHookInput(null, 'claude-opus-5-5'), undefined, options)
    expect(await nextEvent(iterator, 'default alias switch')).toMatchObject({
      type: 'config',
      config: { model: 'opus', reasoningEffort: 'low', mode: 'default', providerOptions: {} },
    })
    expect((await session.describe()).catalog.models.map((model) => model.id)).toEqual([
      'opus',
      'sonnet',
      'haiku',
    ])
    await callback(modelSwitchHookInput('haiku', 'claude-haiku-5-5'), undefined, options)
    expect(await nextEvent(iterator, 'no-effort switch')).toMatchObject({
      type: 'config',
      config: { model: 'haiku', reasoningEffort: null, mode: 'default', providerOptions: {} },
    })
    expect(runtime.queries[0]!.flagCalls).toEqual([
      { effortLevel: 'low' },
      { effortLevel: 'low' },
      { effortLevel: null },
    ])
  })
})

function runtimeOptions(runtime: FakeRuntime): Options {
  const options = runtime.options[0]
  if (options === undefined) throw new Error('runtime did not receive options')
  return options
}
