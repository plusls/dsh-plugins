/** Hub 工具层集成测试。 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import {
  FakeAdapter,
  brandString,
  cleanupRoots,
  completeTurn,
  defaultWorkspaceRegistry,
  ensureWorkspace,
  inputText,
  liveAgent,
  mount,
  startHangingNativeAgent,
  testWorkspaceRegistry,
  waitFor,
  workspaceOwner,
  workspaceDir,
  type FakeSession,
  type HarnessCatalogInfo,
  type HarnessSendContext,
  type SessionId,
  type ToolCallId,
} from './support/hub-harness.ts'

afterEach(cleanupRoots)

let callCounter = 0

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

function expectString(value: unknown, label = 'string'): string {
  if (typeof value !== 'string') throw new Error('expected ' + label + ' to be a string')
  return value
}

function expectNumber(value: unknown, label = 'number'): number {
  if (typeof value !== 'number') throw new Error('expected ' + label + ' to be a number')
  return value
}

function expectRecords(value: unknown, label = 'records'): Record<string, unknown>[] {
  return expectArray(value, label).map((item) => expectRecord(item, label + ' item'))
}

function sortedStrings(values: readonly string[]): string[] {
  return values.toSorted((left, right) => left.localeCompare(right))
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
        id: brandString<ToolCallId>('hub-tool-' + String(++callCounter)),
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
  const parsedValue: unknown = JSON.parse(result.value)
  return parsedValue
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

interface TargetHold {
  session: FakeSession
  context: HarnessSendContext
}

function createHoldingAdapter(id = 'fake'): {
  adapter: FakeAdapter
  held: TargetHold[]
  setHold: (value: boolean) => void
} {
  const adapter = new FakeAdapter(id)
  const held: TargetHold[] = []
  let hold = true
  adapter.behavior = (session, _input, mode, context) => {
    if (mode === 'steer') return
    if (hold) {
      held.push({ session, context })
      return
    }
    completeTurn(session, context, 'done')
  }
  return {
    adapter,
    held,
    setHold: (value) => {
      hold = value
    },
  }
}

describe('agent hub tools', () => {
  it('lists minimal adapters and projects inspect options', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter('fake')
    adapter.capabilities = {
      ...adapter.capabilities,
      describeCatalog: true,
      commands: true,
      skills: true,
    }
    adapter.models = [
      { id: 'one', reasoningEfforts: [], defaultReasoningEffort: null },
      {
        id: 'two',
        name: 'Two',
        reasoningEfforts: [{ id: 'high' }],
        defaultReasoningEffort: 'high',
        description: 'ignored',
      },
    ]
    adapter.modes = [{ id: 'plan', name: 'Plan', description: 'Read only', isUnattended: false }]
    adapter.statusValue = {
      available: true,
      warnings: ['slow startup'],
      info: [{ label: '版本', value: '2.0.0', description: null }],
    }
    adapter.providerOptionsSchema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        fast: { type: 'boolean', description: 'Fast mode', default: false },
        style: { type: 'string', enum: ['a', 'b'], default: 'a' },
      },
    }
    const info: HarnessCatalogInfo = {
      config: { model: 'one', reasoningEffort: null, mode: 'plan', providerOptions: {} },
      catalog: {
        models: adapter.models,
        modes: adapter.modes,
        providerOptionsSchema: adapter.providerOptionsSchema,
      },
      commands: [{ name: 'review', description: 'Review' }],
      skills: [{ name: 'helper', description: 'Helper' }],
    }
    adapter.describeCatalogImpl = async () => info
    const mounted = await mount(root, adapter)
    try {
      expect(await callHubTool(mounted.ctx, 'hub_list_adapters', {})).toEqual({
        adapters: [
          {
            id: 'fake',
            available: true,
            warnings: ['slow startup'],
            info: [{ label: '版本', value: '2.0.0', description: null }],
          },
        ],
      })
      expect(mounted.ctx.tools.get('hub_describe_catalog')).toBeUndefined()
      const inspected = await callHubTool(mounted.ctx, 'hub_inspect_adapter', {
        adapterId: 'fake',
        owner: await workspaceOwner(mounted.ctx, cwd),
      })
      expect(inspected).toEqual({
        defaults: { model: 'one', reasoningEffort: null, mode: 'plan', providerOptions: {} },
        models: [
          { id: 'one', reasoningEfforts: [], defaultReasoningEffort: null },
          { id: 'two', name: 'Two', reasoningEfforts: ['high'], defaultReasoningEffort: 'high' },
        ],
        modes: [{ id: 'plan', name: 'Plan', description: 'Read only', isUnattended: false }],
        providerOptionsSchema: adapter.providerOptionsSchema,
      })
      expect(adapter.catalogRequests).toEqual([{ cwd, config: { mode: null } }])
      const unavailable = new FakeAdapter('down')
      unavailable.statusValue = {
        available: false,
        diagnostic: 'missing binary',
        warnings: ['test warning'],
        info: [
          { label: '配置路径', value: '/bad/claude', description: null },
          { label: '默认模型', value: '', description: '新会话未显式指定模型时使用' },
        ],
      }
      await mounted.ctx.agentHub.registerAdapter(unavailable)
      expect(await callHubTool(mounted.ctx, 'hub_list_adapters', {})).toEqual({
        adapters: [
          {
            id: 'fake',
            available: true,
            warnings: ['slow startup'],
            info: [{ label: '版本', value: '2.0.0', description: null }],
          },
          {
            id: 'down',
            available: false,
            diagnostic: 'missing binary',
            warnings: ['test warning'],
            info: [
              { label: '配置路径', value: '/bad/claude', description: null },
              { label: '默认模型', value: '', description: '新会话未显式指定模型时使用' },
            ],
          },
        ],
      })
    } finally {
      await mounted.ctx.fiber.dispose()
    }
  })

  it('lists live and cold agents with filters, archived visibility and cursor paging', async () => {
    const root = await workspaceDir()
    const cwdA = await workspaceDir()
    const cwdB = await workspaceDir()
    const registry = defaultWorkspaceRegistry()
    const adapter = new FakeAdapter('fake')
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const first = await mount(root, adapter, { workspaceRegistry: registry })
    let firstId = ''
    let secondId = ''
    let archivedId = ''
    try {
      const workspaceA = await ensureWorkspace(first.ctx, cwdA)
      const workspaceB = await ensureWorkspace(first.ctx, cwdB)
      const ownerA = { kind: 'workspace' as const, workspaceId: workspaceA.id }
      const ownerB = { kind: 'workspace' as const, workspaceId: workspaceB.id }
      const started = expectRecord(
        await callHubTool(first.ctx, 'hub_start_agent', {
          runtime: { kind: 'adapter', adapterId: 'fake' },
          message: 'first task',
          title: 'First Agent',
          owner: ownerA,
        }),
      )
      firstId = expectString(started['sessionId'])
      await liveAgent(first.ctx, firstId).whenIdle()
      const second = await first.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'second task',
        title: 'Second Agent',
        owner: { kind: 'agent', sessionId: firstId },
        createdBy: 'parent-session',
      })
      secondId = second.sessionId
      await liveAgent(first.ctx, secondId).whenIdle()
      const archived = await first.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'archived task',
        title: 'Archived Agent',
        owner: ownerB,
      })
      archivedId = archived.sessionId
      await liveAgent(first.ctx, archivedId).whenIdle()
      await registry.archiveSession(brandString<SessionId>(archivedId))
      const live = expectRecord(await callHubTool(first.ctx, 'hub_list_agents', {}))
      expect(live).not.toHaveProperty('adapters')
      expect(live).not.toHaveProperty('relations')
      const liveAgents = expectRecords(live['agents'], 'agents')
      const liveIds = liveAgents.map((agent) => expectString(agent['sessionId']))
      expect(sortedStrings(liveIds)).toEqual(sortedStrings([firstId, secondId]))
      const firstView = liveAgents.find((agent) => agent['sessionId'] === firstId)
      expect(firstView).toMatchObject({
        sessionId: firstId,
        title: 'First Agent',
        adapterId: 'fake',
        status: 'idle',
        parentSessionId: null,
        workspaceId: workspaceA.id,
        cwd: cwdA,
        model: 'fake-model',
        archived: false,
      })
      expect(firstView).toHaveProperty('createdAt')
      expect(firstView).toHaveProperty('updatedAt')
      const secondView = liveAgents.find((agent) => agent['sessionId'] === secondId)
      expect(secondView).toMatchObject({
        createdBy: 'parent-session',
        parentSessionId: firstId,
      })
      const archivedList = expectRecord(
        await callHubTool(first.ctx, 'hub_list_agents', { includeArchived: true }),
      )
      const archivedAgents = expectRecords(archivedList['agents'], 'archived agents')
      expect(archivedAgents.find((agent) => agent['sessionId'] === archivedId)).toMatchObject({
        archived: true,
      })
      const filtered = expectRecord(
        await callHubTool(first.ctx, 'hub_list_agents', {
          parentSessionId: firstId,
          includeArchived: true,
          statuses: ['idle'],
        }),
      )
      expect(
        expectRecords(filtered['agents'], 'filtered agents').map((agent) => agent['sessionId']),
      ).toEqual([secondId])
      const workspaceFiltered = expectRecord(
        await callHubTool(first.ctx, 'hub_list_agents', {
          parentSessionId: null,
          includeArchived: true,
          statuses: ['idle'],
        }),
      )
      expect(
        sortedStrings(
          expectRecords(workspaceFiltered['agents'], 'workspace agents').map((agent) =>
            expectString(agent['sessionId']),
          ),
        ),
      ).toEqual(sortedStrings([firstId, archivedId]))
      const routeFiltered = expectRecord(
        await callHubTool(first.ctx, 'hub_list_agents', { adapterId: 'other' }),
      )
      expect(routeFiltered['agents']).toEqual([])
      const page1 = expectRecord(await callHubTool(first.ctx, 'hub_list_agents', { limit: 1 }))
      const page1Agents = expectRecords(page1['agents'], 'page1 agents')
      expect(page1Agents).toHaveLength(1)
      const page1Cursor = expectString(page1['nextCursor'], 'nextCursor')
      const page2 = expectRecord(
        await callHubTool(first.ctx, 'hub_list_agents', { limit: 1, cursor: page1Cursor }),
      )
      const page2Agents = expectRecords(page2['agents'], 'page2 agents')
      expect(page2Agents).toHaveLength(1)
      expect(page2Agents[0]!['sessionId']).not.toBe(page1Agents[0]!['sessionId'])
      expect(page2).not.toHaveProperty('nextCursor')
      const missingModel = await callHubToolError(first.ctx, 'hub_start_agent', {
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'bad',
        owner: ownerA,
        model: 'missing',
      })
      expect(missingModel).toContain('unknown harness model')
      expect(missingModel).toContain('available:')
      expect(missingModel).toContain('"fake-model"')
    } finally {
      await first.ctx.fiber.dispose()
    }
    const secondAdapter = new FakeAdapter('fake')
    const second = await mount(root, secondAdapter, { workspaceRegistry: registry })
    try {
      const all = expectRecord(
        await callHubTool(second.ctx, 'hub_list_agents', { statuses: ['cold'] }),
      )
      const coldAgents = expectRecords(all['agents'], 'cold agents')
      expect(sortedStrings(coldAgents.map((agent) => expectString(agent['sessionId'])))).toEqual(
        sortedStrings([firstId, secondId]),
      )
      expect(coldAgents.find((agent) => agent['sessionId'] === firstId)).toMatchObject({
        title: 'First Agent',
        adapterId: 'fake',
        status: 'cold',
        cwd: cwdA,
        model: 'fake-model',
        archived: false,
      })
      const archivedCold = expectRecord(
        await callHubTool(second.ctx, 'hub_list_agents', {
          statuses: ['cold'],
          includeArchived: true,
        }),
      )
      const archivedColdAgents = expectRecords(archivedCold['agents'], 'archived cold agents')
      expect(archivedColdAgents.find((agent) => agent['sessionId'] === archivedId)).toMatchObject({
        status: 'cold',
        archived: true,
      })
      expect(secondAdapter.launches).toHaveLength(0)
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('lists workspaces with titles and default environment ids, including empty workspaces', async () => {
    const root = await workspaceDir()
    const cwdA = await workspaceDir()
    const cwdEmpty = await workspaceDir()
    const registry = testWorkspaceRegistry({
      workspaces: [
        { id: 'workspace-a', path: cwdA, title: 'Workspace A' },
        { id: 'workspace-empty', path: cwdEmpty, title: 'Empty Workspace' },
      ],
    })
    const mounted = await mount(root, new FakeAdapter('fake'), { workspaceRegistry: registry })
    try {
      const listed = expectRecord(await callHubTool(mounted.ctx, 'hub_list_workspaces', {}))
      const workspaces = expectRecords(listed['workspaces'], 'workspaces')
      expect(workspaces).toEqual(
        registry.workspaces.map((workspace) => ({
          workspaceId: workspace.id,
          title: workspace.title,
          defaultEnvironmentId: String(workspace.defaultEnvironmentId),
        })),
      )
      for (const workspace of workspaces) {
        expect(workspace).not.toHaveProperty('path')
        expect(workspace).not.toHaveProperty('sessions')
      }
    } finally {
      await mounted.ctx.fiber.dispose()
    }
  })

  it('waits for worktree creation when hub_start_agent requests a worktree', async () => {
    const root = await workspaceDir()
    const newWorktree = root + '/.worktrees/feature-x'
    const registry = defaultWorkspaceRegistry()
    const adapter = new FakeAdapter('fake')
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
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
    const creationStarted = Promise.withResolvers<void>()
    const releaseCreation = Promise.withResolvers<void>()
    const mounted = await mount(root, adapter, {
      workspaceRegistry: registry,
      prepare: async (prepareCtx) => {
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
            creationStarted.resolve()
            await releaseCreation.promise
            const created = {
              path: newWorktree,
              branch: 'feature-x',
              from: state.request.from,
              baseCommit: 'a'.repeat(40),
              repositoryRoot: root,
            }
            agent.session.append('workspace-root/change', { cwd: newWorktree })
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
      expect(mounted.ctx.tools.get('hub_start_agent')?.description).toContain(
        'waits for the requested worktree',
      )
      const owner = await workspaceOwner(mounted.ctx, root)
      const pending = callHubTool(mounted.ctx, 'hub_start_agent', {
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'worktree task',
        owner,
        worktree: { name: 'feature-x', from: 'refs/heads/main' },
      })
      let settled = false
      void pending.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )
      await creationStarted.promise
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(settled).toBe(false)
      releaseCreation.resolve()
      const summary = expectRecord(await pending)
      expect(summary).toMatchObject({ runtime: 'adapter', adapterId: 'fake', cwd: newWorktree })
      await liveAgent(mounted.ctx, expectString(summary['sessionId'])).whenIdle()
      expect(adapter.launches.at(-1)?.cwd).toBe(newWorktree)
      expect(requests).toEqual([{ from: 'refs/heads/main', name: 'feature-x' }])

      const defaults = expectRecord(
        await callHubTool(mounted.ctx, 'hub_start_agent', {
          runtime: { kind: 'adapter', adapterId: 'fake' },
          message: 'default worktree task',
          owner,
          worktree: {},
        }),
      )
      await liveAgent(mounted.ctx, expectString(defaults['sessionId'])).whenIdle()
      expect(requests.at(-1)).toEqual({ from: null, name: null })
    } finally {
      await mounted.ctx.fiber.dispose()
    }
  })

  it('rejects worktree arguments when the service is unavailable or the request fails', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter('fake')
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const mounted = await mount(root, adapter)
    try {
      const owner = await workspaceOwner(mounted.ctx, root)
      expect(
        await callHubToolError(mounted.ctx, 'hub_start_agent', {
          runtime: { kind: 'adapter', adapterId: 'fake' },
          message: 'missing worktree service',
          owner,
          worktree: {},
        }),
      ).toContain('worktree service is unavailable')
      expect(
        await callHubToolError(mounted.ctx, 'hub_start_agent', {
          runtime: { kind: 'adapter', adapterId: 'fake' },
          message: 'invalid worktree null',
          owner,
          worktree: null,
        }),
      ).toMatch(/worktree/)
      expect(mounted.ctx.agentHub.listAgents()).toEqual([])
    } finally {
      await mounted.ctx.fiber.dispose()
    }

    const failingAdapter = new FakeAdapter('fake')
    failingAdapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const failing = await mount(root, failingAdapter, {
      prepare: async (prepareCtx) => {
        prepareCtx.provide('worktrees', {
          sessionState: () => ({ created: null, failure: null }),
          request: async () => {
            throw new Error('worktree branch already exists: exists')
          },
        })
      },
    })
    try {
      const owner = await workspaceOwner(failing.ctx, root)
      expect(
        await callHubToolError(failing.ctx, 'hub_start_agent', {
          runtime: { kind: 'adapter', adapterId: 'fake' },
          message: 'failing worktree',
          owner,
          worktree: { name: 'exists' },
        }),
      ).toContain('worktree branch already exists: exists')
      expect(failing.ctx.agentHub.listAgents()).toEqual([])
    } finally {
      await failing.ctx.fiber.dispose()
    }
  })

  it('reports worktree creation failure recorded by the worktree service', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter('fake')
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    let state: {
      request: { from: string | null; name: string | null } | null
      created: null
      failure: { message: string } | null
    } = { request: null, created: null, failure: null }
    const mounted = await mount(root, adapter, {
      prepare: async (prepareCtx) => {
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
        prepareCtx.on('agent/pre-step', async ({ agent }, next) => {
          if (state.request !== null && state.created === null) {
            state = { ...state, failure: { message: 'git worktree failed' } }
            prepareCtx.emit('worktree/session-changed', agent.session)
          }
          return await next()
        })
      },
    })
    try {
      const owner = await workspaceOwner(mounted.ctx, root)
      expect(
        await callHubToolError(mounted.ctx, 'hub_start_agent', {
          runtime: { kind: 'adapter', adapterId: 'fake' },
          message: 'worktree creation failure',
          owner,
          worktree: { name: 'broken-wt' },
        }),
      ).toMatch(
        /creation committed \(sessionId=hub-fake-[^)]+\): worktree creation failed: git worktree failed/,
      )
    } finally {
      await mounted.ctx.fiber.dispose()
    }
  })

  it('fails when the worktree request is withdrawn while waiting', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter('fake')
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    let state: {
      request: { from: string | null; name: string | null } | null
      created: null
      failure: null
    } = { request: null, created: null, failure: null }
    const mounted = await mount(root, adapter, {
      prepare: async (prepareCtx) => {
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
        prepareCtx.on('agent/pre-step', async ({ agent }, next) => {
          if (state.request !== null && state.created === null) {
            state = { ...state, request: null }
            prepareCtx.emit('worktree/session-changed', agent.session)
          }
          return await next()
        })
      },
    })
    try {
      const owner = await workspaceOwner(mounted.ctx, root)
      expect(
        await callHubToolError(mounted.ctx, 'hub_start_agent', {
          runtime: { kind: 'adapter', adapterId: 'fake' },
          message: 'withdrawn worktree',
          owner,
          worktree: { name: 'withdrawn-wt' },
        }),
      ).toMatch(
        /creation committed \(sessionId=hub-fake-[^)]+\): worktree creation failed: worktree request was withdrawn before creation/,
      )
    } finally {
      await mounted.ctx.fiber.dispose()
    }
  })

  it('fails when the first worktree message is discarded while waiting', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter('fake')
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    let state: {
      request: { from: string | null; name: string | null } | null
      created: null
      failure: null
    } = { request: null, created: null, failure: null }
    const mounted = await mount(root, adapter, {
      prepare: async (prepareCtx) => {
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
        prepareCtx.on('agent/pre-step', async ({ agent, messages }, next) => {
          if (state.request !== null && state.created === null) {
            const message = messages[0]
            if (message !== undefined) {
              prepareCtx.emit('agent/inbox/discarded', { agent, message })
            }
          }
          return await next()
        })
      },
    })
    try {
      const owner = await workspaceOwner(mounted.ctx, root)
      expect(
        await callHubToolError(mounted.ctx, 'hub_start_agent', {
          runtime: { kind: 'adapter', adapterId: 'fake' },
          message: 'discarded worktree',
          owner,
          worktree: { name: 'discarded-wt' },
        }),
      ).toMatch(
        /creation committed \(sessionId=hub-fake-[^)]+\): worktree creation failed: first message was discarded before worktree creation/,
      )
    } finally {
      await mounted.ctx.fiber.dispose()
    }
  })

  it('sends attributed messages with sender identity and resumes cold targets through the tool', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const registry = defaultWorkspaceRegistry()
    const adapter = new FakeAdapter('fake')
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'done')
    }
    const first = await mount(root, adapter, { workspaceRegistry: registry })
    let targetId = ''
    try {
      const owner = await workspaceOwner(first.ctx, cwd)
      const target = await first.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'initial',
        title: 'Target',
        owner,
      })
      targetId = target.sessionId
      await liveAgent(first.ctx, targetId).whenIdle()
      const sender = await first.ctx.agentHub.startBlankAgent({
        adapterId: 'fake',
        owner,
      })
      await first.ctx.agentHub.configureSession({ sessionId: sender.sessionId, title: 'Lead' })
      const senderAgent = liveAgent(first.ctx, sender.sessionId)
      expect(
        await callHubToolError(first.ctx, 'hub_send_message', {
          sessionId: targetId,
          text: 'anonymous',
        }),
      ).toContain('requires a calling agent session')
      expect(
        await callHubToolError(
          first.ctx,
          'hub_send_message',
          {
            sessionId: sender.sessionId,
            text: 'self',
          },
          senderAgent,
        ),
      ).toContain('calling session')
      const result = expectRecord(
        await callHubTool(
          first.ctx,
          'hub_send_message',
          {
            sessionId: targetId,
            text: 'hello target',
          },
          senderAgent,
        ),
      )
      expect(result).toMatchObject({
        disposition: 'started',
        status: 'running',
        resumed: false,
      })
      expect(result['messageId']).toEqual(expect.any(String))
      await liveAgent(first.ctx, targetId).whenIdle()
      const targetSession = adapter.sessions.find((session) => session.sent.length >= 2)
      expect(targetSession).toBeDefined()
      const delivered = targetSession!.sent.at(-1)!
      expect(delivered.mode).toBe('followup')
      if (delivered.input.type !== 'message') throw new Error('expected message input')
      const deliveredMessage = delivered.input.messages[0]
      if (deliveredMessage === undefined) throw new Error('expected delivered message')
      expect(deliveredMessage.source).toEqual({
        kind: 'agent-message',
        form: 'relay',
        senderSessionId: brandString<SessionId>(sender.sessionId),
      })
      const deliveredText = inputText(delivered.input)
      expect(deliveredText).toContain('Session ' + sender.sessionId + ' (Lead) sent a message: ')
      expect(deliveredText).toContain('hello target')
      const archivedTarget = await first.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'archive me',
        owner: await workspaceOwner(first.ctx, await workspaceDir()),
      })
      await liveAgent(first.ctx, archivedTarget.sessionId).whenIdle()
      await registry.archiveSession(brandString<SessionId>(archivedTarget.sessionId))
      expect(
        await callHubToolError(
          first.ctx,
          'hub_send_message',
          {
            sessionId: archivedTarget.sessionId,
            text: 'blocked',
          },
          senderAgent,
        ),
      ).toContain('archived')
    } finally {
      await first.ctx.fiber.dispose()
    }
    const secondAdapter = new FakeAdapter('fake')
    secondAdapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'done')
    }
    const second = await mount(root, secondAdapter, { workspaceRegistry: registry })
    try {
      const sender = await second.ctx.agentHub.startBlankAgent({
        adapterId: 'fake',
        owner: await workspaceOwner(second.ctx, cwd),
      })
      const resumed = expectRecord(
        await callHubTool(
          second.ctx,
          'hub_send_message',
          {
            sessionId: targetId,
            text: 'wake up',
          },
          liveAgent(second.ctx, sender.sessionId),
        ),
      )
      expect(resumed).toMatchObject({
        disposition: 'started',
        resumed: true,
      })
      await liveAgent(second.ctx, targetId).whenIdle()
      const targetSession = secondAdapter.sessions.find((session) =>
        session.sent.some((sent) => inputText(sent.input).includes('wake up')),
      )
      expect(targetSession).toBeDefined()
      const wake = targetSession!.sent.find((sent) => inputText(sent.input).includes('wake up'))!
      expect(inputText(wake.input)).toContain('Session ' + sender.sessionId + ' sent a message: ')
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('handles queue, steer, interrupt and steer fallback', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const { adapter, held, setHold } = createHoldingAdapter()
    const mounted = await mount(root, adapter)
    try {
      const owner = await workspaceOwner(mounted.ctx, cwd)
      const target = await mounted.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'run',
        owner,
      })
      const sender = await mounted.ctx.agentHub.startBlankAgent({
        adapterId: 'fake',
        owner,
      })
      await waitFor(() => held.length === 1, 'first held turn')
      const targetAgent = liveAgent(mounted.ctx, target.sessionId)
      expect(targetAgent.status).toBe('running')
      const queued = await mounted.ctx.agentHub.sendAgentMessage({
        sessionId: target.sessionId,
        text: 'after turn',
        senderSessionId: sender.sessionId,
        activeTurnBehavior: 'queue',
      })
      expect(queued).toMatchObject({ disposition: 'queued', status: 'running', resumed: false })
      setHold(false)
      completeTurn(held[0]!.session, held[0]!.context, 'first done')
      await waitFor(
        () =>
          adapter.sessions[0]!.sent.some((sent) => inputText(sent.input).includes('after turn')),
        'queued delivery',
      )
      await targetAgent.whenIdle()
    } finally {
      await mounted.ctx.fiber.dispose()
    }

    const steerRoot = await workspaceDir()
    const steerCwd = await workspaceDir()
    const steering = createHoldingAdapter()
    const steerCtx = await mount(steerRoot, steering.adapter)
    try {
      const owner = await workspaceOwner(steerCtx.ctx, steerCwd)
      const target = await steerCtx.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'run',
        owner,
      })
      const sender = await steerCtx.ctx.agentHub.startBlankAgent({
        adapterId: 'fake',
        owner,
      })
      await waitFor(() => steering.held.length === 1, 'steer held turn')
      const steered = await steerCtx.ctx.agentHub.sendAgentMessage({
        sessionId: target.sessionId,
        text: 'join now',
        senderSessionId: sender.sessionId,
        activeTurnBehavior: 'steer',
      })
      expect(steered).toMatchObject({ disposition: 'steered', status: 'running' })
      await waitFor(
        () =>
          steering.adapter.sessions[0]!.sent.some(
            (sent) => sent.mode === 'steer' && inputText(sent.input).includes('join now'),
          ),
        'steer delivery',
      )
    } finally {
      await steerCtx.ctx.fiber.dispose()
    }

    const fallbackRoot = await workspaceDir()
    const fallbackCwd = await workspaceDir()
    const fallback = createHoldingAdapter()
    fallback.adapter.capabilities = { ...fallback.adapter.capabilities, steer: false }
    const fallbackCtx = await mount(fallbackRoot, fallback.adapter)
    try {
      const owner = await workspaceOwner(fallbackCtx.ctx, fallbackCwd)
      const target = await fallbackCtx.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'run',
        owner,
      })
      const sender = await fallbackCtx.ctx.agentHub.startBlankAgent({
        adapterId: 'fake',
        owner,
      })
      await waitFor(() => fallback.held.length === 1, 'fallback held turn')
      const queued = await fallbackCtx.ctx.agentHub.sendAgentMessage({
        sessionId: target.sessionId,
        text: 'fallback queue',
        senderSessionId: sender.sessionId,
        activeTurnBehavior: 'steer',
      })
      expect(queued).toMatchObject({ disposition: 'queued', status: 'running' })
      expect(fallback.adapter.sessions[0]!.sent.some((sent) => sent.mode === 'steer')).toBe(false)
    } finally {
      await fallbackCtx.ctx.fiber.dispose()
    }

    const interruptRoot = await workspaceDir()
    const interruptCwd = await workspaceDir()
    const interrupting = createHoldingAdapter()
    const interruptCtx = await mount(interruptRoot, interrupting.adapter)
    try {
      const owner = await workspaceOwner(interruptCtx.ctx, interruptCwd)
      const target = await interruptCtx.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'run',
        owner,
      })
      const sender = await interruptCtx.ctx.agentHub.startBlankAgent({
        adapterId: 'fake',
        owner,
      })
      await waitFor(() => interrupting.held.length === 1, 'interrupt held turn')
      interrupting.setHold(false)
      const interrupted = await interruptCtx.ctx.agentHub.sendAgentMessage({
        sessionId: target.sessionId,
        text: 'stop and switch',
        senderSessionId: sender.sessionId,
        activeTurnBehavior: 'interrupt',
      })
      expect(interrupted).toMatchObject({ disposition: 'interrupted' })
      await waitFor(
        () =>
          interrupting.adapter.sessions[0]!.sent.some((sent) =>
            inputText(sent.input).includes('stop and switch'),
          ),
        'interrupt next turn',
      )
    } finally {
      await interruptCtx.ctx.fiber.dispose()
    }
  })

  it('configures title and runtime settings for live and cold sessions', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter('fake')
    adapter.capabilities = { ...adapter.capabilities, configure: true }
    adapter.models = [
      { id: 'fake-model', reasoningEfforts: [], defaultReasoningEffort: null },
      { id: 'two', reasoningEfforts: [{ id: 'high' }], defaultReasoningEffort: 'high' },
    ]
    adapter.modes = [{ id: 'plan', name: 'Plan' }]
    adapter.providerOptionsSchema = {
      type: 'object',
      additionalProperties: false,
      properties: { fast: { type: 'boolean' } },
    }
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'done')
    }
    const first = await mount(root, adapter)
    let sessionId = ''
    try {
      const owner = await workspaceOwner(first.ctx, cwd)
      const started = await first.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'start',
        owner,
      })
      sessionId = started.sessionId
      await liveAgent(first.ctx, sessionId).whenIdle()
      const updated = expectRecord(
        await callHubTool(first.ctx, 'hub_configure_agent', {
          sessionId,
          title: 'Renamed',
          model: 'two',
          reasoningEffort: 'high',
          mode: 'plan',
          providerOptions: { fast: true },
        }),
      )
      expect(updated).toMatchObject({
        sessionId,
        title: 'Renamed',
        status: 'idle',
        archived: false,
        config: {
          model: 'two',
          reasoningEffort: 'high',
          mode: 'plan',
          providerOptions: { fast: true },
        },
      })
      const fake = adapter.sessions[0]!
      expect(fake.modelChanges.at(-1)).toEqual({ model: 'two', reasoningEffort: 'high' })
      expect(adapter.configureCalls.at(-1)).toEqual({
        mode: 'plan',
        providerOptions: { fast: true },
      })
      const beforeChanges = fake.modelChanges.length
      const invalidModel = await callHubToolError(first.ctx, 'hub_configure_agent', {
        sessionId,
        model: 'missing',
      })
      expect(invalidModel).toContain('unknown harness model')
      expect(invalidModel).toContain('available:')
      expect(invalidModel).toContain('"fake-model"')
      expect(fake.modelChanges).toHaveLength(beforeChanges)
      const invalidOptions = await callHubToolError(first.ctx, 'hub_configure_agent', {
        sessionId,
        providerOptions: { missing: true },
      })
      expect(invalidOptions).toContain('providerOptions.missing')
      expect(invalidOptions).toContain('additionalProperties: false')
    } finally {
      await first.ctx.fiber.dispose()
    }

    const secondAdapter = new FakeAdapter('fake')
    secondAdapter.capabilities = { ...secondAdapter.capabilities, configure: true }
    secondAdapter.models = [
      { id: 'fake-model', reasoningEfforts: [], defaultReasoningEffort: null },
      { id: 'two', reasoningEfforts: [], defaultReasoningEffort: null },
    ]
    secondAdapter.modes = [{ id: 'plan', name: 'Plan' }]
    secondAdapter.providerOptionsSchema = {
      type: 'object',
      additionalProperties: false,
      properties: { fast: { type: 'boolean' } },
    }
    const second = await mount(root, secondAdapter)
    try {
      const renamed = expectRecord(
        await callHubTool(second.ctx, 'hub_configure_agent', {
          sessionId,
          title: 'Cold Rename',
        }),
      )
      expect(renamed).toMatchObject({
        sessionId,
        title: 'Cold Rename',
        status: 'cold',
        cwd,
      })
      expect(secondAdapter.launches).toHaveLength(0)
      const configured = expectRecord(
        await callHubTool(second.ctx, 'hub_configure_agent', {
          sessionId,
          model: 'two',
        }),
      )
      expect(configured).toMatchObject({
        sessionId,
        title: 'Cold Rename',
        status: 'idle',
        config: { model: 'two' },
      })
      expect(secondAdapter.launches).toHaveLength(1)
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('starts adapter agents with runtime providerOptions and defaults omitted owner to caller agent', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter('fake')
    adapter.capabilities = { ...adapter.capabilities, describeCatalog: true }
    adapter.providerOptionsSchema = {
      type: 'object',
      additionalProperties: false,
      properties: { fast: { type: 'boolean' } },
    }
    const catalogInfo: HarnessCatalogInfo = {
      config: { model: 'fake-model', reasoningEffort: null, providerOptions: {} },
      catalog: {
        models: adapter.models,
        modes: adapter.modes,
        providerOptionsSchema: adapter.providerOptionsSchema,
      },
      commands: [],
      skills: [],
    }
    adapter.describeCatalogImpl = async (request) => ({
      ...catalogInfo,
      config: { ...catalogInfo.config, providerOptions: request.config.providerOptions ?? {} },
    })
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const mounted = await mount(root, adapter)
    try {
      const owner = await workspaceOwner(mounted.ctx, cwd)
      const parent = expectRecord(
        await callHubTool(mounted.ctx, 'hub_start_agent', {
          runtime: { kind: 'adapter', adapterId: 'fake', providerOptions: { fast: true } },
          message: 'parent',
          owner,
        }),
      )
      const parentId = expectString(parent['sessionId'])
      expect(parent['parentSessionId']).toBeNull()
      await liveAgent(mounted.ctx, parentId).whenIdle()
      expect(adapter.launches.at(-1)?.config).toEqual({
        mode: null,
        providerOptions: { fast: true },
      })

      const parentAgent = liveAgent(mounted.ctx, parentId)
      const child = expectRecord(
        await callHubTool(
          mounted.ctx,
          'hub_start_agent',
          {
            runtime: { kind: 'adapter', adapterId: 'fake' },
            message: 'child',
          },
          parentAgent,
        ),
      )
      expect(child['parentSessionId']).toBe(parentId)
      await liveAgent(mounted.ctx, expectString(child['sessionId'])).whenIdle()

      const launches = adapter.launches.length
      expect(
        await callHubToolError(mounted.ctx, 'hub_start_agent', {
          runtime: { kind: 'adapter', adapterId: 'fake', providerOptions: { missing: true } },
          message: 'bad',
          owner,
        }),
      ).toContain('providerOptions.missing')
      expect(adapter.launches).toHaveLength(launches)

      expect(
        await callHubToolError(mounted.ctx, 'hub_start_agent', {
          runtime: { kind: 'dsh', providerOptions: {} },
          message: 'bad runtime',
        }),
      ).toMatch(/runtime|oneOf/)
    } finally {
      await mounted.ctx.fiber.dispose()
    }
  })

  it('rejects archived-session configuration changes including title-only updates', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const registry = defaultWorkspaceRegistry()
    const adapter = new FakeAdapter('fake')
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'done')
    }
    const { ctx } = await mount(root, adapter, { workspaceRegistry: registry })
    try {
      const owner = await workspaceOwner(ctx, cwd)
      const summary = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        owner,
        message: 'start',
        title: 'Original',
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      await registry.archiveSession(brandString<SessionId>(summary.sessionId), {
        stopActivity: true,
      })
      await expect(
        ctx.agentHub.configureSession({ sessionId: summary.sessionId, title: 'Blocked' }),
      ).rejects.toThrow(/archived/)
      expect(await ctx.agentHub.configureSession({ sessionId: summary.sessionId })).toMatchObject({
        sessionId: summary.sessionId,
        title: 'Original',
        archived: true,
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('hub_cancel_agent cancels running managed native sessions and Hub agents', async () => {
    const root = await workspaceDir()
    const { adapter, held } = createHoldingAdapter()
    const mounted = await mount(root, adapter)
    try {
      const nativeId = brandString<SessionId>('native-running-tool')
      const native = await startHangingNativeAgent(mounted.ctx, root, nativeId)
      try {
        await native.started
        expect(native.handle.agent.status).toBe('running')
        // 原生运行中的会话也由 Hub 管理工具统一取消。
        expect(
          await callHubTool(mounted.ctx, 'hub_cancel_agent', { sessionId: String(nativeId) }),
        ).toEqual({ ok: true })
        await native.handle.agent.whenIdle()
        expect(native.handle.agent.status).toBe('idle')
      } finally {
        await native.handle.dispose()
      }
      const owner = await workspaceOwner(mounted.ctx, root)
      const target = await mounted.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'run',
        owner,
      })
      await waitFor(() => held.length === 1, 'held hub turn')
      expect(liveAgent(mounted.ctx, target.sessionId).status).toBe('running')
      expect(
        await callHubTool(mounted.ctx, 'hub_cancel_agent', { sessionId: target.sessionId }),
      ).toEqual({ ok: true })
      await liveAgent(mounted.ctx, target.sessionId).whenIdle()
      expect(liveAgent(mounted.ctx, target.sessionId).status).toBe('idle')
    } finally {
      await mounted.ctx.fiber.dispose()
    }
  })

  it('returns compact session state and meaningful activity with beforeSeq paging', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter('fake')
    adapter.behavior = (session, input, mode, context) => {
      if (mode === 'steer') return
      const turn = session.turn(context.turnId)
      const callId = 'call-' + context.turnId
      turn.externalToolCall({
        id: callId,
        kind: 'shell',
        kindVersion: 1,
        name: 'shell',
        data: { command: 'echo hi', cwd: null, description: null },
      })
      turn.externalToolResult({
        id: callId,
        kind: 'shell',
        kindVersion: 1,
        outcome: {
          status: 'completed',
          output: 'ran ' + input.type,
          error: null,
          truncated: false,
        },
        data: { exitCode: 0 },
      })
      turn.assistant([
        { type: 'reasoning', text: 'hidden reasoning' },
        { type: 'text', text: 'Visible answer' },
      ])
      turn.end('completed')
    }
    const mounted = await mount(root, adapter)
    try {
      const workspace = await ensureWorkspace(mounted.ctx, cwd)
      const owner = { kind: 'workspace' as const, workspaceId: workspace.id }
      const summary = await mounted.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'first prompt',
        title: 'Activity Target',
        owner,
        createdBy: 'creator-session',
      })
      await liveAgent(mounted.ctx, summary.sessionId).whenIdle()
      const sender = await mounted.ctx.agentHub.startBlankAgent({
        adapterId: 'fake',
        owner,
      })
      await mounted.ctx.agentHub.sendAgentMessage({
        sessionId: summary.sessionId,
        text: 'second prompt',
        senderSessionId: sender.sessionId,
      })
      await liveAgent(mounted.ctx, summary.sessionId).whenIdle()
      const state = expectRecord(
        await callHubTool(mounted.ctx, 'hub_session_state', { sessionId: summary.sessionId }),
      )
      expect(state).toEqual({
        sessionId: summary.sessionId,
        title: 'Activity Target',
        runtime: 'adapter',
        adapterId: 'fake',
        parentSessionId: null,
        workspaceId: workspace.id,
        cwd,
        status: 'idle',
        archived: false,
        createdBy: 'creator-session',
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
        config: {
          model: 'fake-model',
          reasoningEffort: null,
          providerOptions: {},
        },
      })
      const activity = expectRecord(
        await callHubTool(mounted.ctx, 'hub_session_activity', {
          sessionId: summary.sessionId,
          limit: 100,
        }),
      )
      expect(activity['sessionId']).toBe(summary.sessionId)
      const entries = expectRecords(activity['entries'], 'entries')
      const kinds = new Set(entries.map((entry) => expectString(entry['kind'], 'kind')))
      expect(kinds).toEqual(new Set(['message', 'assistant', 'tool', 'turn-end']))
      expect(entries.some((entry) => JSON.stringify(entry).includes('hidden reasoning'))).toBe(
        false,
      )
      expect(entries.find((entry) => entry['kind'] === 'assistant')).toMatchObject({
        text: 'Visible answer',
      })
      expect(entries.find((entry) => entry['kind'] === 'tool')).toMatchObject({
        name: 'shell',
        status: 'completed',
      })
      expect(entries.filter((entry) => entry['kind'] === 'message')).toEqual([
        expect.objectContaining({ text: 'first prompt' }),
        expect.objectContaining({ senderSessionId: sender.sessionId }),
      ])
      const seqs = entries.map((entry) => expectNumber(entry['seq'], 'seq'))
      expect(seqs).toEqual(seqs.toSorted((left, right) => left - right))
      const pivot = expectNumber(entries[3]?.['seq'], 'pivot seq')
      const older = expectRecord(
        await callHubTool(mounted.ctx, 'hub_session_activity', {
          sessionId: summary.sessionId,
          limit: 100,
          beforeSeq: pivot,
        }),
      )
      const olderEntries = expectRecords(older['entries'], 'older entries')
      expect(olderEntries.length).toBeGreaterThan(0)
      expect(olderEntries.every((entry) => expectNumber(entry['seq'], 'seq') < pivot)).toBe(true)
      const latest = expectRecord(
        await callHubTool(mounted.ctx, 'hub_session_activity', {
          sessionId: summary.sessionId,
          limit: 1,
        }),
      )
      const latestEntries = expectRecords(latest['entries'], 'latest entries')
      expect(latestEntries).toHaveLength(1)
      expect(latestEntries[0]!['seq']).toBe(entries.at(-1)?.['seq'])
      const invalidLimit = await callHubToolError(mounted.ctx, 'hub_session_activity', {
        sessionId: summary.sessionId,
        limit: 101,
      })
      expect(invalidLimit).toContain('limit must be at most 100')
    } finally {
      await mounted.ctx.fiber.dispose()
    }
  })

  it('reads live activity without synthesizing an interrupted turn closer', async () => {
    const root = await workspaceDir()
    const { adapter, held } = createHoldingAdapter()
    const mounted = await mount(root, adapter)
    let sessionId: string | undefined
    try {
      const owner = await workspaceOwner(mounted.ctx, root)
      const started = await mounted.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'keep running',
        owner,
      })
      sessionId = started.sessionId
      await waitFor(() => held.length === 1, 'held live turn')
      expect(liveAgent(mounted.ctx, sessionId).status).toBe('running')
      const statSpy = vi.spyOn(mounted.ctx.sessionPersistence, 'stat')
      const openSpy = vi.spyOn(mounted.ctx.sessionData, 'open')
      const activity = expectRecord(
        await callHubTool(mounted.ctx, 'hub_session_activity', {
          sessionId,
          limit: 100,
        }),
      )
      const entries = expectRecords(activity['entries'], 'entries')
      expect(entries.some((entry) => entry['kind'] === 'turn-end')).toBe(false)
      expect(entries.find((entry) => entry['kind'] === 'message')).toMatchObject({
        text: 'keep running',
      })
      expect(statSpy).not.toHaveBeenCalled()
      expect(openSpy).not.toHaveBeenCalled()
      statSpy.mockRestore()
      openSpy.mockRestore()
    } finally {
      if (sessionId !== undefined) {
        try {
          mounted.ctx.agentHub.cancelAgent(sessionId)
        } catch {
          // 测试失败时释放现场，避免未结束的轮次阻塞上下文销毁。
        }
        await liveAgent(mounted.ctx, sessionId)
          .whenIdle()
          .catch(() => undefined)
      }
      await mounted.ctx.fiber.dispose()
    }
  })

  it('reports the interrupted turn-end when a cold session has an unclosed turn', async () => {
    const root = await workspaceDir()
    const firstAdapter = new FakeAdapter('fake')
    firstAdapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const first = await mount(root, firstAdapter)
    let sessionId = ''
    try {
      const owner = await workspaceOwner(first.ctx, root)
      const started = await first.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'complete turn',
        owner,
      })
      sessionId = started.sessionId
      const agent = liveAgent(first.ctx, sessionId)
      await agent.whenIdle()
      agent.session.append('turn/start', { turn: 2 })
      await first.ctx.sessions.flush(agent.session)
    } finally {
      await first.ctx.fiber.dispose()
    }
    const second = await mount(root, new FakeAdapter('fake'))
    try {
      const state = expectRecord(await callHubTool(second.ctx, 'hub_session_state', { sessionId }))
      expect(state['status']).toBe('cold')
      const activity = expectRecord(
        await callHubTool(second.ctx, 'hub_session_activity', {
          sessionId,
          limit: 100,
        }),
      )
      const entries = expectRecords(activity['entries'], 'entries')
      expect(entries.at(-1)).toMatchObject({ kind: 'turn-end', reason: 'interrupted' })
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('rejects invalid pagination and malformed owner arguments before storage access', async () => {
    const root = await workspaceDir()
    const mounted = await mount(root, new FakeAdapter('fake'))
    try {
      const listSpy = vi.spyOn(mounted.ctx.sessionPersistence, 'list')
      const openSpy = vi.spyOn(mounted.ctx.sessionData, 'open')
      for (const args of [{ limit: 0 }, { limit: 999 }, { cursor: 'not-a-valid-cursor' }]) {
        const error = await callHubToolError(mounted.ctx, 'hub_list_agents', args)
        expect(error).toMatch(/limit must be|invalid cursor/)
      }
      expect(listSpy).not.toHaveBeenCalled()
      expect(openSpy).not.toHaveBeenCalled()
      listSpy.mockRestore()
      openSpy.mockRestore()
      const invalidOwner = { kind: 'unknown', id: 'owner-1' }
      const cases = [
        ['hub_inspect_adapter', { adapterId: 'fake', owner: invalidOwner }],
        [
          'hub_start_agent',
          {
            runtime: { kind: 'adapter', adapterId: 'fake' },
            message: 'x',
            owner: invalidOwner,
          },
        ],
        [
          'hub_import_session',
          {
            adapterId: 'fake',
            persistence: JSON.stringify({ version: 1, data: null }),
            owner: invalidOwner,
          },
        ],
      ] as const
      for (const [name, args] of cases) {
        expect(await callHubToolError(mounted.ctx, name, args)).toMatch(/owner|oneOf/)
      }
    } finally {
      await mounted.ctx.fiber.dispose()
    }
  })

  it('rejects management tool operations on uncommitted adapter drafts', async () => {
    const root = await workspaceDir()
    const mounted = await mount(root, new FakeAdapter())
    try {
      const owner = await workspaceOwner(mounted.ctx, root)
      const draft = await mounted.ctx.agentHub.beginDraftSession(owner)
      const sender = await mounted.ctx.agentHub.startBlankAgent({
        owner,
        adapterId: 'fake',
      })
      const senderAgent = liveAgent(mounted.ctx, sender.sessionId)
      await mounted.ctx.agentHub.setDraftRuntime(draft.sessionId, {
        kind: 'adapter',
        adapterId: 'fake',
      })
      expect(
        await callHubToolError(mounted.ctx, 'hub_configure_agent', {
          sessionId: draft.sessionId,
          title: 'changed',
        }),
      ).toMatch(/uncommitted adapter draft/)
      expect(
        await callHubToolError(
          mounted.ctx,
          'hub_send_message',
          {
            sessionId: draft.sessionId,
            text: 'hello',
          },
          senderAgent,
        ),
      ).toMatch(/uncommitted adapter draft/)
    } finally {
      await mounted.ctx.fiber.dispose()
    }
  })

  it('changes owner and links or unlinks agents with renamed edge arguments', async () => {
    const root = await workspaceDir()
    const mounted = await mount(root, new FakeAdapter())
    try {
      const owner = await workspaceOwner(mounted.ctx, root)
      const parent = await mounted.ctx.agentHub.startBlankAgent({
        owner,
        adapterId: 'fake',
      })
      const child = await mounted.ctx.agentHub.startBlankAgent({
        owner,
        adapterId: 'fake',
      })

      const changed = expectRecord(
        await callHubTool(mounted.ctx, 'hub_change_owner', {
          sessionId: child.sessionId,
          owner: { kind: 'agent', sessionId: parent.sessionId },
        }),
      )
      expect(changed).toEqual({
        sessionId: child.sessionId,
        owner: { kind: 'agent', sessionId: parent.sessionId },
      })

      const linked = expectRecord(
        await callHubTool(mounted.ctx, 'hub_link_agents', {
          fromSessionId: parent.sessionId,
          toSessionId: child.sessionId,
        }),
      )
      expect(linked).toMatchObject({
        parentSessionId: parent.sessionId,
        childSessionId: child.sessionId,
      })
      const unlinked = expectRecord(
        await callHubTool(mounted.ctx, 'hub_unlink_agents', {
          fromSessionId: parent.sessionId,
          toSessionId: child.sessionId,
        }),
      )
      expect(unlinked).toEqual({ removed: true })
    } finally {
      await mounted.ctx.fiber.dispose()
    }
  })

  it('rejects removed top-level target, fork and providerOptions arguments before service calls', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter('fake')
    adapter.capabilities = { ...adapter.capabilities, describeCatalog: true }
    adapter.describeCatalogImpl = async () => ({
      config: { model: 'fake-model', reasoningEffort: null, providerOptions: {} },
      catalog: {
        models: adapter.models,
        modes: adapter.modes,
        providerOptionsSchema: adapter.providerOptionsSchema,
      },
      commands: [],
      skills: [],
    })
    const mounted = await mount(root, adapter)
    try {
      const persistence = JSON.stringify({ version: 1, data: null })
      const cases: readonly (readonly [string, Record<string, unknown>])[] = [
        [
          'hub_start_agent',
          {
            runtime: { kind: 'adapter', adapterId: 'fake' },
            message: 'x',
            target: { kind: 'workspace', workspaceId: 'workspace-1' },
          },
        ],
        [
          'hub_start_agent',
          { runtime: { kind: 'adapter', adapterId: 'fake' }, message: 'x', cwd: root },
        ],
        [
          'hub_start_agent',
          { runtime: { kind: 'adapter', adapterId: 'fake' }, message: 'x', checkoutId: 'checkout' },
        ],
        [
          'hub_start_agent',
          { runtime: { kind: 'adapter', adapterId: 'fake' }, message: 'x', fork: true },
        ],
        [
          'hub_start_agent',
          { runtime: { kind: 'dsh' }, message: 'x', providerOptions: { fast: true } },
        ],
        ['hub_list_workspaces', { statuses: ['idle'] }],
        ['hub_inspect_adapter', { adapterId: 'fake', cwd: root }],
        ['hub_inspect_adapter', { adapterId: 'fake', checkoutId: 'checkout' }],
        [
          'hub_inspect_adapter',
          { adapterId: 'fake', target: { kind: 'workspace', workspaceId: 'workspace-1' } },
        ],
        ['hub_import_session', { adapterId: 'fake', persistence, cwd: root }],
        ['hub_import_session', { adapterId: 'fake', persistence, checkoutId: 'checkout' }],
        [
          'hub_import_session',
          {
            adapterId: 'fake',
            persistence,
            target: { kind: 'workspace', workspaceId: 'workspace-1' },
          },
        ],
      ]
      for (const [name, args] of cases) {
        expect(await callHubToolError(mounted.ctx, name, args)).toMatch(/unknown arguments?/)
      }
      expect(adapter.launches).toHaveLength(0)
      expect(adapter.catalogRequests).toHaveLength(0)
      expect(mounted.ctx.agentHub.listAgents()).toEqual([])
    } finally {
      await mounted.ctx.fiber.dispose()
    }
  })
})
