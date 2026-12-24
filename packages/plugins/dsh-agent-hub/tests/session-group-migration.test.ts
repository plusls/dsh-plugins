import { afterEach, describe, expect, it } from 'vitest'
import {
  DatabaseSync,
  FakeAdapter,
  brandString,
  cleanupRoots,
  hubTableRecords,
  join,
  mount,
  testWorkspaceRegistry,
  withCtx,
  workspaceDir,
  type SessionId,
} from './support/hub-harness.ts'

afterEach(cleanupRoots)

function putRaw(db: DatabaseSync, table: string, key: string, value: unknown): void {
  db.prepare('INSERT OR REPLACE INTO "u_agent_hub_' + table + '" (key, value) VALUES (?, ?)').run(
    key,
    JSON.stringify(value),
  )
}

function rawKeys(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare('SELECT key FROM "u_agent_hub_' + table + '" ORDER BY key').all()
  return rows.map((row) => String(row.key))
}

describe('Checkout 旧数据迁移到 session_group', () => {
  it('迁移 Checkout 成员、adapter 元数据、归档批次并修正 Workspace 成员', async () => {
    const root = await workspaceDir()
    const dbPath = join(root, 'agent-hub.sqlite')
    // 第一次挂载创建 v9 域与表结构。
    const first = await mount(root, new FakeAdapter())
    await first.ctx.fiber.dispose()

    const db = new DatabaseSync(dbPath)
    try {
      db.prepare("UPDATE units SET version = 8 WHERE name = 'agent_hub'").run()
      db.prepare("DELETE FROM u_agent_hub_migrations WHERE key = 'v9-session-groups'").run()
      putRaw(db, 'checkouts', 'checkout-1', {
        id: 'checkout-1',
        workspaceId: 'workspace-old',
        path: '/old/repo',
        kind: 'local',
        archived: true,
        createdAt: 1,
        title: null,
        firstSessionId: 'native-root',
      })
      putRaw(db, 'sessions', 'native-root', {
        checkout_id: 'checkout-1',
        created_at: 10,
        adapter_type: null,
        adapter_id: null,
        origin: null,
      })
      putRaw(db, 'sessions', 'native-child', {
        checkout_id: 'checkout-1',
        created_at: 11,
        adapter_type: null,
        adapter_id: null,
        origin: null,
      })
      putRaw(db, 'sessions', 'hub-adapter-1', {
        checkout_id: 'checkout-1',
        created_at: 12,
        adapter_type: 'fake',
        adapter_id: 'fake',
        origin: { kind: 'new' },
      })
      putRaw(db, 'checkout_archive_batches', 'checkout-1', {
        sessionIds: ['hub-adapter-1', 'native-root', 'native-child', 'not-a-member'],
        archivedAt: 99,
      })
      putRaw(db, 'session_adapter_configs', 'hub-adapter-1', {
        permission_mode: null,
        options_json: {},
      })
    } finally {
      db.close()
    }

    const registry = testWorkspaceRegistry({
      workspaces: [
        {
          id: 'workspace-old',
          path: root,
          title: 'old',
          sessionIds: ['native-child', 'hub-adapter-1'],
        },
      ],
      archived: ['native-root', 'native-child'],
    })
    const { ctx } = await mount(root, new FakeAdapter(), { workspaceRegistry: registry })
    await withCtx({ ctx }, async (mountedCtx) => {
      // 根已归档时，仍活跃的成员不能挂到已归档根下，应保留为 Workspace 成员。
      expect(registry.workspaces[0]!.sessionIds.map(String).toSorted()).toEqual([
        'hub-adapter-1',
        'native-root',
      ])
      expect(hubTableRecords(root, 'session_group_members')).toEqual(
        new Map([['native-child', { parentSessionId: 'native-root' }]]),
      )
      expect(hubTableRecords(root, 'adapter_sessions')).toEqual(
        new Map([
          [
            'hub-adapter-1',
            { adapterType: 'fake', adapterId: 'fake', origin: { kind: 'new' }, createdAt: 12 },
          ],
        ]),
      )
      expect(hubTableRecords(root, 'session_archive_batches')).toEqual(
        new Map([['native-root', { childSessionIds: ['native-child'] }]]),
      )
      expect(hubTableRecords(root, 'session_adapter_configs').get('hub-adapter-1')).toEqual({
        permission_mode: null,
        options_json: {},
      })

      const check = new DatabaseSync(dbPath)
      try {
        expect(rawKeys(check, 'checkouts')).toEqual([])
        expect(rawKeys(check, 'checkout_archive_batches')).toEqual([])
        expect(rawKeys(check, 'sessions')).toEqual([])
        const row = check.prepare("SELECT version FROM units WHERE name = 'agent_hub'").get()
        expect(row?.version).toBe(9)
      } finally {
        check.close()
      }
      await mountedCtx.agentHub.describe()
      const registryService = mountedCtx.get('workspaceRegistry')
      if (registryService === undefined) throw new Error('workspace registry unavailable')
      await registryService.unarchiveSession(brandString<SessionId>('native-root'))
      expect(registry.archived.size).toBe(0)
      expect(hubTableRecords(root, 'session_archive_batches').size).toBe(0)
    })
  })

  it('旧 Checkout 缺少 firstSessionId 时取最早成员作为根', async () => {
    const root = await workspaceDir()
    const dbPath = join(root, 'agent-hub.sqlite')
    const first = await mount(root, new FakeAdapter())
    await first.ctx.fiber.dispose()
    const db = new DatabaseSync(dbPath)
    try {
      db.prepare("UPDATE units SET version = 7 WHERE name = 'agent_hub'").run()
      db.prepare("DELETE FROM u_agent_hub_migrations WHERE key = 'v9-session-groups'").run()
      putRaw(db, 'checkouts', 'checkout-old', {
        id: 'checkout-old',
        workspaceId: 'workspace-old',
        path: root,
        kind: 'local',
        archived: false,
        createdAt: 1,
        title: '',
      })
      putRaw(db, 'sessions', 'later-member', {
        checkout_id: 'checkout-old',
        created_at: 20,
        adapter_type: null,
        adapter_id: null,
        origin: null,
      })
      putRaw(db, 'sessions', 'earlier-member', {
        checkout_id: 'checkout-old',
        created_at: 5,
        adapter_type: null,
        adapter_id: null,
        origin: null,
      })
    } finally {
      db.close()
    }
    const registry = testWorkspaceRegistry({
      workspaces: [
        {
          id: 'workspace-old',
          path: root,
          sessionIds: ['earlier-member', 'later-member'],
        },
      ],
    })
    const { ctx } = await mount(root, new FakeAdapter(), { workspaceRegistry: registry })
    await withCtx({ ctx }, async () => {
      expect(hubTableRecords(root, 'session_group_members')).toEqual(
        new Map([['later-member', { parentSessionId: 'earlier-member' }]]),
      )
      expect(registry.workspaces[0]!.sessionIds.map(String)).toEqual(['earlier-member'])
    })
  })
})
