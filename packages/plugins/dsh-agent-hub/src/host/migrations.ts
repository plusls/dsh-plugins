/** Agent Hub 存储域迁移：v9 清掉 Checkout 并迁移到 session_group 归属。 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceRegistryLike } from './ambient.ts'
import type { HubDomain } from './relations.ts'

export interface HubMigration {
  readonly id: string
  apply: (domain: HubDomain, ctx: Context) => Promise<void>
}

interface LegacyMember {
  readonly sessionId: string
  readonly createdAt: number
}

async function deleteAll<K extends string>(table: {
  keys: () => IterableIterator<K>
  deleteMany: (keys: readonly K[]) => Promise<number>
}): Promise<void> {
  const keys = [...table.keys()]
  if (keys.length > 0) await table.deleteMany(keys)
}

export const HUB_MIGRATIONS: readonly HubMigration[] = [
  {
    id: 'v9-session-groups',
    async apply(domain, ctx) {
      const legacySessions = domain.table('sessions')
      const legacyCheckouts = domain.table('checkouts')
      const legacyBatches = domain.table('checkout_archive_batches')
      const adapterSessions = domain.table('adapter_sessions')
      const sessionGroupMembers = domain.table('session_group_members')
      const archiveBatches = domain.table('session_archive_batches')

      const registry = ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
      const archived = new Set((registry?.archivedSessionIds ?? []).map(String))

      const membersByCheckout = new Map<string, LegacyMember[]>()
      for (const [sessionId, record] of legacySessions.entries()) {
        const list = membersByCheckout.get(record.checkout_id) ?? []
        list.push({ sessionId, createdAt: record.created_at })
        membersByCheckout.set(record.checkout_id, list)
        if (record.adapter_type !== null) {
          await adapterSessions.put(sessionId, {
            adapterType: record.adapter_type,
            adapterId: record.adapter_id,
            origin: record.origin,
            createdAt: record.created_at,
          })
        }
      }

      for (const [checkoutId, checkout] of legacyCheckouts.entries()) {
        const members = (membersByCheckout.get(checkoutId) ?? []).toSorted(
          (left, right) =>
            left.createdAt - right.createdAt || left.sessionId.localeCompare(right.sessionId),
        )
        if (members.length === 0) continue
        const memberIds = new Set(members.map((member) => member.sessionId))
        const root =
          checkout.firstSessionId !== undefined && memberIds.has(checkout.firstSessionId)
            ? checkout.firstSessionId
            : members[0]!.sessionId
        const rootArchived = archived.has(root)
        const attachedMembers: LegacyMember[] = []
        for (const member of members) {
          if (member.sessionId === root) continue
          if (rootArchived && !archived.has(member.sessionId)) continue
          await sessionGroupMembers.put(member.sessionId, { parentSessionId: root })
          attachedMembers.push(member)
        }
        if (registry !== undefined) {
          const rootId = brandString<SessionId>(root)
          const targetWorkspace = registry
            .list()
            .find((candidate) => candidate.id === checkout.workspaceId)
          if (registry.resolveBySession(rootId) === undefined) {
            if (targetWorkspace !== undefined) {
              await targetWorkspace.attachSession(rootId)
            }
          }
          if (rootArchived && targetWorkspace !== undefined) {
            for (const member of members) {
              if (member.sessionId === root || archived.has(member.sessionId)) continue
              const memberId = brandString<SessionId>(member.sessionId)
              if (registry.resolveBySession(memberId) === undefined) {
                await targetWorkspace.attachSession(memberId)
              }
            }
          }
          for (const member of attachedMembers) {
            const workspace = registry.resolveBySession(brandString<SessionId>(member.sessionId))
            if (workspace !== undefined) {
              await workspace.detachSession(brandString<SessionId>(member.sessionId))
            }
          }
        }
        const batch = legacyBatches.get(checkoutId)
        if (batch !== undefined && archived.has(root)) {
          const childSessionIds = batch.sessionIds.filter(
            (sessionId) =>
              sessionId !== root && memberIds.has(sessionId) && archived.has(sessionId),
          )
          if (childSessionIds.length > 0) {
            await archiveBatches.put(root, { childSessionIds })
          }
        }
      }

      await deleteAll(legacyCheckouts)
      await deleteAll(legacyBatches)
      await deleteAll(legacySessions)
    },
  },
]
