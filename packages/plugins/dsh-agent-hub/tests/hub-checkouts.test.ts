/** Hub 测试：agent hub Checkout 与工作区。 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { realpath } from 'node:fs/promises'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import {
  liveSessionDirectory,
  replaySessionDirectory,
  sessionDirectoryFrom,
  type SessionDirectoryView,
} from '../src/host/session-directory.ts'
import { HUB_SESSION_PATH } from '../src/shared/hub-paths.ts'
import {
  withCtx,
  DatabaseSync,
  FakeAdapter,
  FakeConnection,
  HUB_ACTION_PATH,
  HUB_EVENTS_PATH,
  HUB_STATE_PATH,
  access,
  allowedNext,
  brandString,
  checkoutRecordSchema,
  cleanupRoots,
  completeTurn,
  createStoredSession,
  hubCheckoutSessionCreatedSchema,
  hubStateSchema,
  hubTableRecords,
  join,
  liveAgent,
  mkdir,
  mount,
  nextTick,
  pluginRecords,
  provideSessionController,
  provideWorkingDirectory,
  rm,
  storedEvents,
  storedCheckoutRecordSchema,
  testWorkspaceRegistry,
  userMessage,
  waitFor,
  workspaceDir,
  type SessionId,
} from './support/hub-harness.ts'
import { createCheckoutFixture } from './support/hub-harness.ts'

afterEach(cleanupRoots)

function workspaceChange(cwd: string, seq = 0): SessionEvent {
  return { type: 'workspace-root/change', seq: SessionSeq(seq), time: 0, data: { cwd } }
}

function liveSessionView(
  headerCwd: string | undefined,
  events: readonly SessionEvent[],
): SessionDirectoryView {
  return {
    header: headerCwd === undefined ? {} : { cwd: headerCwd },
    snapshotEvents: () => events,
  }
}

describe('agent hub: agent hub Checkout 与工作区', () => {
  it('keeps Session checkout ownership in Hub SQLite across restarts', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const first = await mount(root, adapter)
    let sessionId = ''
    let checkoutId = ''
    try {
      const summary = await first.ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd },
      })
      sessionId = summary.sessionId
      checkoutId = summary.checkoutId
      await liveAgent(first.ctx, sessionId).whenIdle()
      expect(hubTableRecords(root, 'sessions').get(sessionId)).toMatchObject({
        adapter_type: 'fake',
        adapter_id: 'fake',
        origin: { kind: 'new' },
        checkout_id: checkoutId,
      })
      const state = await first.ctx.agentHub.describe()
      const view = state.checkouts.find((checkout) => checkout.id === checkoutId)
      expect(view).toMatchObject({ id: checkoutId, path: cwd, sessionIds: [sessionId] })
    } finally {
      await first.ctx.fiber.dispose()
    }
    const secondAdapter = new FakeAdapter()
    secondAdapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const second = await mount(root, secondAdapter)
    try {
      expect(second.ctx.agentHub.listCheckouts()).toHaveLength(1)
      const cold = await second.ctx.agentHub.getSessionState(sessionId)
      expect(cold.status).toBe('cold')
      expect(cold.checkoutId).toBe(checkoutId)
      const restarted = await second.ctx.agentHub.describe()
      expect(restarted.checkouts).toHaveLength(1)
      expect(restarted.checkouts[0]).toMatchObject({ id: checkoutId, sessionIds: [sessionId] })
      await second.ctx.agents.resume({ resumeSessionId: brandString<SessionId>(sessionId) })
      expect(second.ctx.agentHub.listAgents()).toEqual([
        expect.objectContaining({ sessionId, checkoutId }),
      ])
      expect(second.ctx.agentHub.listCheckouts()).toHaveLength(1)
      expect((await second.ctx.agentHub.getSessionState(sessionId)).checkoutId).toBe(checkoutId)
      expect(hubTableRecords(root, 'sessions').get(sessionId)).toMatchObject({
        adapter_type: 'fake',
        adapter_id: 'fake',
        origin: { kind: 'new' },
        checkout_id: checkoutId,
      })
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('bootstraps stored sessions on load but does not create checkouts on later state reads', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const moved = await workspaceDir()
    const sessionId = brandString<SessionId>('native-moving-main')
    const mounted = await mount(root, undefined, {
      prepare: async (prepareCtx) => {
        const handle = await prepareCtx.agents.create({ sessionId, meta: { cwd } })
        handle.agent.session.append('workspace-root/change', { cwd: moved })
        handle.agent.session.append('turn/start', { turn: 1 })
        handle.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        await handle.dispose()
      },
    })
    try {
      const state = await mounted.ctx.agentHub.describe()
      expect(state.checkouts).toHaveLength(1)
      expect(state.checkouts[0]).toMatchObject({ path: moved, sessionIds: [String(sessionId)] })
      expect(hubTableRecords(root, 'sessions').get(String(sessionId))).toMatchObject({
        checkout_id: state.checkouts[0]?.id,
        adapter_type: null,
        adapter_id: null,
        origin: null,
        created_at: expect.any(Number),
      })
      const liveId = brandString<SessionId>('native-live-main')
      const liveCwd = await workspaceDir()
      const handle = await mounted.ctx.agents.create({ sessionId: liveId, meta: { cwd: liveCwd } })
      try {
        expect((await mounted.ctx.agentHub.describe()).checkouts).toHaveLength(1)
        expect(mounted.ctx.agentHub.listCheckouts()).toHaveLength(1)
        expect(
          (await mounted.ctx.agentHub.describe()).checkouts.some((checkout) =>
            checkout.sessionIds.includes(String(liveId)),
          ),
        ).toBe(false)
      } finally {
        await handle.dispose()
      }
    } finally {
      await mounted.ctx.fiber.dispose()
    }
  })

  it('requires workspace ownership and does not create missing cwd directories', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const outside = await workspaceDir()
    const nested = join(project, 'nested')
    await mkdir(nested)
    const workspaceRegistry = testWorkspaceRegistry({
      workspaces: [{ id: 'workspace-project', path: project, title: 'Project' }],
      createId: (_path, index) => 'workspace-created-' + String(index + 1),
    })
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter, { workspaceRegistry }), async (ctx) => {
      const nestedSummary = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'nested',
        target: { kind: 'new-checkout', cwd: nested },
      })
      await liveAgent(ctx, nestedSummary.sessionId).whenIdle()
      expect(
        ctx.agentHub.listCheckouts().find((record) => record.id === nestedSummary.checkoutId)
          ?.workspaceId,
      ).toBe('workspace-project')
      expect(workspaceRegistry.createdPaths).toEqual([])
      const outsideSummary = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'outside',
        target: { kind: 'new-checkout', cwd: outside },
      })
      await liveAgent(ctx, outsideSummary.sessionId).whenIdle()
      expect(
        ctx.agentHub.listCheckouts().find((record) => record.id === outsideSummary.checkoutId)
          ?.workspaceId,
      ).toBe('workspace-created-1')
      expect(workspaceRegistry.createdPaths).toEqual([outside])
      const missing = join(outside, 'missing')
      await expect(
        ctx.agentHub.startAgent({
          runtime: { kind: 'adapter', adapterId: 'fake' },
          message: 'x',
          target: { kind: 'new-checkout', cwd: missing },
        }),
      ).rejects.toThrow()
      await expect(access(missing)).rejects.toThrow()
    })
  })

  it('bootstraps unbound stored sessions with titles and workspace membership while preserving bound checkouts', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const cwdA = await workspaceDir()
    const cwdB = await workspaceDir()
    const missingCwd = await workspaceDir()
    const moved = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    let boundSessionId = ''
    let boundCheckoutId = ''
    let boundWorkspaceId = ''
    const first = await mount(root, adapter)
    try {
      const summary = await first.ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'bound',
        target: { kind: 'new-checkout', cwd },
      })
      boundCheckoutId = summary.checkoutId
      boundWorkspaceId = first.ctx.agentHub
        .listCheckouts()
        .find((record) => record.id === boundCheckoutId)!.workspaceId
      boundSessionId = summary.sessionId
      await liveAgent(first.ctx, boundSessionId).whenIdle()
      liveAgent(first.ctx, boundSessionId).session.append('workspace-root/change', { cwd: moved })
    } finally {
      await first.ctx.fiber.dispose()
    }
    const ids = {
      a: 'native-main-a',
      b: 'native-main-b',
      c: 'native-main-c',
      subagent: 'native-subagent',
      side: 'native-side',
      missing: 'native-missing-cwd',
      noCwd: 'native-no-cwd',
      titled: 'native-titled',
      archivedTitled: 'native-archived-titled',
    }
    const workspaceRegistry = testWorkspaceRegistry({
      archived: [ids.archivedTitled],
      workspaces: [
        { id: 'workspace-moved', path: moved, title: 'Moved', sessionIds: [boundSessionId] },
        { id: 'workspace-1', path: cwdA, title: 'Workspace one', sessionIds: [ids.a] },
      ],
      createId: () => 'workspace-created',
    })
    let firstById = new Map<string, string>()
    const second = await mount(root, undefined, {
      workspaceRegistry,
      prepare: async (ctx) => {
        await createStoredSession(ctx, ids.a, { cwd: cwdA })
        await createStoredSession(ctx, ids.b, { cwd: cwdA })
        await createStoredSession(ctx, ids.c, { cwd: cwdB })
        await createStoredSession(ctx, ids.subagent, {
          cwd: cwdA,
          origin: 'subagent',
          parentSession: brandString<SessionId>(ids.a),
          delegationDepth: 1,
        })
        await createStoredSession(ctx, ids.side, {
          cwd: cwdB,
          origin: 'side',
          parentSession: brandString<SessionId>(ids.a),
        })
        await createStoredSession(ctx, ids.missing, { cwd: missingCwd })
        await createStoredSession(ctx, ids.noCwd, {})
        await createStoredSession(ctx, ids.titled, { cwd: cwdA }, 'Stored Session title')
        await createStoredSession(ctx, ids.archivedTitled, { cwd: cwdA }, 'Archived Session title')
        await rm(missingCwd, { recursive: true, force: true })
      },
    })
    try {
      expect(second.ctx.agentHub.listCheckouts()).toHaveLength(6)
      const state = await second.ctx.agentHub.describe()
      expect(state.checkouts).toHaveLength(6)
      expect(state.checkouts.find((checkout) => checkout.id === boundCheckoutId)).toMatchObject({
        id: boundCheckoutId,
        path: cwd,
        workspaceId: boundWorkspaceId,
        sessionIds: [boundSessionId],
      })
      const viewA = state.checkouts.find((checkout) => checkout.sessionIds.includes(ids.a))
      const viewB = state.checkouts.find((checkout) => checkout.sessionIds.includes(ids.b))
      const viewC = state.checkouts.find((checkout) => checkout.sessionIds.includes(ids.c))
      const viewTitled = state.checkouts.find((checkout) =>
        checkout.sessionIds.includes(ids.titled),
      )
      const viewArchived = state.checkouts.find((checkout) =>
        checkout.sessionIds.includes(ids.archivedTitled),
      )
      expect(viewA).toMatchObject({ path: cwdA, workspaceId: 'workspace-1', sessionIds: [ids.a] })
      expect(viewB).toMatchObject({ path: cwdA, workspaceId: 'workspace-1', sessionIds: [ids.b] })
      expect(viewC).toMatchObject({
        path: cwdB,
        workspaceId: 'workspace-created',
        sessionIds: [ids.c],
      })
      expect(viewB?.id).not.toBe(viewA?.id)
      expect(viewTitled).toMatchObject({
        title: null,
        path: cwdA,
        archived: false,
        sessionIds: [ids.titled],
      })
      expect(viewArchived).toMatchObject({
        title: null,
        path: cwdA,
        archived: true,
        sessionIds: [ids.archivedTitled],
      })
      expect(state.checkouts.flatMap((checkout) => checkout.sessionIds)).not.toContain(ids.subagent)
      expect(state.checkouts.flatMap((checkout) => checkout.sessionIds)).not.toContain(ids.side)
      expect(state.checkouts.flatMap((checkout) => checkout.sessionIds)).not.toContain(ids.missing)
      expect(state.checkouts.flatMap((checkout) => checkout.sessionIds)).not.toContain(ids.noCwd)
      firstById = new Map(
        state.checkouts.map((checkout) => [checkout.id, checkout.sessionIds.join(',')]),
      )
    } finally {
      await second.ctx.fiber.dispose()
    }
    const third = await mount(root)
    try {
      const persisted = await third.ctx.agentHub.describe()
      expect(
        new Map(
          persisted.checkouts.map((checkout) => [checkout.id, checkout.sessionIds.join(',')]),
        ),
      ).toEqual(firstById)
      expect(
        persisted.checkouts.find((checkout) => checkout.sessionIds.includes(ids.a))?.workspaceId,
      ).toBe('workspace-1')
      expect(persisted.checkouts.flatMap((checkout) => checkout.sessionIds)).not.toContain(
        ids.subagent,
      )
      expect(persisted.checkouts.flatMap((checkout) => checkout.sessionIds)).not.toContain(ids.side)
      expect(persisted.checkouts.flatMap((checkout) => checkout.sessionIds)).not.toContain(
        ids.missing,
      )
      expect(persisted.checkouts.flatMap((checkout) => checkout.sessionIds)).not.toContain(
        ids.noCwd,
      )
    } finally {
      await third.ctx.fiber.dispose()
    }
  })

  it('reads current archived sessions during bootstrap and recreates archived worktree checkouts', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const movedGone = join(project, '.agents', 'worktrees', 'moved-gone')
    const directGone = join(project, '.agents', 'worktrees', 'direct-gone')
    await mkdir(join(project, '.agents', 'worktrees'), { recursive: true })
    await mkdir(directGone, { recursive: true })
    const lateId = 'native-archived-late'
    const movedId = brandString<SessionId>('native-archived-moved')
    const directId = brandString<SessionId>('native-archived-direct')
    const archivedAll = () => [brandString<SessionId>(lateId), movedId, directId]
    let reads = 0
    const workspaceRegistry = testWorkspaceRegistry({
      // 模拟启动早期首次读取时归档名单尚未就绪，随后才可用。
      archivedProvider: () => {
        reads += 1
        return reads === 1 ? [] : archivedAll()
      },
      workspaces: [
        { id: 'workspace-project', path: project, title: 'Project', sessionIds: [movedId] },
      ],
      createError: (path) => 'should not create workspace for ' + path,
    })
    const { ctx } = await mount(root, undefined, {
      workspaceRegistry,
      prepare: async (prepareCtx) => {
        await createStoredSession(prepareCtx, lateId, { cwd: project }, 'Archived late')
        const moved = await prepareCtx.agents.create({ sessionId: movedId, meta: { cwd: project } })
        moved.agent.session.append('workspace-root/change', { cwd: movedGone })
        moved.agent.session.append('turn/start', { turn: 1 })
        moved.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        await moved.dispose()
        const direct = await prepareCtx.agents.create({
          sessionId: directId,
          meta: { cwd: directGone },
        })
        direct.agent.session.append('turn/start', { turn: 1 })
        direct.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        await direct.dispose()
        await rm(join(project, '.agents'), { recursive: true, force: true })
      },
    })
    try {
      const state = await ctx.agentHub.describe()
      expect(state.checkouts).toHaveLength(3)
      expect(
        state.checkouts.find((checkout) => checkout.sessionIds.includes(lateId)),
      ).toMatchObject({
        path: project,
        workspaceId: 'workspace-project',
        archived: true,
        sessionIds: [lateId],
      })
      expect(
        state.checkouts.find((checkout) => checkout.sessionIds.includes(movedId)),
      ).toMatchObject({
        path: movedGone,
        workspaceId: 'workspace-project',
        kind: 'worktree',
        archived: true,
        title: null,
        sessionIds: [String(movedId)],
      })
      expect(
        state.checkouts.find((checkout) => checkout.sessionIds.includes(directId)),
      ).toMatchObject({
        path: directGone,
        workspaceId: 'workspace-project',
        kind: 'worktree',
        archived: true,
        title: null,
        sessionIds: [String(directId)],
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('creates a checkout for an unbound main session at its first turn start', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const nested = join(project, 'worktree')
    await mkdir(nested, { recursive: true })
    const workspaceRegistry = testWorkspaceRegistry({
      workspaces: [{ id: 'workspace-project', path: project, title: 'Project' }],
    })
    const sessionId = brandString<SessionId>('native-first-turn')
    await withCtx(await mount(root, undefined, { workspaceRegistry }), async (ctx) => {
      const handle = await ctx.agents.create({ sessionId, meta: { cwd: project } })
      try {
        expect(ctx.agentHub.listCheckouts()).toHaveLength(0)
        handle.agent.session.append('workspace-root/change', { cwd: nested })
        handle.agent.session.append('turn/start', { turn: 1 })
        await waitFor(
          () => ctx.agentHub.listCheckouts().length === 1,
          'first turn checkout creation',
        )
      } finally {
        await handle.dispose()
      }
      const view = await ctx.agentHub.describe()
      expect(view.checkouts).toHaveLength(1)
      expect(view.checkouts[0]).toMatchObject({
        path: nested,
        workspaceId: 'workspace-project',
        kind: 'worktree',
        title: null,
        sessionIds: [String(sessionId)],
      })
    })
  })

  it('keeps an accounted session checkout in its workspace after the workspace main directory changes', async () => {
    const root = await workspaceDir()
    const oldDir = await workspaceDir()
    const moved = await workspaceDir()
    const id = 'native-workspace-relocated'
    const workspaceRegistry = testWorkspaceRegistry({
      workspaces: [
        { id: 'workspace-a', path: moved, title: 'A', sessionIds: [id] },
        { id: 'workspace-b', path: oldDir, title: 'B' },
      ],
    })
    const mounted = await mount(root, undefined, {
      workspaceRegistry,
      prepare: async (prepareCtx) => {
        await createStoredSession(prepareCtx, id, { cwd: oldDir })
      },
    })
    try {
      const state = await mounted.ctx.agentHub.describe()
      expect(state.checkouts).toHaveLength(1)
      expect(state.checkouts[0]).toMatchObject({
        path: oldDir,
        workspaceId: 'workspace-a',
        sessionIds: [id],
      })
    } finally {
      await mounted.ctx.fiber.dispose()
    }
  })

  it('binds a native checkout to the accounting workspace when cwd is outside its main directory', async () => {
    const root = await workspaceDir()
    const oldDir = await workspaceDir()
    const moved = await workspaceDir()
    const sessionId = brandString<SessionId>('native-accounted-away')
    const workspaceRegistry = testWorkspaceRegistry({
      workspaces: [
        { id: 'workspace-a', path: moved, title: 'A' },
        { id: 'workspace-b', path: oldDir, title: 'B' },
      ],
    })
    await withCtx(await mount(root, undefined, { workspaceRegistry }), async (ctx) => {
      const handle = await ctx.agents.create({ sessionId, meta: { cwd: oldDir } })
      try {
        const workspace = workspaceRegistry.get('workspace-a')
        if (workspace === undefined) throw new Error('missing workspace-a')
        await workspace.attachSession(sessionId)
        handle.agent.session.append('turn/start', { turn: 1 })
        await waitFor(
          () => ctx.agentHub.listCheckouts().length === 1,
          'accounted workspace checkout creation',
        )
        expect(ctx.agentHub.listCheckouts()[0]).toMatchObject({
          path: oldDir,
          workspaceId: 'workspace-a',
        })
      } finally {
        await handle.dispose()
      }
    })
  })

  it.each([
    ['unstarted', false],
    ['archived unstarted', true],
  ] as const)('skips %s blank sessions during bootstrap', async (_label, archivedBlank) => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const sessionId = brandString<SessionId>(
      archivedBlank ? 'native-archived-blank' : 'native-blank-main',
    )
    const workspaceRegistry = testWorkspaceRegistry()
    const first = await mount(root, undefined, { workspaceRegistry })
    try {
      const handle = await first.ctx.agents.create({ sessionId, meta: { cwd } })
      await handle.dispose()
      if (archivedBlank) workspaceRegistry.archived.add(sessionId)
    } finally {
      await first.ctx.fiber.dispose()
    }
    let openSpy: { readonly mock: { readonly calls: readonly unknown[][] } } | undefined
    const second = await mount(root, undefined, {
      workspaceRegistry,
      prepare: async (prepareCtx) => {
        openSpy = vi.spyOn(prepareCtx.sessionData, 'open')
      },
    })
    try {
      expect(await second.ctx.agentHub.describe()).toMatchObject({ checkouts: [] })
      expect(openSpy?.mock.calls.some((call) => String(call[0]) === String(sessionId))).toBe(false)
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('allows native session directory changes without changing checkout path or membership', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const moved = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const { ctx } = await mount(root, adapter, {
      prepare: async (prepareCtx) => {
        provideSessionController(prepareCtx, { requireSessionId: true })
      },
    })
    try {
      const checkout = await createCheckoutFixture(ctx, { path: cwd, title: 'shared' })
      const draft = await ctx.agentHub.beginDraftSession({
        kind: 'existing-checkout',
        checkoutId: checkout.id,
      })
      const sessionId = draft.sessionId
      const native = ctx.agents.get(brandString<SessionId>(sessionId))
      if (native === undefined) throw new Error('missing native session')
      native.followup(userMessage('commit native draft'))
      await native.whenIdle()
      await waitFor(() => hubTableRecords(root, 'sessions').has(sessionId), 'native draft commit')
      expect(
        await ctx.waterfall(
          'working-directory/access',
          {
            agent: native,
            path: moved,
            signal: new AbortController().signal,
          },
          allowedNext,
        ),
      ).toBe('allowed')
      native.session.append('workspace-root/change', { cwd: moved })
      await nextTick()
      const summary = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'shared checkout',
        target: { kind: 'checkout', checkoutId: checkout.id },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      expect(
        await ctx.waterfall(
          'working-directory/access',
          {
            agent: native,
            path: cwd,
            signal: new AbortController().signal,
          },
          allowedNext,
        ),
      ).toBe('allowed')
      native.session.append('workspace-root/change', { cwd })
      await nextTick()
      const after = await ctx.agentHub.describe()
      expect(after.checkouts).toHaveLength(1)
      expect(after.checkouts[0]).toMatchObject({ id: checkout.id, path: cwd })
      expect(after.checkouts[0]?.sessionIds.toSorted()).toEqual(
        [checkout.firstSessionId, sessionId, summary.sessionId].toSorted(),
      )
      expect(
        await ctx.waterfall(
          'working-directory/access',
          {
            agent: liveAgent(ctx, summary.sessionId),
            path: moved,
            signal: new AbortController().signal,
          },
          allowedNext,
        ),
      ).toBe('allowed')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('replays workspace-root changes and prefers the live workingDirectory projection', () => {
    const events = [workspaceChange('/first', 0), workspaceChange('/moved', 1)]
    const session = liveSessionView('/base', events)
    const projected = { get: () => '/projected' }
    expect(replaySessionDirectory('/base', [])).toBe('/base')
    expect(replaySessionDirectory(undefined, [])).toBeUndefined()
    expect(sessionDirectoryFrom(projected, { cwd: '/base' }, events, session)).toBe('/projected')
    expect(sessionDirectoryFrom(undefined, { cwd: '/base' }, events, session)).toBe('/moved')
    expect(sessionDirectoryFrom(undefined, {}, events)).toBeUndefined()
    expect(liveSessionDirectory(projected, session, '/fallback')).toBe('/projected')
    expect(liveSessionDirectory(undefined, session, '/fallback')).toBe('/moved')
    expect(liveSessionDirectory(undefined, liveSessionView(undefined, []), '/fallback')).toBe(
      '/fallback',
    )
    expect(liveSessionDirectory(undefined, liveSessionView(undefined, []))).toBeNull()
  })

  it('updates DSH working directory when a harness reports a cwd change', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const moved = await workspaceDir()
    const setCalls: string[] = []
    const adapter = new FakeAdapter()
    const { ctx } = await mount(root, adapter, {
      prepare: async (prepareCtx) => {
        provideWorkingDirectory(prepareCtx, {
          fallback: cwd,
          setCalls,
          appendChange: true,
          injectNotice: true,
        })
      },
    })
    try {
      const summary = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'hello',
        target: { kind: 'new-checkout', cwd },
      })
      const session = adapter.sessions[0]
      if (session === undefined) throw new Error('missing fake session')
      session.push({ type: 'cwd', cwd: moved })
      await waitFor(() => setCalls.length === 1, 'reported cwd update')
      expect(setCalls).toEqual([moved])
      const events = await storedEvents(ctx, summary.sessionId)
      expect(
        events.some((event) => event.type === 'workspace-root/change' && event.data.cwd === moved),
      ).toBe(true)
      expect(
        events.some(
          (event) =>
            event.type === 'user/message' && event.data.source.kind === 'working-directory',
        ),
      ).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('publishes an automatic cwd checkout only after open succeeds', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    const originalOpen = adapter.openSession.bind(adapter)
    const openStarted = Promise.withResolvers<void>()
    const openGate = Promise.withResolvers<void>()
    let holdOpen = true
    adapter.openSession = async (launch) => {
      if (holdOpen) {
        holdOpen = false
        openStarted.resolve()
        await openGate.promise
      }
      return await originalOpen(launch)
    }
    const { ctx } = await mount(root, adapter)
    try {
      const started = ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd },
      })
      await openStarted.promise
      expect(ctx.agentHub.listCheckouts()).toEqual([])
      expect(hubTableRecords(root, 'checkouts').size).toBe(0)
      expect(hubTableRecords(root, 'sessions').size).toBe(0)
      openGate.resolve()
      const summary = await started
      const checkout = ctx.agentHub.listCheckouts()[0]
      expect(checkout).toMatchObject({
        id: summary.checkoutId,
        path: await realpath(cwd),
        kind: 'local',
      })
      expect((await ctx.agentHub.describe()).checkouts[0]?.sessionIds).toEqual([summary.sessionId])
      expect(hubTableRecords(root, 'sessions').get(summary.sessionId)).toMatchObject({
        checkout_id: summary.checkoutId,
        adapter_id: 'fake',
      })
    } finally {
      await ctx.fiber.dispose()
    }
    const failRoot = await workspaceDir()
    const failCwd = await workspaceDir()
    const failing = new FakeAdapter()
    failing.openSession = async () => {
      throw new Error('open failed before publish')
    }
    await withCtx(await mount(failRoot, failing), async (failCtx) => {
      await expect(
        failCtx.agentHub.startAgent({
          message: 'start',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: failCwd },
        }),
      ).rejects.toThrow(/open failed before publish/)
      expect(failCtx.agentHub.listCheckouts()).toEqual([])
      expect(hubTableRecords(failRoot, 'checkouts').size).toBe(0)
      expect(hubTableRecords(failRoot, 'sessions').size).toBe(0)
    })
  })

  it('archives a persisted Session when Agent creation fails', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const workspaceRegistry = testWorkspaceRegistry()
    const adapter = new FakeAdapter()
    adapter.openSession = async () => {
      throw new Error('native open failed')
    }
    await withCtx(await mount(root, adapter, { workspaceRegistry }), async (ctx) => {
      await expect(
        ctx.agentHub.startAgent({
          runtime: { kind: 'adapter', adapterId: 'fake' },
          message: 'hello',
          target: { kind: 'new-checkout', cwd },
        }),
      ).rejects.toThrow(/native open failed/)
      expect(workspaceRegistry.archived.size).toBe(1)
      const archived = [...workspaceRegistry.archived]
      expect(String(archived[0])).toMatch(/^hub-fake-/)
      expect(await ctx.sessionPersistence.stat(archived[0]!)).toBeDefined()
      expect(ctx.agentHub.listCheckouts()).toEqual([])
      expect((await ctx.agentHub.describe()).checkouts).toEqual([])
      expect(hubTableRecords(root, 'sessions').size).toBe(0)
      expect(hubTableRecords(root, 'session_adapter_configs').size).toBe(0)
      expect(hubTableRecords(root, 'session_adapter_resume_handles').size).toBe(0)
    })
  })

  it('begins a native draft session in a checkout through the host action without committing membership', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const connection = new FakeConnection()
    const requests: { sessionId: string; workspaceId?: string }[] = []
    const attached: string[] = []
    let fail = false
    const handles: import('@deepseek-ai/dsh-agent').AgentHandle[] = []
    const workspaceRegistry = testWorkspaceRegistry({
      workspaces: [
        {
          id: 'workspace-cwd',
          path: cwd,
          title: 'Workspace cwd',
          onAttach: (sessionId) => {
            attached.push(String(sessionId))
          },
        },
      ],
      onAttachCreated: (sessionId) => {
        attached.push(String(sessionId))
      },
    })
    const { ctx } = await mount(root, undefined, {
      connection,
      workspaceRegistry,
      prepare: async (prepareCtx) => {
        provideSessionController(prepareCtx, {
          handles,
          requests,
          requireSessionId: true,
          createError: () => (fail ? 'native session create failed' : undefined),
        })
      },
    })
    try {
      const checkout = await createCheckoutFixture(ctx, { path: cwd, title: 'work' })
      const route = connection.routes.get(HUB_ACTION_PATH)
      if (route === undefined) throw new Error('missing Agent Hub action route')
      const action = () =>
        route.fetch(
          new Request('http://localhost' + HUB_ACTION_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              type: 'beginDraftSession',
              target: { kind: 'existing-checkout', checkoutId: checkout.id },
            }),
          }),
        )
      const response = await action()
      expect(response.status).toBe(200)
      const created = hubCheckoutSessionCreatedSchema.parse(await response.json())
      expect(created.sessionId).toMatch(/^session-/)
      expect(requests).toEqual([{ sessionId: created.sessionId, workspaceId: 'workspace-cwd' }])
      expect(attached).toEqual([checkout.firstSessionId, created.sessionId])
      expect(ctx.agents.get(brandString<SessionId>(created.sessionId))?.session.header.cwd).toBe(
        cwd,
      )
      const state = await ctx.agentHub.describe()
      expect(state.checkouts).toHaveLength(1)
      expect(state.checkouts[0]?.sessionIds).toEqual([checkout.firstSessionId])
      expect(state.drafts).toEqual([
        {
          sessionId: created.sessionId,
          runtime: { kind: 'dsh' },
          target: { kind: 'existing-checkout', checkoutId: checkout.id },
          config: null,
        },
      ])
      expect(hubTableRecords(root, 'sessions').has(created.sessionId)).toBe(false)
      expect(hubTableRecords(root, 'sessions').size).toBe(1)

      const reused = await action()
      expect(reused.status).toBe(200)
      expect(hubCheckoutSessionCreatedSchema.parse(await reused.json()).sessionId).toBe(
        created.sessionId,
      )
      expect(requests.at(-1)).toEqual({
        sessionId: created.sessionId,
        workspaceId: 'workspace-cwd',
      })
      expect(handles).toHaveLength(1)
      expect((await ctx.agentHub.describe()).drafts).toHaveLength(1)

      const freshCwd = await workspaceDir()
      const freshFailure = await createCheckoutFixture(ctx, { path: freshCwd, title: 'fresh' })
      fail = true
      const failed = await route.fetch(
        new Request('http://localhost' + HUB_ACTION_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'beginDraftSession',
            target: { kind: 'existing-checkout', checkoutId: freshFailure.id },
          }),
        }),
      )
      expect(failed.status).toBe(500)
      expect(await failed.json()).toMatchObject({
        error: expect.stringMatching(/native session create failed/),
      })
      const after = await ctx.agentHub.describe()
      expect(after.checkouts).toHaveLength(2)
      expect(after.checkouts.find((item) => item.id === freshFailure.id)?.sessionIds).toEqual([
        freshFailure.firstSessionId,
      ])
      expect(after.checkouts.find((item) => item.id === checkout.id)?.sessionIds).toEqual([
        checkout.firstSessionId,
      ])
      expect(after.drafts).toHaveLength(1)
    } finally {
      for (const handle of handles) await handle.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('restores a checkout workspace before creating a draft placeholder', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const checkoutPath = join(project, 'checkout')
    await mkdir(checkoutPath, { recursive: true })
    const workspaceRegistry = testWorkspaceRegistry({
      workspaces: [{ id: 'workspace-project', path: project, title: 'Project' }],
      createId: (path) => 'workspace-created-' + path.slice(-1),
    })
    const { ctx } = await mount(root, undefined, { workspaceRegistry })
    try {
      const checkout = await createCheckoutFixture(ctx, {
        path: checkoutPath,
        workspaceId: 'workspace-project',
      })
      workspaceRegistry.workspaces.splice(0, workspaceRegistry.workspaces.length)
      const draft = await ctx.agentHub.beginDraftSession({
        kind: 'existing-checkout',
        checkoutId: checkout.id,
      })
      expect(draft.sessionId).toMatch(/^session-/)
      expect(
        ctx.agentHub.listCheckouts().find((record) => record.id === checkout.id)?.workspaceId,
      ).toBe('workspace-created-' + checkoutPath.slice(-1))
      expect((await ctx.agentHub.describe()).drafts).toEqual([
        expect.objectContaining({
          sessionId: draft.sessionId,
          target: { kind: 'existing-checkout', checkoutId: checkout.id },
        }),
      ])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('migrates a v7 database to v8 by filling firstSessionId and preserving revert points', async () => {
    const root = await workspaceDir()
    const dbPath = join(root, 'agent-hub.sqlite')
    const sessionId = 'hub-fake-old'
    const messageId = 'message-1'
    const key = String(sessionId.length) + ':' + sessionId + messageId
    const point = { sessionId, messageId, restoreToken: 'native-token' }
    const seed = new DatabaseSync(dbPath)
    try {
      seed.exec(`
        PRAGMA user_version = 1;
        CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT;
        CREATE TABLE unit_globals (unit TEXT PRIMARY KEY REFERENCES units(name), value TEXT NOT NULL) STRICT;
        CREATE TABLE u_agent_hub_checkouts (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        CREATE TABLE u_agent_hub_sessions (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        CREATE TABLE u_agent_hub_session_revert_points (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      `)
      seed.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run('agent_hub', 7)
      seed.prepare('INSERT INTO u_agent_hub_checkouts (key, value) VALUES (?, ?)').run(
        'legacy-checkout',
        JSON.stringify({
          id: 'legacy-checkout',
          workspaceId: 'workspace-project',
          path: '/legacy/project',
          kind: 'local',
          archived: false,
          createdAt: 1,
          title: 'Legacy checkout',
        }),
      )
      const insertSession = seed.prepare(
        'INSERT INTO u_agent_hub_sessions (key, value) VALUES (?, ?)',
      )
      insertSession.run(
        'older-session',
        JSON.stringify({
          checkout_id: 'legacy-checkout',
          created_at: 5,
          adapter_type: 'fake',
          adapter_id: 'fake-a',
          origin: { kind: 'new' },
        }),
      )
      insertSession.run(
        sessionId,
        JSON.stringify({
          checkout_id: 'legacy-checkout',
          created_at: 2,
          adapter_type: 'fake',
          adapter_id: 'fake-a',
          origin: { kind: 'new' },
        }),
      )
      seed
        .prepare('INSERT INTO u_agent_hub_session_revert_points (key, value) VALUES (?, ?)')
        .run(key, JSON.stringify(point))
    } finally {
      seed.close()
    }
    const mounted = await mount(root)
    try {
      expect(mounted.ctx.agentHub.listCheckouts()).toContainEqual(
        expect.objectContaining({
          id: 'legacy-checkout',
          firstSessionId: sessionId,
        }),
      )
    } finally {
      await mounted.ctx.fiber.dispose()
    }
    const verify = new DatabaseSync(dbPath)
    try {
      const unit = verify.prepare('SELECT version FROM units WHERE name = ?').get('agent_hub') as
        { version?: unknown } | undefined
      expect(unit?.version).toBe(8)
      const row = verify
        .prepare('SELECT value FROM u_agent_hub_session_revert_points WHERE key = ?')
        .get(key) as { value?: unknown } | undefined
      expect(JSON.parse(String(row?.value))).toEqual(point)
      const migration = verify
        .prepare('SELECT value FROM u_agent_hub_migrations WHERE key = ?')
        .get('v8-checkout-first-session') as { value?: unknown } | undefined
      expect(typeof migration?.value).toBe('string')
    } finally {
      verify.close()
    }
    const second = await mount(root)
    try {
      expect(second.ctx.agentHub.listCheckouts()).toHaveLength(1)
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('exposes checkout session membership through service and HTTP state schemas', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const connection = new FakeConnection()
    await withCtx(await mount(root, adapter, { connection }), async (ctx) => {
      const summary = await ctx.agentHub.startAgent({
        message: 'state',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      const extra = await createCheckoutFixture(ctx, {
        path: await workspaceDir(),
        title: 'fixture',
      })
      const serviceState = hubStateSchema.parse(await ctx.agentHub.describe())
      expect(
        serviceState.checkouts.find((checkout) => checkout.id === summary.checkoutId)?.sessionIds,
      ).toEqual([summary.sessionId])
      expect(
        serviceState.checkouts.find((checkout) => checkout.id === extra.id)?.sessionIds,
      ).toEqual([extra.firstSessionId])
      const route = connection.routes.get(HUB_STATE_PATH)
      if (route === undefined) throw new Error('missing Agent Hub state route')
      const response = await route.fetch(
        new Request('http://localhost' + HUB_STATE_PATH, { method: 'GET' }),
      )
      expect(response.status).toBe(200)
      const httpState = hubStateSchema.parse(await response.json())
      expect(
        httpState.checkouts.find((checkout) => checkout.id === summary.checkoutId)?.sessionIds,
      ).toEqual([summary.sessionId])
      expect(httpState.checkouts.find((checkout) => checkout.id === extra.id)?.sessionIds).toEqual([
        extra.firstSessionId,
      ])

      const actionRoute = connection.routes.get(HUB_ACTION_PATH)
      if (actionRoute === undefined) throw new Error('missing Agent Hub action route')
      const renameResponse = await actionRoute.fetch(
        new Request('http://localhost' + HUB_ACTION_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'renameCheckout',
            id: extra.id,
            title: '  Renamed checkout  ',
          }),
        }),
      )
      expect(renameResponse.status).toBe(200)
      expect(await renameResponse.json()).toMatchObject({
        id: extra.id,
        title: '  Renamed checkout  ',
      })
      expect(
        (await ctx.agentHub.describe()).checkouts.find((checkout) => checkout.id === extra.id)
          ?.title,
      ).toBe('  Renamed checkout  ')
      const emptyRename = await actionRoute.fetch(
        new Request('http://localhost' + HUB_ACTION_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'renameCheckout', id: extra.id, title: '' }),
        }),
      )
      expect(emptyRename.status).toBe(200)
      expect(await emptyRename.json()).toMatchObject({ id: extra.id, title: null })
      expect(
        (await ctx.agentHub.describe()).checkouts.find((checkout) => checkout.id === extra.id)
          ?.title,
      ).toBeNull()
      const followRename = await actionRoute.fetch(
        new Request('http://localhost' + HUB_ACTION_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'renameCheckout', id: extra.id, title: null }),
        }),
      )
      expect(followRename.status).toBe(200)
      expect(await followRename.json()).toMatchObject({ id: extra.id, title: null })
      expect(
        (await ctx.agentHub.describe()).checkouts.find((checkout) => checkout.id === extra.id)
          ?.title,
      ).toBeNull()
    })
  })

  it('streams hub state change events over the SSE route', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const connection = new FakeConnection()
    await withCtx(await mount(root, undefined, { connection }), async (ctx) => {
      const route = connection.routes.get(HUB_EVENTS_PATH)
      if (route === undefined) throw new Error('missing Agent Hub events route')
      const controller = new AbortController()
      const response = await route.fetch(
        new Request('http://localhost' + HUB_EVENTS_PATH, {
          method: 'GET',
          signal: controller.signal,
        }),
      )
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/event-stream')
      const reader = response.body?.getReader()
      if (reader === undefined) throw new Error('missing event stream body')
      const decoder = new TextDecoder()
      const initial = await reader.read()
      expect(decoder.decode(initial.value)).toContain('retry: 1000')
      await createCheckoutFixture(ctx, { path: cwd })
      const changed = await reader.read()
      expect(decoder.decode(changed.value)).toContain('event: changed')
      ctx.emit('agent-hub/agents-changed', 'hub-fake-sse')
      let payload = ''
      while (!payload.includes('event: session-changed')) {
        const chunk = await reader.read()
        if (chunk.done) break
        payload += decoder.decode(chunk.value)
      }
      expect(payload).toContain('event: session-changed')
      expect(payload).toContain('"sessionId":"hub-fake-sse"')
      controller.abort()
      await reader.cancel()
    })
  })

  it('returns 404 for non-hub session state and 500 for internal session state failures', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const connection = new FakeConnection()
    const { ctx } = await mount(root, adapter, {
      connection,
      prepare: async (prepareCtx) => {
        provideSessionController(prepareCtx, { requireSessionId: true })
      },
    })
    try {
      const route = connection.routes.get(HUB_SESSION_PATH)
      if (route === undefined) throw new Error('missing Agent Hub session route')
      const state = (sessionId: string) =>
        route.fetch(
          new Request(
            'http://localhost' + HUB_SESSION_PATH + '?sessionId=' + encodeURIComponent(sessionId),
            { method: 'GET' },
          ),
        )
      expect((await state('missing-session')).status).toBe(404)
      const checkout = await createCheckoutFixture(ctx, { path: cwd })
      const nativeResponse = await state(checkout.firstSessionId)
      expect(nativeResponse.status).toBe(404)
      expect(await nativeResponse.json()).toMatchObject({
        error: expect.stringContaining('not an Agent Hub adapter session'),
      })
      const summary = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'checkout', checkoutId: checkout.id },
        message: 'state',
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      expect((await state(summary.sessionId)).status).toBe(200)
      adapter.describeConfigHook = () => {
        throw new Error('describe failed')
      }
      const failed = await state(summary.sessionId)
      expect(failed.status).toBe(500)
      expect(await failed.json()).toMatchObject({
        error: expect.stringContaining('describe failed'),
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('stores nullable checkout titles and only changes them through rename', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const checkout = await createCheckoutFixture(ctx, { path: cwd })
      expect(checkout.title).toBeNull()
      expect((await createCheckoutFixture(ctx, { path: cwd, title: '' })).title).toBeNull()
      expect((await createCheckoutFixture(ctx, { path: cwd, title: '   ' })).title).toBeNull()
      expect((await createCheckoutFixture(ctx, { path: cwd, title: '  Spaced  ' })).title).toBe(
        '  Spaced  ',
      )
      const summary = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'checkout', checkoutId: checkout.id },
        message: 'hello',
      })
      const agent = liveAgent(ctx, summary.sessionId)
      await agent.whenIdle()
      agent.session.append('session/title', {
        title: 'First title',
        messageSeqs: [],
        source: { kind: 'user' },
      })
      await nextTick()
      expect(
        ctx.agentHub.listCheckouts().find((record) => record.id === checkout.id),
      ).toMatchObject({ title: null })
      await ctx.agentHub.renameCheckout(checkout.id, '')
      expect(
        ctx.agentHub.listCheckouts().find((record) => record.id === checkout.id)?.title,
      ).toBeNull()
      await ctx.agentHub.renameCheckout(checkout.id, 'Manual title')
      agent.session.append('session/title', {
        title: 'Second title',
        messageSeqs: [],
        source: { kind: 'user' },
      })
      await nextTick()
      expect(
        ctx.agentHub.listCheckouts().find((record) => record.id === checkout.id),
      ).toMatchObject({ title: 'Manual title' })
      await ctx.agentHub.renameCheckout(checkout.id, null)
      expect(
        ctx.agentHub.listCheckouts().find((record) => record.id === checkout.id)?.title,
      ).toBeNull()
    })
  })

  it('normalizes legacy empty checkout titles when reopening SQLite storage', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const first = await mount(root, adapter)
    let checkoutId = ''
    try {
      const checkout = await createCheckoutFixture(first.ctx, { path: cwd })
      checkoutId = checkout.id
      const db = new DatabaseSync(join(root, 'agent-hub.sqlite'))
      try {
        const row = db
          .prepare('SELECT value FROM u_agent_hub_checkouts WHERE key = ?')
          .get(checkoutId)
        const value = row?.['value']
        if (typeof value !== 'string') throw new Error('missing stored checkout row')
        const record: unknown = JSON.parse(value)
        if (typeof record !== 'object' || record === null)
          throw new Error('invalid stored checkout row')
        db.prepare('UPDATE u_agent_hub_checkouts SET value = ? WHERE key = ?').run(
          JSON.stringify({ ...record, title: '' }),
          checkoutId,
        )
      } finally {
        db.close()
      }
    } finally {
      await first.ctx.fiber.dispose()
    }
    const second = await mount(root, new FakeAdapter())
    try {
      expect(
        second.ctx.agentHub.listCheckouts().find((record) => record.id === checkoutId),
      ).toMatchObject({ title: null })
    } finally {
      await second.ctx.fiber.dispose()
    }
    const base = {
      id: 'checkout-1',
      workspaceId: 'workspace-1',
      path: cwd,
      kind: 'local' as const,
      archived: false,
      createdAt: 1,
    }
    expect(storedCheckoutRecordSchema.parse({ ...base, title: '' })).toEqual({
      ...base,
      title: null,
    })
    expect(storedCheckoutRecordSchema.parse({ ...base, title: '   ' })).toEqual({
      ...base,
      title: null,
    })
    expect(() =>
      storedCheckoutRecordSchema.parse({ ...base, title: 'Manual', branch: 'old' }),
    ).toThrow()
    expect(() => checkoutRecordSchema.parse({ ...base, title: '' })).toThrow()
  })

  it('binds nested checkout sessions to the project workspace and moves them into the checkout', async () => {
    const root = await workspaceDir()
    const workspacePath = join(root, 'project')
    const nested = join(workspacePath, 'nested')
    await mkdir(nested, { recursive: true })
    const rootAttached: string[] = []
    const nestedAttached: string[] = []
    const requests: { sessionId: string; workspaceId?: string; cwd?: string }[] = []
    const cwdBySession = new Map<string, string>()
    const setCalls: string[] = []
    const workspaceRegistry = testWorkspaceRegistry({
      workspaces: [
        {
          id: 'workspace-project',
          path: workspacePath,
          title: 'Project',
          onAttach: (sessionId) => {
            rootAttached.push(String(sessionId))
          },
        },
      ],
      createId: () => 'workspace-nested',
      onAttachCreated: (sessionId) => {
        nestedAttached.push(String(sessionId))
      },
    })
    const handles: import('@deepseek-ai/dsh-agent').AgentHandle[] = []
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const { ctx } = await mount(root, adapter, {
      workspaceRegistry,
      prepare: async (prepareCtx) => {
        provideSessionController(prepareCtx, {
          handles,
          requests,
          cwdBySession,
          requireSessionId: true,
          workspacePaths: { 'workspace-project': workspacePath },
          createId: (request) => request.sessionId ?? brandString<SessionId>('unused'),
        })
        provideWorkingDirectory(prepareCtx, {
          fallback: workspacePath,
          cwdBySession,
          setCalls,
          appendChange: true,
        })
      },
    })
    try {
      const checkout = await createCheckoutFixture(ctx, {
        path: nested,
        workspaceId: 'workspace-project',
        kind: 'worktree',
      })
      expect(checkout.workspaceId).toBe('workspace-project')
      const hubSummary = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'checkout', checkoutId: checkout.id },
        message: 'hello',
      })
      await liveAgent(ctx, hubSummary.sessionId).whenIdle()
      expect(workspaceRegistry.createdPaths).toEqual([])
      expect(nestedAttached).toEqual([])
      expect(rootAttached).toEqual([checkout.firstSessionId, hubSummary.sessionId])
      const hubSession = liveAgent(ctx, hubSummary.sessionId).session
      expect(hubSession.header.cwd).toBe(workspacePath)
      expect(
        hubSession
          .snapshotEvents()
          .some((event) => event.type === 'workspace-root/change' && event.data.cwd === nested),
      ).toBe(true)
      expect(adapter.launches[0]?.cwd).toBe(nested)
      expect(hubSummary.cwd).toBe(nested)

      const nativeDraft = await ctx.agentHub.beginDraftSession({
        kind: 'existing-checkout',
        checkoutId: checkout.id,
      })
      // 草稿会话在首条消息前不提交成员。
      expect(
        (await ctx.agentHub.describe()).checkouts.find((record) => record.id === checkout.id)
          ?.sessionIds,
      ).not.toContain(nativeDraft.sessionId)
      const nativeAgent = ctx.agents.get(brandString<SessionId>(nativeDraft.sessionId))
      if (nativeAgent === undefined) throw new Error('missing native draft')
      nativeAgent.followup(userMessage('commit draft'))
      await nativeAgent.whenIdle()
      await waitFor(
        () => hubTableRecords(root, 'sessions').has(nativeDraft.sessionId),
        'native draft commit',
      )
      const native = { sessionId: nativeDraft.sessionId }
      expect(requests.at(-1)).toMatchObject({
        sessionId: native.sessionId,
        workspaceId: 'workspace-project',
      })
      expect(requests.at(-1)?.cwd).toBeUndefined()
      expect(workspaceRegistry.createdPaths).toEqual([])
      expect(nestedAttached).toEqual([])
      expect(rootAttached).toEqual([
        checkout.firstSessionId,
        hubSummary.sessionId,
        native.sessionId,
      ])
      expect(setCalls.at(-1)).toBe(nested)
      const nativeSession = ctx.agents.get(brandString<SessionId>(native.sessionId))?.session
      expect(nativeSession?.header.cwd).toBe(workspacePath)
      expect(
        nativeSession
          ?.snapshotEvents()
          .some((event) => event.type === 'workspace-root/change' && event.data.cwd === nested),
      ).toBe(true)
      const members = (await ctx.agentHub.describe()).checkouts.find(
        (record) => record.id === checkout.id,
      )?.sessionIds
      expect(members).toEqual(expect.arrayContaining([hubSummary.sessionId, native.sessionId]))
    } finally {
      for (const handle of handles) await handle.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('turns a new-checkout draft session into a checkout after its first turn starts', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const handleRef: { current?: import('@deepseek-ai/dsh-agent').AgentHandle } = {}
    const attached: string[] = []
    let controller: ReturnType<typeof provideSessionController> | undefined
    const workspaceRegistry = testWorkspaceRegistry({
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
    })
    const { ctx } = await mount(root, undefined, {
      workspaceRegistry,
      prepare: async (prepareCtx) => {
        controller = provideSessionController(prepareCtx, {
          onHandle: (handle) => {
            handleRef.current = handle
          },
          workspacePaths: { 'workspace-project': project },
        })
      },
    })
    try {
      const pending = await ctx.agentHub.beginDraftSession({
        kind: 'new-checkout',
        workspaceId: 'workspace-project',
      })
      const state = await ctx.agentHub.describe()
      expect(state.drafts).toEqual([
        {
          sessionId: pending.sessionId,
          runtime: { kind: 'dsh' },
          target: { kind: 'new-checkout', workspaceId: 'workspace-project', checkoutTitle: null },
          config: null,
        },
      ])
      await ctx.agentHub.setDraftCheckoutTitle(pending.sessionId, 'My checkout')
      const handle = handleRef.current
      if (handle === undefined) throw new Error('missing native handle')
      if (controller?.prompt === undefined) throw new Error('missing prompt bridge')
      const accepted = await controller.prompt(
        {
          requestId: 'native-draft-prompt',
          sessionId: brandString<SessionId>(pending.sessionId),
          mode: 'queue',
          content: [{ type: 'text', text: 'first message' }],
        },
        new AbortController().signal,
      )
      expect(accepted).toEqual({ accepted: true })
      await handle.agent.whenIdle()
      await waitFor(() => ctx.agentHub.listCheckouts().length === 1, 'pending checkout promotion')
      const checkout = ctx.agentHub.listCheckouts()[0]
      expect(checkout).toMatchObject({
        path: project,
        workspaceId: 'workspace-project',
        kind: 'local',
        title: 'My checkout',
      })
      expect((await ctx.agentHub.describe()).checkouts[0]?.sessionIds).toEqual([pending.sessionId])
      expect((await ctx.agentHub.describe()).drafts).toEqual([])
      expect(attached).toContain(pending.sessionId)
      const events = await storedEvents(ctx, pending.sessionId)
      expect(pluginRecords(events, 'plugin:agent-hub/pending-checkout')).toEqual([])
    } finally {
      await handleRef.current?.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('archives a checkout without archiving or moving its blank workspace placeholder', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const firstPath = join(project, 'first-checkout')
    const secondPath = join(project, 'second-checkout')
    await mkdir(firstPath, { recursive: true })
    await mkdir(secondPath, { recursive: true })
    const workspaceRegistry = testWorkspaceRegistry({
      workspaces: [{ id: 'workspace-project', path: project, title: 'Project' }],
    })
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const { ctx } = await mount(root, adapter, { workspaceRegistry })
    try {
      const started = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: firstPath },
        message: 'start',
      })
      await liveAgent(ctx, started.sessionId).whenIdle()
      const second = await createCheckoutFixture(ctx, {
        path: secondPath,
        workspaceId: 'workspace-project',
      })
      const draft = await ctx.agentHub.beginDraftSession({
        kind: 'existing-checkout',
        checkoutId: started.checkoutId,
      })
      expect(workspaceRegistry.archived.has(brandString<SessionId>(draft.sessionId))).toBe(false)
      await ctx.agentHub.setCheckoutArchived(started.checkoutId, true)
      expect(workspaceRegistry.archived.has(brandString<SessionId>(draft.sessionId))).toBe(false)
      const events = await storedEvents(ctx, draft.sessionId)
      expect(events.some((event) => event.type === 'workspace-root/change')).toBe(false)
      const reused = await ctx.agentHub.beginDraftSession({
        kind: 'existing-checkout',
        checkoutId: second.id,
      })
      expect(reused.sessionId).toBe(draft.sessionId)
      expect((await ctx.agentHub.describe()).drafts).toEqual([
        expect.objectContaining({
          sessionId: draft.sessionId,
          target: { kind: 'existing-checkout', checkoutId: second.id },
        }),
      ])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps a draft placeholder intact when checkout archive fails', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const firstPath = join(project, 'first-checkout')
    await mkdir(firstPath, { recursive: true })
    let failingSession: string | undefined
    const workspaceRegistry = testWorkspaceRegistry({
      workspaces: [{ id: 'workspace-project', path: project, title: 'Project' }],
      archiveError: (id) =>
        String(id) === failingSession ? new Error('archive failed') : undefined,
    })
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const { ctx } = await mount(root, adapter, { workspaceRegistry })
    try {
      const started = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: firstPath },
        message: 'start',
      })
      await liveAgent(ctx, started.sessionId).whenIdle()
      failingSession = started.sessionId
      const draft = await ctx.agentHub.beginDraftSession({
        kind: 'existing-checkout',
        checkoutId: started.checkoutId,
      })
      await expect(ctx.agentHub.setCheckoutArchived(started.checkoutId, true)).rejects.toThrow(
        /archive failed/,
      )
      expect((await ctx.agentHub.describe()).drafts).toEqual([
        expect.objectContaining({
          sessionId: draft.sessionId,
          target: { kind: 'existing-checkout', checkoutId: started.checkoutId },
        }),
      ])
      expect(workspaceRegistry.archived.has(brandString<SessionId>(draft.sessionId))).toBe(false)
      const events = await storedEvents(ctx, draft.sessionId)
      expect(events.some((event) => event.type === 'workspace-root/change')).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('archives checkout members without archiving a blank draft placeholder', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const workspaceRegistry = testWorkspaceRegistry()
    const { ctx } = await mount(root, adapter, { workspaceRegistry })
    try {
      const started = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd },
        message: 'start',
      })
      await liveAgent(ctx, started.sessionId).whenIdle()
      const draft = await ctx.agentHub.beginDraftSession({
        kind: 'existing-checkout',
        checkoutId: started.checkoutId,
      })
      await ctx.agentHub.setCheckoutArchived(started.checkoutId, true)
      expect(workspaceRegistry.archiveCalls.map((call) => call.id)).toEqual([started.sessionId])
      expect(workspaceRegistry.archived.has(brandString<SessionId>(draft.sessionId))).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps non-blank drafts and their queued messages when their target checkout is archived', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const workspaceRegistry = testWorkspaceRegistry()
    const { ctx } = await mount(root, undefined, { workspaceRegistry })
    try {
      const checkout = await createCheckoutFixture(ctx, { path: cwd })
      const draft = await ctx.agentHub.beginDraftSession({
        kind: 'existing-checkout',
        checkoutId: checkout.id,
      })
      const agent = ctx.agents.get(brandString<SessionId>(draft.sessionId))
      if (agent === undefined) throw new Error('missing native draft')
      agent.inbox.append('next-turn', userMessage('keep queued input'))
      await ctx.agentHub.setCheckoutArchived(checkout.id, true)
      expect((await ctx.agentHub.describe()).drafts.map((entry) => entry.sessionId)).toEqual([
        draft.sessionId,
      ])
      expect(workspaceRegistry.archived.has(brandString<SessionId>(draft.sessionId))).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('serializes concurrent new-session drafts for the same target', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    const workspaceRegistry = testWorkspaceRegistry()
    const { ctx } = await mount(root, adapter, { workspaceRegistry })
    try {
      const checkout = await createCheckoutFixture(ctx, { path: cwd })
      const target = { kind: 'existing-checkout' as const, checkoutId: checkout.id }
      const [first, second] = await Promise.all([
        ctx.agentHub.beginDraftSession(target),
        ctx.agentHub.beginDraftSession(target),
      ])
      expect(first.sessionId).toBe(second.sessionId)
      expect(adapter.launches).toHaveLength(0)
      expect((await ctx.agentHub.describe()).drafts).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects draft registration and keeps the workspace placeholder when its checkout is archived during creation', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const workspaceRegistry = testWorkspaceRegistry()
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    let handle: import('@deepseek-ai/dsh-agent').AgentHandle | undefined
    const { ctx } = await mount(root, undefined, {
      workspaceRegistry,
      prepare: async (prepareCtx) => {
        const controller = provideSessionController(prepareCtx, {
          requireSessionId: true,
          onHandle: (created) => {
            handle = created
          },
        })
        const originalCreate = controller.create
        controller.create = async (request) => {
          entered.resolve()
          await gate.promise
          return await originalCreate(request)
        }
      },
    })
    try {
      const checkout = await createCheckoutFixture(ctx, { path: cwd })
      const starting = ctx.agentHub.beginDraftSession({
        kind: 'existing-checkout',
        checkoutId: checkout.id,
      })
      await entered.promise
      await ctx.agentHub.setCheckoutArchived(checkout.id, true)
      gate.resolve()
      await expect(starting).rejects.toThrow(/checkout is archived/)
      expect((await ctx.agentHub.describe()).drafts).toEqual([])
      if (handle === undefined) throw new Error('missing created shell')
      expect(workspaceRegistry.archived.has(handle.agent.session.header.id)).toBe(false)
      const reused = await ctx.agentHub.beginDraftSession({
        kind: 'new-checkout',
        workspaceId: checkout.workspaceId,
      })
      expect(reused.sessionId).toBe(String(handle.agent.session.header.id))
    } finally {
      gate.resolve()
      await ctx.fiber.dispose()
    }
  })

  it('applies the latest draft title when title updates race with first-turn commit', async () => {
    const root = await workspaceDir()
    const project = await workspaceDir()
    const handleRef: { current?: import('@deepseek-ai/dsh-agent').AgentHandle } = {}
    const workspaceRegistry = testWorkspaceRegistry({
      workspaces: [{ id: 'workspace-project', path: project, title: 'Project' }],
    })
    const { ctx } = await mount(root, undefined, {
      workspaceRegistry,
      prepare: async (prepareCtx) => {
        provideSessionController(prepareCtx, {
          workspacePaths: { 'workspace-project': project },
          onHandle: (handle) => {
            handleRef.current = handle
          },
        })
      },
    })
    try {
      const draft = await ctx.agentHub.beginDraftSession({
        kind: 'new-checkout',
        workspaceId: 'workspace-project',
      })
      const handle = handleRef.current
      if (handle === undefined) throw new Error('missing native handle')
      const entered = Promise.withResolvers<void>()
      const gate = Promise.withResolvers<void>()
      const originalRead = handle.agent.session.readEvents.bind(handle.agent.session)
      const spy = vi.spyOn(handle.agent.session, 'readEvents').mockImplementation(async () => {
        entered.resolve()
        await gate.promise
        return await originalRead()
      })
      try {
        await ctx.agentHub.setDraftCheckoutTitle(draft.sessionId, 'early')
        handle.agent.followup(userMessage('first message'))
        await entered.promise
        const lateTitle = ctx.agentHub.setDraftCheckoutTitle(draft.sessionId, 'late')
        gate.resolve()
        await lateTitle
        await handle.agent.whenIdle()
        await waitFor(() => ctx.agentHub.listCheckouts().length === 1, 'checkout title commit')
        expect(ctx.agentHub.listCheckouts()[0]?.title).toBe('late')
      } finally {
        spy.mockRestore()
        gate.resolve()
      }
    } finally {
      await handleRef.current?.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('removes a draft record when its placeholder session is archived directly', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const workspaceRegistry = testWorkspaceRegistry()
    const { ctx } = await mount(root, undefined, { workspaceRegistry })
    try {
      const checkout = await createCheckoutFixture(ctx, { path: cwd })
      const draft = await ctx.agentHub.beginDraftSession({
        kind: 'existing-checkout',
        checkoutId: checkout.id,
      })
      const sessionId = brandString<SessionId>(draft.sessionId)
      await ctx.parallel('workspace/session-archived', { sessionId })
      expect((await ctx.agentHub.describe()).drafts).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('archives the first session through checkout semantics and orders it last', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const workspaceRegistry = testWorkspaceRegistry()
    await withCtx(await mount(root, adapter, { workspaceRegistry }), async (ctx) => {
      const first = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd },
        message: 'one',
      })
      const checkout = ctx.agentHub
        .listCheckouts()
        .find((record) => record.id === first.checkoutId)!
      const second = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'checkout', checkoutId: checkout.id },
        message: 'two',
      })
      await liveAgent(ctx, first.sessionId).whenIdle()
      await liveAgent(ctx, second.sessionId).whenIdle()
      await ctx.workspaceRegistry.archiveSession(brandString<SessionId>(first.sessionId), {
        stopActivity: true,
      })
      await waitFor(() => workspaceRegistry.archiveCalls.length === 2, 'cascaded archive')
      expect(workspaceRegistry.archiveCalls.map((call) => call.id)).toEqual([
        second.sessionId,
        first.sessionId,
      ])
      expect(
        ctx.agentHub.listCheckouts().find((record) => record.id === checkout.id)?.archived,
      ).toBe(true)
      expect([...workspaceRegistry.archived].map(String).toSorted()).toEqual(
        [first.sessionId, second.sessionId].toSorted(),
      )
    })
  })

  it('keeps checkout archived when unarchiving cannot reach the workspace registry', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const workspaceRegistry = testWorkspaceRegistry()
    await withCtx(await mount(root, adapter, { workspaceRegistry }), async (ctx) => {
      const checkout = await createCheckoutFixture(ctx, { path: cwd })
      const first = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'checkout', checkoutId: checkout.id },
        message: 'one',
      })
      await liveAgent(ctx, first.sessionId).whenIdle()
      await ctx.agentHub.setCheckoutArchived(checkout.id, true)
      const original = ctx.get('workspaceRegistry')
      ctx.reflect.set('workspaceRegistry', undefined)
      try {
        await expect(ctx.agentHub.setCheckoutArchived(checkout.id, false)).rejects.toThrow(
          /workspace registry is unavailable/,
        )
        expect(
          ctx.agentHub.listCheckouts().find((record) => record.id === checkout.id)?.archived,
        ).toBe(true)
      } finally {
        ctx.reflect.set('workspaceRegistry', original)
      }
    })
  })

  it('does not reuse a blank session that already has queued input', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const checkout = await createCheckoutFixture(ctx, { path: cwd })
      const native = await ctx.agentHub.beginDraftSession({
        kind: 'existing-checkout',
        checkoutId: checkout.id,
      })
      const nativeAgent = ctx.agents.get(brandString<SessionId>(native.sessionId))
      if (nativeAgent === undefined) throw new Error('missing native blank')
      nativeAgent.inbox.append('next-turn', userMessage('queued native'))
      const nextNative = await ctx.agentHub.beginDraftSession({
        kind: 'existing-checkout',
        checkoutId: checkout.id,
      })
      expect(nextNative.sessionId).not.toBe(native.sessionId)

      const adapterBlank = await ctx.agentHub.beginDraftSession({
        kind: 'existing-checkout',
        checkoutId: checkout.id,
      })
      const hubAgent = liveAgent(ctx, adapterBlank.sessionId)
      hubAgent.inbox.append('next-turn', userMessage('queued adapter'))
      const nextAdapter = await ctx.agentHub.beginDraftSession({
        kind: 'existing-checkout',
        checkoutId: checkout.id,
      })
      expect(nextAdapter.sessionId).not.toBe(adapterBlank.sessionId)
    })
  })

  it('rejects committing a member when the target checkout was archived during handshake', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const originalOpen = adapter.openSession.bind(adapter)
    adapter.openSession = async (launch) => {
      entered.resolve()
      await gate.promise
      return await originalOpen(launch)
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const checkout = await createCheckoutFixture(ctx, { path: cwd })
      const starting = ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'checkout', checkoutId: checkout.id },
        message: 'late member',
      })
      await entered.promise
      await ctx.agentHub.setCheckoutArchived(checkout.id, true, { stopActivity: true })
      gate.resolve()
      await expect(starting).rejects.toThrow(/checkout is unavailable/)
      const members = (await ctx.agentHub.describe()).checkouts.find(
        (record) => record.id === checkout.id,
      )?.sessionIds
      expect(members).toEqual([checkout.firstSessionId])
    })
  })

  it('cleans empty checkouts, orphan archive batches and orphan session artifacts on startup', async () => {
    const root = await workspaceDir()
    const dbPath = join(root, 'agent-hub.sqlite')
    const seed = new DatabaseSync(dbPath)
    try {
      seed.exec(`
        PRAGMA user_version = 1;
        CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT;
        CREATE TABLE unit_globals (unit TEXT PRIMARY KEY REFERENCES units(name), value TEXT NOT NULL) STRICT;
        CREATE TABLE u_agent_hub_checkouts (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        CREATE TABLE u_agent_hub_sessions (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        CREATE TABLE u_agent_hub_checkout_archive_batches (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        CREATE TABLE u_agent_hub_session_adapter_configs (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        CREATE TABLE u_agent_hub_session_adapter_resume_handles (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        CREATE TABLE u_agent_hub_session_revert_points (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      `)
      seed.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run('agent_hub', 7)
      const checkout = (id: string, path: string) =>
        seed.prepare('INSERT INTO u_agent_hub_checkouts (key, value) VALUES (?, ?)').run(
          id,
          JSON.stringify({
            id,
            workspaceId: 'workspace-test',
            path,
            kind: 'local',
            archived: false,
            createdAt: 1,
            title: null,
          }),
        )
      checkout('empty-checkout', '/empty')
      checkout('valid-checkout', '/valid')
      seed.prepare('INSERT INTO u_agent_hub_sessions (key, value) VALUES (?, ?)').run(
        'session-valid',
        JSON.stringify({
          checkout_id: 'valid-checkout',
          created_at: 5,
          adapter_type: null,
          adapter_id: null,
          origin: null,
        }),
      )
      const batch = seed.prepare(
        'INSERT INTO u_agent_hub_checkout_archive_batches (key, value) VALUES (?, ?)',
      )
      batch.run('empty-checkout', JSON.stringify({ sessionIds: ['ghost'], archivedAt: 1 }))
      batch.run('missing-checkout', JSON.stringify({ sessionIds: ['ghost-2'], archivedAt: 1 }))
      batch.run('valid-checkout', JSON.stringify({ sessionIds: ['session-valid'], archivedAt: 1 }))
      seed
        .prepare('INSERT INTO u_agent_hub_session_adapter_configs (key, value) VALUES (?, ?)')
        .run(
          'session-valid',
          JSON.stringify({
            permission_mode: null,
            options_json: {},
          }),
        )
      seed
        .prepare(
          'INSERT INTO u_agent_hub_session_adapter_resume_handles (key, value) VALUES (?, ?)',
        )
        .run(
          'session-valid',
          JSON.stringify({
            adapter_resume_protocol_version: 1,
            data_json: { native: true },
          }),
        )
      seed
        .prepare('INSERT INTO u_agent_hub_session_adapter_configs (key, value) VALUES (?, ?)')
        .run(
          'orphan-session',
          JSON.stringify({
            permission_mode: null,
            options_json: {},
          }),
        )
      seed
        .prepare(
          'INSERT INTO u_agent_hub_session_adapter_resume_handles (key, value) VALUES (?, ?)',
        )
        .run(
          'orphan-session',
          JSON.stringify({
            adapter_resume_protocol_version: 1,
            data_json: { native: true },
          }),
        )
      seed.prepare('INSERT INTO u_agent_hub_session_revert_points (key, value) VALUES (?, ?)').run(
        '14:orphan-sessionm1',
        JSON.stringify({
          sessionId: 'orphan-session',
          messageId: 'm1',
          restoreToken: 'token',
        }),
      )
      seed.prepare('INSERT INTO u_agent_hub_session_revert_points (key, value) VALUES (?, ?)').run(
        '13:session-validm1',
        JSON.stringify({
          sessionId: 'session-valid',
          messageId: 'm1',
          restoreToken: 'token',
        }),
      )
    } finally {
      seed.close()
    }
    const mounted = await mount(root)
    try {
      expect(mounted.ctx.agentHub.listCheckouts().map((record) => record.id)).toEqual([
        'valid-checkout',
      ])
      expect(mounted.ctx.agentHub.listCheckouts()[0]?.firstSessionId).toBe('session-valid')
      expect([...hubTableRecords(root, 'checkout_archive_batches').keys()]).toEqual([
        'valid-checkout',
      ])
      expect([...hubTableRecords(root, 'session_adapter_configs').keys()]).toEqual([
        'session-valid',
      ])
      expect([...hubTableRecords(root, 'session_adapter_resume_handles').keys()]).toEqual([
        'session-valid',
      ])
      expect([...hubTableRecords(root, 'session_revert_points').keys()]).toEqual([
        '13:session-validm1',
      ])
    } finally {
      await mounted.ctx.fiber.dispose()
    }
  })

  it('cleans uncommitted adapter artifacts when creating a blank session in an existing checkout fails', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const workspaceRegistry = testWorkspaceRegistry()
    const adapter = new FakeAdapter()
    adapter.openSession = async () => {
      throw new Error('blank open failed')
    }
    await withCtx(await mount(root, adapter, { workspaceRegistry }), async (ctx) => {
      const checkout = await createCheckoutFixture(ctx, { path: cwd })
      const beforeMembers = (await ctx.agentHub.describe()).checkouts.find(
        (record) => record.id === checkout.id,
      )?.sessionIds
      await expect(
        ctx.agentHub.startBlankAgent({ checkoutId: checkout.id, adapterId: 'fake' }),
      ).rejects.toThrow(/blank open failed/)
      const afterMembers = (await ctx.agentHub.describe()).checkouts.find(
        (record) => record.id === checkout.id,
      )?.sessionIds
      expect(afterMembers).toEqual(beforeMembers)
      expect(hubTableRecords(root, 'sessions').size).toBe(1)
      expect(hubTableRecords(root, 'session_adapter_configs').size).toBe(0)
      expect(hubTableRecords(root, 'session_adapter_resume_handles').size).toBe(0)
    })
  })
})
