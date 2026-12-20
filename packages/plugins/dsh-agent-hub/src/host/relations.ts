/** Agent 关系图、Checkout 与会话状态：只经 DSH storage domain 持久化无法从 Session 日志推导的事实。 */

import {
  defineDomain,
  domainTable,
  type Domain,
  type KvTable,
} from '@deepseek-ai/dsh-storage-domain'
import type { HarnessPersistence } from '../shared/contract.ts'
import { persistenceSchema } from '../shared/schema/adapter.ts'
import { parseSchema } from '../shared/schema/common.ts'
import type { HubSessionAdapter } from '../shared/schema/hub.ts'
import {
  birthRecordSchema,
  checkoutRecordSchema,
  checkoutArchiveBatchSchema,
  dependencyRecordSchema,
  migrationRecordSchema,
  storedCheckoutRecordSchema,
  storedSessionAdapterConfigSchema,
  storedSessionAdapterResumeHandleSchema,
  storedSessionRecordSchema,
  sessionRevertPointSchema,
  type BirthRecord,
  type CheckoutArchiveBatch,
  type CheckoutRecord,
  type DependencyRecord,
  type MigrationRecord,
  type SessionAdapterConfig,
  type SessionOrigin,
  type StoredCheckoutRecord,
  type StoredSessionAdapterConfig,
  type StoredSessionAdapterResumeHandle,
  type StoredSessionRecord,
  type SessionRevertPoint,
} from '../shared/schema/storage.ts'
import { HUB_MIGRATIONS } from './migrations.ts'
import { sessionRuntimeOfRecord } from './session-runtime.ts'
import { isEarlyStageHubAdapterSessionId } from './session-identity.ts'

export type {
  BirthRecord,
  CheckoutArchiveBatch,
  CheckoutRecord,
  DependencyRecord,
  SessionRevertPoint,
  SessionAdapterConfig,
  SessionOrigin,
  StoredSessionRecord,
  StoredCheckoutRecord,
}

export const hubDomainSpec = defineDomain({
  name: 'agent_hub',
  version: 8,
  // 只兼容从上一版 v7 升级；更早版本由离线迁移整理后再启动。
  compatibleVersions: [7],
  tables: {
    births: domainTable<string, BirthRecord>(birthRecordSchema),
    dependencies: domainTable<string, DependencyRecord>(dependencyRecordSchema),
    checkouts: domainTable<string, StoredCheckoutRecord>(storedCheckoutRecordSchema),
    migrations: domainTable<string, MigrationRecord>(migrationRecordSchema),
    checkout_archive_batches: domainTable<string, CheckoutArchiveBatch>(checkoutArchiveBatchSchema),
    sessions: domainTable<string, StoredSessionRecord>(storedSessionRecordSchema),
    session_adapter_configs: domainTable<string, StoredSessionAdapterConfig>(
      storedSessionAdapterConfigSchema,
    ),
    session_adapter_resume_handles: domainTable<string, StoredSessionAdapterResumeHandle>(
      storedSessionAdapterResumeHandleSchema,
    ),
    session_revert_points: domainTable<string, SessionRevertPoint>(sessionRevertPointSchema),
  },
})

export type HubDomain = Domain<typeof hubDomainSpec>

export interface SessionStateSnapshot {
  readonly session: StoredSessionRecord
  readonly config?: StoredSessionAdapterConfig
  readonly resumeHandle?: StoredSessionAdapterResumeHandle
}

function dependencyKey(parentSessionId: string, childSessionId: string): string {
  return parentSessionId + '|' + childSessionId
}

/** 长度前缀避免 sessionId 与 messageId 拼接时产生歧义。 */
function revertPointKey(sessionId: string, messageId: string): string {
  return sessionId.length + ':' + sessionId + messageId
}

export class HubRelations {
  private readonly domain: HubDomain
  private readonly births: KvTable<string, BirthRecord>
  private readonly dependencies: KvTable<string, DependencyRecord>
  private readonly checkouts: KvTable<string, StoredCheckoutRecord>
  private readonly migrations: KvTable<string, MigrationRecord>
  private readonly checkoutArchiveBatches: KvTable<string, CheckoutArchiveBatch>
  private readonly sessions: KvTable<string, StoredSessionRecord>
  private readonly sessionAdapterConfigs: KvTable<string, StoredSessionAdapterConfig>
  private readonly sessionAdapterResumeHandles: KvTable<string, StoredSessionAdapterResumeHandle>
  private readonly sessionRevertPoints: KvTable<string, SessionRevertPoint>
  private membershipTail: Promise<unknown> = Promise.resolve()

  constructor(domain: HubDomain) {
    this.domain = domain
    this.births = domain.table('births')
    this.dependencies = domain.table('dependencies')
    this.checkouts = domain.table('checkouts')
    this.migrations = domain.table('migrations')
    this.checkoutArchiveBatches = domain.table('checkout_archive_batches')
    this.sessions = domain.table('sessions')
    this.sessionAdapterConfigs = domain.table('session_adapter_configs')
    this.sessionAdapterResumeHandles = domain.table('session_adapter_resume_handles')
    this.sessionRevertPoints = domain.table('session_revert_points')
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
    return [...this.births.entries()].map(([childSessionId, record]) => ({
      childSessionId,
      record,
    }))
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

  sessionRecord(sessionId: string): StoredSessionRecord | undefined {
    return this.sessions.get(sessionId)
  }

  /** 列出所有绑定到 Checkout 的会话行，包含 adapter 会话与原生 DSH 会话。 */
  listSessionRecords(): readonly {
    readonly sessionId: string
    readonly record: StoredSessionRecord
  }[] {
    return [...this.sessions.entries()]
      .map(([sessionId, record]) => ({ sessionId, record }))
      .toSorted((left, right) => left.sessionId.localeCompare(right.sessionId))
  }

  /** 列出所有 adapter 会话的身份，包含冷会话；普通原生 DSH 会话不在其中。 */
  listAdapterSessions(): HubSessionAdapter[] {
    return [...this.sessions.entries()]
      .flatMap(([sessionId, record]) => {
        const runtime = sessionRuntimeOfRecord(record)
        return runtime.kind === 'adapter'
          ? [{ sessionId, adapterType: runtime.adapterType, adapterId: runtime.adapterId }]
          : []
      })
      .toSorted((left, right) => left.sessionId.localeCompare(right.sessionId))
  }

  async writeAdapterSession(
    sessionId: string,
    input: {
      readonly checkoutId: string
      readonly adapterType: string
      readonly adapterId: string
      readonly origin: SessionOrigin
      readonly createdAt: number
    },
  ): Promise<void> {
    await this.serializeMembership(async () => {
      const existing = this.sessions.get(sessionId)
      if (existing !== undefined)
        throw new Error(
          'session ' + sessionId + ' already belongs to checkout ' + existing.checkout_id,
        )
      const record = parseSchema(
        storedSessionRecordSchema,
        {
          checkout_id: input.checkoutId,
          adapter_type: input.adapterType,
          adapter_id: input.adapterId,
          origin: input.origin,
          created_at: input.createdAt,
        },
        'adapter session record',
      )
      await this.sessions.put(sessionId, record)
    })
  }

  /** 成员写入串行化：检查与插入在同一临界区，避免并发提交互相覆盖。 */
  private serializeMembership<T>(task: () => Promise<T>): Promise<T> {
    const next = this.membershipTail.then(task, task)
    this.membershipTail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  adapterConfigOf(sessionId: string): SessionAdapterConfig {
    const record = this.sessionAdapterConfigs.get(sessionId)
    if (record === undefined) return { mode: null, providerOptions: {} }
    return {
      mode: record.permission_mode,
      providerOptions: record.options_json,
    }
  }

  async writeAdapterConfig(sessionId: string, config: SessionAdapterConfig): Promise<void> {
    const record = parseSchema(
      storedSessionAdapterConfigSchema,
      {
        permission_mode: config.mode,
        options_json: config.providerOptions,
      },
      'session adapter config',
    )
    await this.sessionAdapterConfigs.put(sessionId, record)
  }

  resumeHandleOf(sessionId: string): HarnessPersistence | undefined {
    const record = this.sessionAdapterResumeHandles.get(sessionId)
    if (record === undefined) return undefined
    return parseSchema(
      persistenceSchema,
      {
        version: record.adapter_resume_protocol_version,
        data: record.data_json,
      },
      'stored adapter resume handle',
    )
  }

  async writeResumeHandle(sessionId: string, value: HarnessPersistence): Promise<void> {
    const parsed = parseSchema(persistenceSchema, value, 'adapter resume handle')
    await this.sessionAdapterResumeHandles.put(sessionId, {
      adapter_resume_protocol_version: parsed.version,
      data_json: parsed.data,
    })
  }

  async deleteResumeHandle(sessionId: string): Promise<boolean> {
    return await this.sessionAdapterResumeHandles.delete(sessionId)
  }

  revertPointOf(sessionId: string, messageId: string): SessionRevertPoint | undefined {
    return this.sessionRevertPoints.get(revertPointKey(sessionId, messageId))
  }

  listRevertPoints(sessionId: string): SessionRevertPoint[] {
    return [...this.sessionRevertPoints.entries()]
      .map(([, record]) => record)
      .filter((record) => record.sessionId === sessionId)
  }

  async writeRevertPoint(point: SessionRevertPoint): Promise<void> {
    const parsed = parseSchema(sessionRevertPointSchema, point, 'session revert point')
    await this.sessionRevertPoints.put(revertPointKey(parsed.sessionId, parsed.messageId), parsed)
  }

  async copyRevertPoints(
    fromSessionId: string,
    toSessionId: string,
    messageIds: ReadonlySet<string>,
  ): Promise<void> {
    for (const point of this.listRevertPoints(fromSessionId)) {
      if (!messageIds.has(point.messageId)) continue
      await this.writeRevertPoint({ ...point, sessionId: toSessionId })
    }
  }

  private async deleteRevertPoints(sessionId: string): Promise<void> {
    for (const [key, point] of this.sessionRevertPoints.entries()) {
      if (point.sessionId === sessionId) await this.sessionRevertPoints.delete(key)
    }
  }

  /** 仅清理尚未提交成员关系的会话附属数据；已提交成员关系不可删除。 */
  async deleteUncommittedSessionArtifacts(sessionId: string): Promise<void> {
    if (this.sessions.get(sessionId) !== undefined) {
      throw new Error('cannot clean artifacts of committed session ' + sessionId)
    }
    await this.sessionAdapterConfigs.delete(sessionId)
    await this.sessionAdapterResumeHandles.delete(sessionId)
    await this.deleteRevertPoints(sessionId)
  }

  /** 启动清理：删除没有主成员记录的孤立配置、恢复句柄、回退点与归档批次。 */
  async cleanupOrphanArtifacts(): Promise<void> {
    const members = new Set([...this.sessions.entries()].map(([sessionId]) => sessionId))
    for (const [sessionId] of this.sessionAdapterConfigs.entries()) {
      if (!members.has(sessionId)) await this.sessionAdapterConfigs.delete(sessionId)
    }
    for (const [sessionId] of this.sessionAdapterResumeHandles.entries()) {
      if (!members.has(sessionId)) await this.sessionAdapterResumeHandles.delete(sessionId)
    }
    for (const [key, point] of this.sessionRevertPoints.entries()) {
      if (!members.has(point.sessionId)) await this.sessionRevertPoints.delete(key)
    }
    for (const [checkoutId] of this.checkoutArchiveBatches.entries()) {
      if (this.checkouts.get(checkoutId) === undefined)
        await this.checkoutArchiveBatches.delete(checkoutId)
    }
  }

  async bindSessionCheckout(
    sessionId: string,
    checkoutId: string,
    createdAt: number,
  ): Promise<void> {
    if (this.checkouts.get(checkoutId) === undefined)
      throw new Error('unknown checkout ' + checkoutId)
    await this.serializeMembership(async () => {
      const existing = this.sessions.get(sessionId)
      if (existing !== undefined)
        throw new Error(
          'session ' + sessionId + ' already belongs to checkout ' + existing.checkout_id,
        )
      if (isEarlyStageHubAdapterSessionId(sessionId)) {
        throw new Error(
          'cannot bind a Hub adapter session through native checkout binding: ' + sessionId,
        )
      }
      const record = parseSchema(
        storedSessionRecordSchema,
        {
          checkout_id: checkoutId,
          adapter_type: null,
          adapter_id: null,
          origin: null,
          created_at: createdAt,
        },
        'session record',
      )
      await this.sessions.put(sessionId, record)
    })
  }

  checkoutOfSession(sessionId: string): CheckoutRecord | undefined {
    const record = this.sessions.get(sessionId)
    return record === undefined ? undefined : this.checkout(record.checkout_id)
  }

  sessionIdsOfCheckout(checkoutId: string): string[] {
    return [...this.sessions.entries()]
      .filter(([, record]) => record.checkout_id === checkoutId)
      .toSorted(
        ([leftId, left], [rightId, right]) =>
          left.created_at - right.created_at || leftId.localeCompare(rightId),
      )
      .map(([sessionId]) => sessionId)
  }

  listCheckouts(): CheckoutRecord[] {
    return [...this.checkouts.entries()]
      .map(([, record]) => parseSchema(checkoutRecordSchema, record, 'checkout record'))
      .toSorted((left, right) => left.createdAt - right.createdAt)
  }

  checkout(id: string): CheckoutRecord | undefined {
    const record = this.checkouts.get(id)
    return record === undefined
      ? undefined
      : parseSchema(checkoutRecordSchema, record, 'checkout record')
  }

  storedCheckouts(): [string, StoredCheckoutRecord][] {
    return [...this.checkouts.entries()]
  }

  async putCheckout(record: CheckoutRecord): Promise<void> {
    await this.checkouts.put(
      record.id,
      parseSchema(checkoutRecordSchema, record, 'checkout record'),
    )
  }

  /** 只删除确认没有任何成员的 Checkout；不级联删除会话数据。 */
  async deleteEmptyCheckout(id: string): Promise<boolean> {
    return await this.serializeMembership(async () => {
      if ([...this.sessions.entries()].some(([, record]) => record.checkout_id === id)) return false
      await this.checkoutArchiveBatches.delete(id)
      return await this.checkouts.delete(id)
    })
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
