import { describe, expect, it } from 'vitest'
import { CodexAdapter, queryCodexCatalog } from '../src/adapter.ts'
import type { CodexInstance } from '../src/instances.ts'
import type {
  CodexAppServer,
  CodexExitInfo,
  CodexRuntime,
  CodexStartOptions,
} from '../src/runtime.ts'

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function paramsOf(value: unknown): Readonly<Record<string, unknown>> {
  return isRecord(value) ? value : {}
}

class FakeCatalogServer implements CodexAppServer {
  readonly requests: { readonly method: string; readonly params: unknown }[] = []
  closed = false
  historyMode = 'paginated'
  configReadError: Error | undefined

  async request(method: string, params?: unknown): Promise<unknown> {
    this.requests.push({ method, params })
    const p = paramsOf(params)
    switch (method) {
      case 'initialize':
        return { userAgent: 'codex-cli 0.170.0' }
      case 'config/read':
        if (this.configReadError !== undefined) throw this.configReadError
        return { config: { model: 'custom-default', model_reasoning_effort: 'high' } }
      case 'model/list':
        return {
          data: [
            {
              id: 'sol',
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
              id: 'hidden',
              displayName: 'Hidden',
              description: '',
              hidden: true,
              isDefault: false,
              supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }],
              defaultReasoningEffort: 'low',
            },
          ],
          nextCursor: null,
        }
      case 'thread/list': {
        const cursor = p['cursor']
        if (typeof cursor !== 'string') {
          return {
            data: [
              {
                id: 'thread-a',
                cwd: '/tmp/a',
                name: 'First',
                preview: 'first prompt',
                updatedAt: 100,
              },
              { id: 'thread-a', cwd: '/tmp/a', name: 'Duplicate', preview: 'dup', updatedAt: 100 },
            ],
            nextCursor: 'page-2',
          }
        }
        return {
          data: [
            { id: 'thread-b', cwd: '/tmp/b', name: null, preview: 'second prompt', updatedAt: 200 },
          ],
          nextCursor: null,
        }
      }
      case 'thread/read': {
        if (p['includeTurns'] === true) {
          return {
            thread: {
              id: 'thread-a',
              turns: [
                {
                  id: 'turn-1',
                  items: [
                    {
                      type: 'userMessage',
                      id: 'u-legacy',
                      content: [{ type: 'text', text: 'legacy question' }],
                    },
                    {
                      type: 'agentMessage',
                      id: 'a-legacy',
                      text: 'legacy answer',
                      phase: 'final_answer',
                    },
                  ],
                },
              ],
            },
          }
        }
        return { thread: { id: 'thread-a', historyMode: this.historyMode } }
      }
      case 'thread/items/list':
        return {
          data: [
            {
              item: { type: 'userMessage', id: 'u-1', content: [{ type: 'text', text: 'hello' }] },
            },
            {
              item: {
                type: 'commandExecution',
                id: 'c',
                command: 'ls',
                cwd: '/tmp',
                status: 'inProgress',
                aggregatedOutput: null,
                exitCode: null,
              },
            },
            { item: { type: 'agentMessage', id: 'a-1', text: 'world', phase: 'final_answer' } },
          ],
          nextCursor: null,
        }
      default:
        return {}
    }
  }

  notify(): void {}
  onNotification(): () => void {
    return () => undefined
  }
  onServerRequest(): () => void {
    return () => undefined
  }
  onExit(_handler: (info: CodexExitInfo) => void): () => void {
    return () => undefined
  }
  async close(): Promise<void> {
    this.closed = true
  }
  stderrTail(): string {
    return ''
  }
}

class FakeRuntime implements CodexRuntime {
  readonly servers: FakeCatalogServer[] = []
  readonly startOptions: CodexStartOptions[] = []
  historyMode = 'paginated'

  async start(options: CodexStartOptions): Promise<CodexAppServer> {
    this.startOptions.push(options)
    const server = new FakeCatalogServer()
    server.historyMode = this.historyMode
    this.servers.push(server)
    return server
  }

  get last(): FakeCatalogServer {
    const server = this.servers.at(-1)
    if (server === undefined) throw new Error('no server started')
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
    defaultModel: null,
    defaultMode: 'default',
    defaultReasoningEfforts: {},
    disableNativeSubagents: true,
    ...overrides,
  }
}

const DISCOVER = async (): Promise<{ executable: string; version: string }> => ({
  executable: '/fake/codex',
  version: '0.170.0',
})
const AMBIENT = {
  now: () => 0,
  cwd: () => '/tmp',
  baseEnv: process.env,
  home: '/home/test',
  newId: () => 'id',
}

describe('Codex adapter', () => {
  it('queries the catalog with configured custom default model', async () => {
    const runtime = new FakeRuntime()
    const result = await queryCodexCatalog(
      { executable: null, configDir: null, env: {} },
      new AbortController().signal,
      {
        cwd: '/tmp',
        baseEnv: process.env,
        home: '/home/test',
        runtime,
        warn: () => undefined,
        discover: DISCOVER,
      },
    )
    expect(result.defaultModel).toBe('custom-default')
    expect(result.models.find((model) => model.id === 'custom-default')).toMatchObject({
      reasoningEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    })
    expect(result.models.some((model) => model.id === 'hidden')).toBe(false)
    expect(runtime.last.requests.map((request) => request.method)).toEqual([
      'initialize',
      'config/read',
      'model/list',
    ])
    expect(runtime.last.closed).toBe(true)
  })

  it('describes the catalog for a launch request', async () => {
    const runtime = new FakeRuntime()
    const adapter = new CodexAdapter({
      instance: makeInstance(),
      runtime,
      discover: DISCOVER,
      ambient: AMBIENT,
    })
    const info = await adapter.describeCatalog(
      {
        cwd: '/tmp',
        model: 'sol',
        reasoningEffort: 'high',
        config: { mode: 'read-only' },
      },
      new AbortController().signal,
    )
    expect(info).toMatchObject({
      config: { model: 'sol', reasoningEffort: 'high', mode: 'read-only', providerOptions: {} },
      commands: [],
      skills: [],
    })
    expect(info.catalog.models.map((model) => model.id)).toEqual(['sol', 'custom-default'])
    expect(
      info.catalog.models.find((model) => model.id === 'custom-default')?.defaultReasoningEffort,
    ).toBe('high')
    expect(runtime.last.closed).toBe(true)
    await expect(
      adapter.describeCatalog(
        {
          cwd: '/tmp',
          model: 'sol',
          reasoningEffort: 'ultra',
          config: { mode: null },
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/unknown Codex reasoning effort/)
    await expect(
      adapter.describeCatalog(
        {
          cwd: '/tmp',
          config: { mode: null, providerOptions: { x: 1 } },
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/provider options/)
  })

  it('lists native sessions with pagination and search', async () => {
    const runtime = new FakeRuntime()
    const adapter = new CodexAdapter({
      instance: makeInstance(),
      runtime,
      discover: DISCOVER,
      ambient: AMBIENT,
    })
    const summaries = await adapter.listSessions({})
    expect(summaries).toEqual([
      {
        persistence: { version: 2, data: { threadId: 'thread-a', models: [] } },
        cwd: '/tmp/a',
        title: 'First',
        description: 'first prompt',
        updatedAt: new Date(100_000).toISOString(),
      },
      {
        persistence: { version: 2, data: { threadId: 'thread-b', models: [] } },
        cwd: '/tmp/b',
        title: 'second prompt',
        description: 'second prompt',
        updatedAt: new Date(200_000).toISOString(),
      },
    ])
    const limited = await adapter.listSessions({ query: 'First', cwd: '/tmp/a', limit: 1 })
    expect(limited).toHaveLength(1)
    const listRequest = paramsOf(
      runtime.last.requests.find((request) => request.method === 'thread/list')?.params,
    )
    expect(listRequest).toMatchObject({
      cwd: '/tmp/a',
      searchTerm: 'First',
      sortKey: 'updated_at',
      sortDirection: 'desc',
      limit: 1,
    })
  })

  it('reads paginated and legacy thread history, and archives threads', async () => {
    const runtime = new FakeRuntime()
    const adapter = new CodexAdapter({
      instance: makeInstance(),
      runtime,
      discover: DISCOVER,
      ambient: AMBIENT,
    })
    const persistence = { version: 1, data: { threadId: 'thread-a', models: [] } }
    expect(await adapter.readHistory(persistence)).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'world' }] },
    ])
    expect(runtime.last.requests.map((request) => request.method)).toEqual([
      'initialize',
      'thread/read',
      'thread/items/list',
    ])

    const legacyRuntime = new FakeRuntime()
    legacyRuntime.historyMode = 'legacy'
    const legacyAdapter = new CodexAdapter({
      instance: makeInstance(),
      runtime: legacyRuntime,
      discover: DISCOVER,
      ambient: AMBIENT,
    })
    expect(await legacyAdapter.readHistory(persistence)).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'legacy question' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'legacy answer' }] },
    ])
    expect(legacyRuntime.last.requests.map((request) => request.method)).toEqual([
      'initialize',
      'thread/read',
      'thread/read',
    ])

    const archiveRuntime = new FakeRuntime()
    const archiveAdapter = new CodexAdapter({
      instance: makeInstance(),
      runtime: archiveRuntime,
      discover: DISCOVER,
      ambient: AMBIENT,
    })
    await archiveAdapter.archive(persistence)
    await archiveAdapter.unarchive(persistence)
    expect(
      archiveRuntime.servers.flatMap((server) => server.requests.map((request) => request.method)),
    ).toEqual(['initialize', 'thread/archive', 'initialize', 'thread/unarchive'])
  })

  it('rejects malformed thread/list entries, timestamps and unsupported history shapes', async () => {
    const runtime = new FakeRuntime()
    const adapter = new CodexAdapter({
      instance: makeInstance(),
      runtime,
      discover: DISCOVER,
      ambient: AMBIENT,
    })
    const originalStart = runtime.start.bind(runtime)
    runtime.start = async (options) => {
      const server = await originalStart(options)
      const originalRequest = server.request.bind(server)
      server.request = async (method, params) => {
        if (method === 'thread/list') {
          return { data: [{ id: 'x' }], nextCursor: null }
        }
        if (method === 'thread/read') {
          return { thread: { id: 'thread-a', historyMode: 'paginated' } }
        }
        if (method === 'thread/items/list') {
          return { data: [{ wrong: true }], nextCursor: null }
        }
        return originalRequest(method, params)
      }
      return server
    }
    await expect(adapter.listSessions({})).rejects.toThrow()
    await expect(
      adapter.readHistory({ version: 1, data: { threadId: 'thread-a', models: [] } }),
    ).rejects.toThrow()
    const runtime2 = new FakeRuntime()
    const adapter2 = new CodexAdapter({
      instance: makeInstance(),
      runtime: runtime2,
      discover: DISCOVER,
      ambient: AMBIENT,
    })
    const originalStart2 = runtime2.start.bind(runtime2)
    runtime2.start = async (options) => {
      const server = await originalStart2(options)
      const originalRequest2 = server.request.bind(server)
      server.request = async (method, params) => {
        if (method === 'thread/list') {
          return {
            data: [{ id: 'x', cwd: '/tmp', name: null, preview: 'p', updatedAt: 1e20 }],
            nextCursor: null,
          }
        }
        return originalRequest2(method, params)
      }
      return server
    }
    await expect(adapter2.listSessions({})).rejects.toThrow(/updatedAt/)
  })

  it('propagates config/read failures instead of silently using model/list defaults', async () => {
    const runtime = new FakeRuntime()
    const adapter = new CodexAdapter({
      instance: makeInstance(),
      runtime,
      discover: DISCOVER,
      ambient: AMBIENT,
    })
    const originalStart = runtime.start.bind(runtime)
    runtime.start = async (options) => {
      const server = await originalStart(options)
      if (server instanceof FakeCatalogServer)
        server.configReadError = new Error('config read failed')
      return server
    }
    await expect(
      adapter.describeCatalog(
        {
          cwd: '/tmp',
          config: { mode: null },
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/config read failed/)
  })
})
