/** Agent 关系图与 Checkout 记录：只经 DSH storage domain 持久化无法从 Session 推导的事实。 */

import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import {
  birthRecordSchema,
  checkoutArchiveBatchSchema,
  checkoutSessionRecordSchema,
  dependencyRecordSchema,
  migrationRecordSchema,
  storedCheckoutRecordSchema,
  type BirthRecord,
  type CheckoutArchiveBatch,
  type CheckoutRecord,
  type CheckoutSessionRecord,
  type DependencyRecord,
  type MigrationRecord,
} from '../shared/schema/storage.ts'
import { HUB_MIGRATIONS } from './migrations.ts'

export type { BirthRecord, CheckoutArchiveBatch, CheckoutRecord, CheckoutSessionRecord, DependencyRecord }

export const hubDomainSpec = defineDomain({
  name: 'agent_hub',
  version: 5,
  compatibleVersions: [4],
  tables: {
    births: domainTable<string, BirthRecord>(birthRecordSchema),
    dependencies: domainTable<string, DependencyRecord>(dependencyRecordSchema),
    checkouts: domainTable<string, CheckoutRecord>(storedCheckoutRecordSchema),
    migrations: domainTable<string, MigrationRecord>(migrationRecordSchema),
    // 表名走 SQLite key 规则，关系字段使用代码风格命名。
    checkout_sessions: domainTable<string, CheckoutSessionRecord>(checkoutSessionRecordSchema),
    checkout_archive_batches: domainTable<string, CheckoutArchiveBatch>(checkoutArchiveBatchSchema),
  },
})

export type HubDomain = Domain<typeof hubDomainSpec>

function dependencyKey(parentSessionId: string, childSessionId: string): string {
  return parentSessionId + '|' + childSessionId
}

export class HubRelations {
  private readonly domain: HubDomain
  private readonly births: KvTable<string, BirthRecord>
  private readonly dependencies: KvTable<string, DependencyRecord>
  private readonly checkouts: KvTable<string, CheckoutRecord>
  private readonly migrations: KvTable<string, MigrationRecord>
  private readonly checkoutSessions: KvTable<string, CheckoutSessionRecord>
  private readonly checkoutArchiveBatches: KvTable<string, CheckoutArchiveBatch>

  constructor(domain: HubDomain) {
    this.domain = domain
    this.births = domain.table('births')
    this.dependencies = domain.table('dependencies')
    this.checkouts = domain.table('checkouts')
    this.migrations = domain.table('migrations')
    this.checkoutSessions = domain.table('checkout_sessions')
    this.checkoutArchiveBatches = domain.table('checkout_archive_batches')
  }

  /** 运行尚未应用的域迁移；每个迁移成功后写迁移表，失败时下次启动会重试。 */
  async migrate(): Promise<void> {
    const applied = new Set(this.migrations.keys())
    for (const migration of HUB_MIGRATIONS) {
      if (applied.has(migration.id)) continue
      await migration.apply(this.domain)
      await this.migrations.put(migration.id, { appliedAt: Date.now() })
    }
  }

  async recordBirth(creatorSessionId: string, childSessionId: string): Promise<void> {
    if (this.births.get(childSessionId) !== undefined) return
    await this.births.put(childSessionId, { creatorSessionId, createdAt: Date.now() })
  }

  birthOf(childSessionId: string): BirthRecord | undefined {
    return this.births.get(childSessionId)
  }

  listBirths(): { readonly childSessionId: string; readonly record: BirthRecord }[] {
    return [...this.births.entries()].map(([childSessionId, record]) => ({ childSessionId, record }))
  }

  async addDependency(parentSessionId: string, childSessionId: string): Promise<DependencyRecord> {
    if (parentSessionId === childSessionId) throw new Error('an agent cannot depend on itself')
    const key = dependencyKey(parentSessionId, childSessionId)
    const existing = this.dependencies.get(key)
    if (existing !== undefined) return existing
    const record: DependencyRecord = { parentSessionId, childSessionId, createdAt: Date.now() }
    await this.dependencies.put(key, record)
    return record
  }

  async removeDependency(parentSessionId: string, childSessionId: string): Promise<boolean> {
    return await this.dependencies.delete(dependencyKey(parentSessionId, childSessionId))
  }

  listDependencies(): readonly DependencyRecord[] {
    return [...this.dependencies.entries()].map(([, record]) => record)
  }

  async bindSessionCheckout(sessionId: string, checkoutId: string): Promise<void> {
    if (this.checkouts.get(checkoutId) === undefined) throw new Error('unknown checkout ' + checkoutId)
    const existing = this.checkoutSessions.get(sessionId)
    if (existing !== undefined) {
      if (existing.checkoutId === checkoutId) return
      throw new Error('session ' + sessionId + ' already belongs to checkout ' + existing.checkoutId)
    }
    await this.checkoutSessions.put(sessionId, { checkoutId, createdAt: Date.now() })
  }

  checkoutOfSession(sessionId: string): CheckoutRecord | undefined {
    const binding = this.checkoutSessions.get(sessionId)
    return binding === undefined ? undefined : this.checkouts.get(binding.checkoutId)
  }

  sessionIdsOfCheckout(checkoutId: string): string[] {
    return [...this.checkoutSessions.entries()]
      .filter(([, binding]) => binding.checkoutId === checkoutId)
      .toSorted(([leftId, left], [rightId, right]) => left.createdAt - right.createdAt || leftId.localeCompare(rightId))
      .map(([sessionId]) => sessionId)
  }

  async unbindSessionCheckout(sessionId: string): Promise<void> {
    await this.checkoutSessions.delete(sessionId)
  }

  listCheckouts(): CheckoutRecord[] {
    return [...this.checkouts.entries()]
      .map(([, record]) => record)
      .toSorted((left, right) => left.createdAt - right.createdAt)
  }

  checkout(id: string): CheckoutRecord | undefined {
    return this.checkouts.get(id)
  }

  async putCheckout(record: CheckoutRecord): Promise<void> {
    await this.checkouts.put(record.id, record)
  }

  async removeCheckout(id: string): Promise<void> {
    const bindings = [...this.checkoutSessions.entries()].filter(([, binding]) => binding.checkoutId === id)
    for (const [sessionId] of bindings) await this.checkoutSessions.delete(sessionId)
    await this.checkouts.delete(id)
    await this.checkoutArchiveBatches.delete(id)
  }

  archiveBatchOf(checkoutId: string): CheckoutArchiveBatch | undefined {
    return this.checkoutArchiveBatches.get(checkoutId)
  }

  async setArchiveBatch(checkoutId: string, batch: CheckoutArchiveBatch): Promise<void> {
    await this.checkoutArchiveBatches.put(checkoutId, batch)
  }

  async clearArchiveBatch(checkoutId: string): Promise<void> {
    await this.checkoutArchiveBatches.delete(checkoutId)
  }
}
