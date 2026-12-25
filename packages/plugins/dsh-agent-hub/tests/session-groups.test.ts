import { afterEach, describe, expect, it } from 'vitest'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import {
  FakeAdapter,
  brandString,
  cleanupRoots,
  hubTableRecords,
  join,
  liveAgent,
  mount,
  testWorkspaceRegistry,
  withCtx,
  workspaceDir,
  type SessionId,
} from './support/hub-harness.ts'
import type { SessionOwner } from '../src/shared/schema/hub.ts'

afterEach(cleanupRoots)

async function setup() {
  const first = await workspaceDir()
  const second = await workspaceDir()
  const registry = testWorkspaceRegistry({
    workspaces: [
      { path: first, title: 'first' },
      { path: second, title: 'second' },
    ],
  })
  const adapter = new FakeAdapter()
  const mounted = await mount(first, adapter, { workspaceRegistry: registry })
  const firstWorkspace = registry.workspaces[0]!
  const secondWorkspace = registry.workspaces[1]!
  return {
    root: first,
    second,
    registry,
    adapter,
    mounted,
    owner: { kind: 'workspace', workspaceId: firstWorkspace.id } as SessionOwner,
    otherOwner: { kind: 'workspace', workspaceId: secondWorkspace.id } as SessionOwner,
  }
}

async function startBlank(
  ctx: import('../src/host/service.ts').AgentHubService,
  owner: SessionOwner,
) {
  return await ctx.startBlankAgent({ owner, adapterId: 'fake' })
}

describe('session_group 归属与换 owner', () => {
  it('workspace owner 创建后成为 Workspace 成员，agent owner 创建子会话不加入 Workspace', async () => {
    const s = await setup()
    await withCtx(s.mounted, async (ctx) => {
      const parent = await startBlank(ctx.agentHub, s.owner)
      expect(parent.parentSessionId).toBeNull()
      expect(s.registry.workspaces[0]!.sessionIds.map(String)).toContain(parent.sessionId)
      expect(hubTableRecords(s.root, 'adapter_sessions').has(parent.sessionId)).toBe(true)
      expect(hubTableRecords(s.root, 'session_group_members').size).toBe(0)

      const child = await startBlank(ctx.agentHub, { kind: 'agent', sessionId: parent.sessionId })
      expect(child.parentSessionId).toBe(parent.sessionId)
      expect(s.registry.workspaces[0]!.sessionIds.map(String)).not.toContain(child.sessionId)
      expect(hubTableRecords(s.root, 'session_group_members').get(child.sessionId)).toEqual({
        parentSessionId: parent.sessionId,
      })

      const snapshots = await ctx.agentHub.listAgentSnapshots({})
      const parentSnap = snapshots.find((item) => item.sessionId === parent.sessionId)!
      const childSnap = snapshots.find((item) => item.sessionId === child.sessionId)!
      expect(parentSnap.parentSessionId).toBeNull()
      expect(parentSnap.workspaceId).toBe(s.registry.workspaces[0]!.id)
      expect(childSnap.parentSessionId).toBe(parent.sessionId)
      expect(childSnap.workspaceId).toBe(s.registry.workspaces[0]!.id)

      expect(
        (await ctx.agentHub.listAgentSnapshots({ parentSessionId: null })).map(
          (item) => item.sessionId,
        ),
      ).toEqual([parent.sessionId])
      expect(
        (await ctx.agentHub.listAgentSnapshots({ parentSessionId: parent.sessionId })).map(
          (item) => item.sessionId,
        ),
      ).toEqual([child.sessionId])
    })
  })

  it('归属绑定失败时释放 live Agent 且不留下 adapter 主记录', async () => {
    const root = await workspaceDir()
    const registry = testWorkspaceRegistry({
      workspaces: [
        {
          path: root,
          onAttach: () => {
            throw new Error('attach refused')
          },
        },
      ],
    })
    const mounted = await mount(root, new FakeAdapter(), { workspaceRegistry: registry })
    await withCtx(mounted, async (ctx) => {
      await expect(
        ctx.agentHub.startAgent({
          runtime: { kind: 'adapter', adapterId: 'fake' },
          owner: { kind: 'workspace', workspaceId: registry.workspaces[0]!.id },
          message: 'hello',
        }),
      ).rejects.toThrow(/attach refused/)
      expect(ctx.agentHub.listAgents()).toEqual([])
      expect(hubTableRecords(root, 'adapter_sessions').size).toBe(0)
    })
  })

  it('默认省略 owner 时由调用者 Agent 管辖', async () => {
    const s = await setup()
    await withCtx(s.mounted, async (ctx) => {
      const parent = await startBlank(ctx.agentHub, s.owner)
      const child = await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'fake' },
        message: 'hello',
        callerSessionId: parent.sessionId,
      })
      expect(child.parentSessionId).toBe(parent.sessionId)
      expect(s.registry.workspaces[0]!.sessionIds.map(String)).not.toContain(child.sessionId)
    })
  })

  it('同一 Workspace 的草稿壳只在同 owner 间复用，不抢占其他 owner 的活动草稿', async () => {
    const s = await setup()
    await withCtx(s.mounted, async (ctx) => {
      const first = await ctx.agentHub.beginDraftSession(s.owner)
      const second = await ctx.agentHub.beginDraftSession(s.owner)
      expect(second.sessionId).toBe(first.sessionId)
      await expect(ctx.agentHub.changeOwner(first.sessionId, s.owner)).rejects.toThrow(
        /uncommitted draft/,
      )

      const parent = await startBlank(ctx.agentHub, s.owner)
      const agentDraft = await ctx.agentHub.beginDraftSession({
        kind: 'agent',
        sessionId: parent.sessionId,
      })
      expect(agentDraft.sessionId).not.toBe(first.sessionId)
      const drafts = (await ctx.agentHub.describe()).drafts
      expect(drafts.find((draft) => draft.sessionId === first.sessionId)?.owner).toEqual(s.owner)
      expect(drafts.find((draft) => draft.sessionId === agentDraft.sessionId)?.owner).toEqual({
        kind: 'agent',
        sessionId: parent.sessionId,
      })
      expect(
        (
          await ctx.agentHub.beginDraftSession({
            kind: 'agent',
            sessionId: parent.sessionId,
          })
        ).sessionId,
      ).toBe(agentDraft.sessionId)
      expect((await ctx.agentHub.beginDraftSession(s.owner)).sessionId).toBe(first.sessionId)
    })
  })

  it('草稿壳不能作为下一张草稿或已有会话的 owner', async () => {
    const s = await setup()
    await withCtx(s.mounted, async (ctx) => {
      const draft = await ctx.agentHub.beginDraftSession(s.owner)
      await expect(
        ctx.agentHub.beginDraftSession({ kind: 'agent', sessionId: draft.sessionId }),
      ).rejects.toThrow(/uncommitted draft/)

      const formal = await startBlank(ctx.agentHub, s.owner)
      await expect(
        ctx.agentHub.changeOwner(formal.sessionId, {
          kind: 'agent',
          sessionId: draft.sessionId,
        }),
      ).rejects.toThrow(/uncommitted draft/)
      expect(
        (await ctx.agentHub.describe()).drafts.find((item) => item.sessionId === draft.sessionId)
          ?.owner,
      ).toEqual(s.owner)
      expect(hubTableRecords(s.root, 'session_group_members').get(formal.sessionId)).toBeUndefined()
    })
  })

  it('原生 Workspace 新建认领草稿时改归该 Workspace 并恢复原生运行时', async () => {
    const s = await setup()
    await withCtx(s.mounted, async (ctx) => {
      const parent = await startBlank(ctx.agentHub, s.owner)
      const draft = await ctx.agentHub.beginDraftSession({
        kind: 'agent',
        sessionId: parent.sessionId,
      })
      const workspaceId = s.registry.workspaces[0]!.id
      const claimed = await ctx.agentHub.claimDraftWorkspace(draft.sessionId, workspaceId)
      expect(claimed).toEqual({
        sessionId: draft.sessionId,
        runtime: { kind: 'dsh' },
        owner: s.owner,
        config: null,
      })
      await expect(
        ctx.agentHub.claimDraftWorkspace(draft.sessionId, 'workspace-missing'),
      ).rejects.toThrow(/unknown workspace/)
      const again = await ctx.agentHub.beginDraftSession({
        kind: 'agent',
        sessionId: parent.sessionId,
      })
      const otherWorkspaceId = s.registry.workspaces[1]!.id
      await expect(
        ctx.agentHub.claimDraftWorkspace(again.sessionId, otherWorkspaceId),
      ).rejects.toThrow(/target workspace/)
      await expect(
        ctx.agentHub.claimDraftWorkspace(parent.sessionId, workspaceId),
      ).resolves.toBeNull()
    })
  })

  it('空白会话仍拥有草稿或正式下级时不借作草稿壳', async () => {
    const s = await setup()
    const handles: import('@deepseek-ai/dsh-agent').AgentHandle[] = []
    try {
      await withCtx(s.mounted, async (ctx) => {
        const parentId = brandString<SessionId>('session-draft-owner-parent')
        const parent = await ctx.agents.create({ sessionId: parentId, meta: { cwd: s.root } })
        handles.push(parent)
        await s.registry.workspaces[0]!.attachSession(parentId)
        const childDraft = await ctx.agentHub.beginDraftSession({
          kind: 'agent',
          sessionId: parentId,
        })
        expect(childDraft.sessionId).not.toBe(parentId)
        const workspaceDraft = await ctx.agentHub.beginDraftSession(s.owner)
        expect(workspaceDraft.sessionId).not.toBe(parentId)
        expect(
          (await ctx.agentHub.describe()).drafts.find(
            (draft) => draft.sessionId === workspaceDraft.sessionId,
          )?.owner,
        ).toEqual(s.owner)

        const formalParentId = brandString<SessionId>('session-formal-owner-parent')
        const formalParent = await ctx.agents.create({
          sessionId: formalParentId,
          meta: { cwd: s.second },
        })
        handles.push(formalParent)
        await s.registry.workspaces[1]!.attachSession(formalParentId)
        const formalChild = await startBlank(ctx.agentHub, {
          kind: 'agent',
          sessionId: formalParentId,
        })
        expect(formalChild.parentSessionId).toBe(formalParentId)
        const otherDraft = await ctx.agentHub.beginDraftSession(s.otherOwner)
        expect(otherDraft.sessionId).not.toBe(formalParentId)
      })
    } finally {
      for (const handle of handles) await handle.dispose().catch(() => undefined)
    }
  })

  it('在新 Workspace 新建草稿时清理其他 Workspace 的过期草稿', async () => {
    const s = await setup()
    await withCtx(s.mounted, async (ctx) => {
      const stale = await ctx.agentHub.beginDraftSession(s.owner)
      s.registry.archived.add(brandString<SessionId>(stale.sessionId))
      const next = await ctx.agentHub.beginDraftSession(s.otherOwner)
      expect(next.sessionId).not.toBe(stale.sessionId)
      const draftIds = (await ctx.agentHub.describe()).drafts.map((draft) => draft.sessionId)
      expect(draftIds).not.toContain(stale.sessionId)
      expect(draftIds).toContain(next.sessionId)
    })
  })

  it('changeOwner 支持提升与再归 Agent 管辖，并拒绝跨 Workspace 和成环', async () => {
    const s = await setup()
    await withCtx(s.mounted, async (ctx) => {
      const parent = await startBlank(ctx.agentHub, s.owner)
      const child = await startBlank(ctx.agentHub, { kind: 'agent', sessionId: parent.sessionId })
      expect(s.registry.workspaces[0]!.sessionIds.map(String)).not.toContain(child.sessionId)
      await expect(ctx.agentHub.changeOwner(child.sessionId, s.otherOwner)).rejects.toThrow(
        /cross-workspace/,
      )
      await expect(
        ctx.agentHub.changeOwner(parent.sessionId, { kind: 'agent', sessionId: child.sessionId }),
      ).rejects.toThrow(/descendant/)

      await ctx.agentHub.changeOwner(child.sessionId, s.owner)
      expect(s.registry.workspaces[0]!.sessionIds.map(String)).toContain(child.sessionId)
      expect(hubTableRecords(s.root, 'session_group_members').has(child.sessionId)).toBe(false)

      await ctx.agentHub.changeOwner(child.sessionId, {
        kind: 'agent',
        sessionId: parent.sessionId,
      })
      expect(s.registry.workspaces[0]!.sessionIds.map(String)).not.toContain(child.sessionId)
      expect(hubTableRecords(s.root, 'session_group_members').get(child.sessionId)).toEqual({
        parentSessionId: parent.sessionId,
      })
    })
  })

  it('下级 Agent 继承 Workspace 环境主目录与 owner 链上的 worktree', async () => {
    const s = await setup()
    await s.mounted.ctx.fiber.dispose()
    const worktree = join(s.root, '.worktrees', 'feature')
    await withCtx(
      await mount(s.root, s.adapter, {
        workspaceRegistry: s.registry,
        prepare: async (prepareCtx) => {
          prepareCtx.provide('worktrees', { sessionState: () => ({ created: null }) })
        },
      }),
      async (ctx) => {
        const parent = await startBlank(ctx.agentHub, s.owner)
        const plainChild = await startBlank(ctx.agentHub, {
          kind: 'agent',
          sessionId: parent.sessionId,
        })
        expect(plainChild.cwd).toBe(s.root)

        const parentAgent = liveAgent(ctx, parent.sessionId)
        parentAgent.session.append('workspace-root/change', { cwd: worktree })
        appendPluginRecord(parentAgent.session, 'plugin:worktree/created', {
          path: worktree,
          branch: 'feature',
          baseCommit: 'base',
          repositoryRoot: s.root,
        })
        const worktreeChild = await startBlank(ctx.agentHub, {
          kind: 'agent',
          sessionId: parent.sessionId,
        })
        expect(worktreeChild.cwd).toBe(worktree)
        const grandChild = await startBlank(ctx.agentHub, {
          kind: 'agent',
          sessionId: worktreeChild.sessionId,
        })
        expect(grandChild.cwd).toBe(worktree)
      },
    )
  })
})

describe('session_group 级联归档与恢复', () => {
  it('归档级联子树并按父会话记录直接子级，恢复根时递归恢复批次', async () => {
    const s = await setup()
    await withCtx(s.mounted, async (ctx) => {
      const root = await startBlank(ctx.agentHub, s.owner)
      const childA = await startBlank(ctx.agentHub, { kind: 'agent', sessionId: root.sessionId })
      const childB = await startBlank(ctx.agentHub, { kind: 'agent', sessionId: root.sessionId })
      const grand = await startBlank(ctx.agentHub, { kind: 'agent', sessionId: childA.sessionId })

      const registryService = ctx.get('workspaceRegistry')!
      await registryService.archiveSession(brandString<SessionId>(root.sessionId), {
        stopActivity: true,
      })
      for (const id of [root.sessionId, childA.sessionId, childB.sessionId, grand.sessionId]) {
        expect(s.registry.archived.has(brandString<SessionId>(id))).toBe(true)
      }
      const batches = hubTableRecords(s.root, 'session_archive_batches')
      expect(batches.get(root.sessionId)).toEqual({
        childSessionIds: [childA.sessionId, childB.sessionId].toSorted(),
      })
      expect(batches.get(childA.sessionId)).toEqual({ childSessionIds: [grand.sessionId] })

      await expect(
        registryService.archiveSession(brandString<SessionId>(root.sessionId)),
      ).rejects.toThrow(/already archived/)
      await expect(
        registryService.unarchiveSession(brandString<SessionId>(childA.sessionId)),
      ).rejects.toThrow(/ancestor session is archived/)
      await expect(ctx.agentHub.changeOwner(childA.sessionId, s.owner)).rejects.toThrow(/archived/)

      await registryService.unarchiveSession(brandString<SessionId>(root.sessionId))
      expect(s.registry.archived.size).toBe(0)
      expect(hubTableRecords(s.root, 'session_archive_batches').size).toBe(0)
    })
  })

  it('归档时跳过已归档的子级，恢复根后该子级保持归档', async () => {
    const s = await setup()
    await withCtx(s.mounted, async (ctx) => {
      const root = await startBlank(ctx.agentHub, s.owner)
      const archivedChild = await startBlank(ctx.agentHub, {
        kind: 'agent',
        sessionId: root.sessionId,
      })
      const activeChild = await startBlank(ctx.agentHub, {
        kind: 'agent',
        sessionId: root.sessionId,
      })

      const registryService = ctx.get('workspaceRegistry')!
      await registryService.archiveSession(brandString<SessionId>(archivedChild.sessionId), {
        stopActivity: true,
      })
      await registryService.archiveSession(brandString<SessionId>(root.sessionId), {
        stopActivity: true,
      })
      const batches = hubTableRecords(s.root, 'session_archive_batches')
      expect(batches.get(root.sessionId)).toEqual({ childSessionIds: [activeChild.sessionId] })

      await registryService.unarchiveSession(brandString<SessionId>(root.sessionId))
      expect(s.registry.archived.has(brandString<SessionId>(archivedChild.sessionId))).toBe(true)
      expect(s.registry.archived.has(brandString<SessionId>(root.sessionId))).toBe(false)
      expect(s.registry.archived.has(brandString<SessionId>(activeChild.sessionId))).toBe(false)
      await expect(
        registryService.unarchiveSession(brandString<SessionId>(activeChild.sessionId)),
      ).rejects.toThrow(/not archived/)
    })
  })

  it('恢复子级失败时重新归档已恢复节点并保留批次', async () => {
    const root = await workspaceDir()
    let failing: string | undefined
    const registry = testWorkspaceRegistry({
      workspaces: [{ path: root, title: 'root' }],
      unarchiveError: (sessionId) =>
        String(sessionId) === failing ? new Error('unarchive refused') : undefined,
    })
    const mounted = await mount(root, new FakeAdapter(), { workspaceRegistry: registry })
    await withCtx(mounted, async (ctx) => {
      const owner: SessionOwner = {
        kind: 'workspace',
        workspaceId: registry.workspaces[0]!.id,
      }
      const parent = await startBlank(ctx.agentHub, owner)
      const child = await startBlank(ctx.agentHub, { kind: 'agent', sessionId: parent.sessionId })
      const registryService = ctx.get('workspaceRegistry')!
      await registryService.archiveSession(brandString<SessionId>(parent.sessionId), {
        stopActivity: true,
      })

      failing = child.sessionId
      await expect(
        registryService.unarchiveSession(brandString<SessionId>(parent.sessionId)),
      ).rejects.toThrow(/unarchive refused/)
      expect(registry.archived.has(brandString<SessionId>(parent.sessionId))).toBe(true)
      expect(registry.archived.has(brandString<SessionId>(child.sessionId))).toBe(true)
      expect(hubTableRecords(root, 'session_archive_batches').get(parent.sessionId)).toEqual({
        childSessionIds: [child.sessionId],
      })

      failing = undefined
      await registryService.unarchiveSession(brandString<SessionId>(parent.sessionId))
      expect(registry.archived.size).toBe(0)
      expect(hubTableRecords(root, 'session_archive_batches').size).toBe(0)
    })
  })

  it('原生 archiveAllSessions 级联归档 Workspace 根会话及其下级', async () => {
    const s = await setup()
    await withCtx(s.mounted, async (ctx) => {
      const rootA = await startBlank(ctx.agentHub, s.owner)
      const child = await startBlank(ctx.agentHub, { kind: 'agent', sessionId: rootA.sessionId })
      const rootB = await startBlank(ctx.agentHub, s.owner)

      const registryService = ctx.get('workspaceRegistry')!
      const archived = await registryService.archiveAllSessions(
        brandString<WorkspaceId>(s.registry.workspaces[0]!.id),
      )
      expect(archived?.map(String)).toEqual([rootA.sessionId, rootB.sessionId])
      for (const id of [rootA.sessionId, rootB.sessionId, child.sessionId]) {
        expect(s.registry.archived.has(brandString<SessionId>(id))).toBe(true)
      }
      const batches = hubTableRecords(s.root, 'session_archive_batches')
      expect(batches.get(rootA.sessionId)).toEqual({ childSessionIds: [child.sessionId] })
      expect(batches.has(rootB.sessionId)).toBe(false)
    })
  })
})
