/** 关系、归属与 adapter 会话状态：只经 DSH storage domain 持久化无法从 Session 日志推导的事实。 */

import type { Context } from '@deepseek-ai/cordis'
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
  adapterSessionRecordSchema,
  birthRecordSchema,
  dependencyRecordSchema,
  migrationRecordSchema,
  sessionArchiveBatchSchema,
  sessionGroupMemberSchema,
  sessionRevertPointSchema,
  storedSessionAdapterConfigSchema,
  storedSessionAdapterResumeHandleSchema,
  type AdapterSessionRecord,
  type BirthRecord,
  type DependencyRecord,
  type MigrationRecord,
  type SessionAdapterConfig,
  type SessionArchiveBatchRecord,
  type SessionGroupMemberRecord,
  type SessionOrigin,
  type SessionRevertPoint,
  type StoredSessionAdapterConfig,
  type StoredSessionAdapterResumeHandle,
} from '../shared/schema/storage.ts'
import {
  legacyCheckoutArchiveBatchSchema,
  legacyCheckoutRecordSchema,
  legacyStoredSessionRecordSchema,
  type LegacyCheckoutArchiveBatch,
  type LegacyCheckoutRecord,
  type LegacyStoredSessionRecord,
} from './legacy-storage.ts'
import { HUB_MIGRATIONS } from './migrations.ts'

export type {
  AdapterSessionRecord,
  BirthRecord,
  DependencyRecord,
  SessionRevertPoint,
  SessionAdapterConfig,
  SessionArchiveBatchRecord,
  SessionGroupMemberRecord,
  SessionOrigin,
}

export const hubDomainSpec = defineDomain({
  name: 'agent_hub',
  version: 9,
  // v7 与 v8 都可由 v9 schema 解码；v9 迁移只跑一次，之后旧表清空。
  compatibleVersions: [7, 8],
  tables: {
    births: domainTable<string, BirthRecord>(birthRecordSchema),
    dependencies: domainTable<string, DependencyRecord>(dependencyRecordSchema),
    migrations: domainTable<string, MigrationRecord>(migrationRecordSchema),
    session_group_members: domainTable<string, SessionGroupMemberRecord>(sessionGroupMemberSchema),
    session_archive_batches: domainTable<string, SessionArchiveBatchRecord>(
      sessionArchiveBatchSchema,
    ),
    adapter_sessions: domainTable<string, AdapterSessionRecord>(adapterSessionRecordSchema),
    session_adapter_configs: domainTable<string, StoredSessionAdapterConfig>(
      storedSessionAdapterConfigSchema,
    ),
    session_adapter_resume_handles: domainTable<string, StoredSessionAdapterResumeHandle>(
      storedSessionAdapterResumeHandleSchema,
    ),
    session_revert_points: domainTable<string, SessionRevertPoint>(sessionRevertPointSchema),
    // 仅用于一次性迁移读取；v9 完成迁移后这些表为空。
    checkouts: domainTable<string, LegacyCheckoutRecord>(legacyCheckoutRecordSchema),
    checkout_archive_batches: domainTable<string, LegacyCheckoutArchiveBatch>(
      legacyCheckoutArchiveBatchSchema,
    ),
    sessions: domainTable<string, LegacyStoredSessionRecord>(legacyStoredSessionRecordSchema),
  },
})

export type HubDomain = Domain<typeof hubDomainSpec>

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
  private readonly migrations: KvTable<string, MigrationRecord>
  private readonly sessionGroupMembers: KvTable<string, SessionGroupMemberRecord>
  private readonly sessionArchiveBatches: KvTable<string, SessionArchiveBatchRecord>
  private readonly adapterSessions: KvTable<string, AdapterSessionRecord>
  private readonly sessionAdapterConfigs: KvTable<string, StoredSessionAdapterConfig>
  private readonly sessionAdapterResumeHandles: KvTable<string, StoredSessionAdapterResumeHandle>
  private readonly sessionRevertPoints: KvTable<string, SessionRevertPoint>
  private membershipTail: Promise<unknown> = Promise.resolve()

  constructor(domain: HubDomain) {
    this.domain = domain
    this.births = domain.table('births')
    this.dependencies = domain.table('dependencies')
    this.migrations = domain.table('migrations')
    this.sessionGroupMembers = domain.table('session_group_members')
    this.sessionArchiveBatches = domain.table('session_archive_batches')
    this.adapterSessions = domain.table('adapter_sessions')
    this.sessionAdapterConfigs = domain.table('session_adapter_configs')
    this.sessionAdapterResumeHandles = domain.table('session_adapter_resume_handles')
    this.sessionRevertPoints = domain.table('session_revert_points')
  }

  /** 运行尚未应用的域迁移；每个迁移成功后写迁移表，失败时下次启动会重试。 */
  async migrate(ctx: Context): Promise<void> {
    const applied = new Set(this.migrations.keys())
    for (const migration of HUB_MIGRATIONS) {
      if (applied.has(migration.id)) continue
      await migration.apply(this.domain, ctx)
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

  /** 列出所有 adapter 会话的身份，包含冷会话。 */
  listAdapterSessions(): HubSessionAdapter[] {
    return [...this.adapterSessions.entries()]
      .map(([sessionId, record]) => ({
        sessionId,
        adapterType: record.adapterType,
        adapterId: record.adapterId,
      }))
      .toSorted((left, right) => left.sessionId.localeCompare(right.sessionId))
  }

  adapterSession(sessionId: string): AdapterSessionRecord | undefined {
    return this.adapterSessions.get(sessionId)
  }

  async writeAdapterSession(
    sessionId: string,
    input: {
      readonly adapterType: string
      readonly adapterId: string
      readonly origin: SessionOrigin
      readonly createdAt: number
    },
  ): Promise<void> {
    await this.serializeMembership(async () => {
      if (this.adapterSessions.get(sessionId) !== undefined) {
        throw new Error('session ' + sessionId + ' already has an adapter session record')
      }
      const record = parseSchema(
        adapterSessionRecordSchema,
        {
          adapterType: input.adapterType,
          adapterId: input.adapterId,
          origin: input.origin,
          createdAt: input.createdAt,
        },
        'adapter session record',
      )
      await this.adapterSessions.put(sessionId, record)
    })
  }

  /** 撤销本次创建提交的主记录；仅用于创建在发布完成前失败的回滚。 */
  async deleteAdapterSession(sessionId: string): Promise<void> {
    await this.serializeMembership(async () => {
      await this.adapterSessions.delete(sessionId)
    })
  }

  /** 组关系写入串行化：检查与写入在同一临界区，避免并发提交互相覆盖。 */
  serializeMembership<T>(task: () => Promise<T>): Promise<T> {
    const next = this.membershipTail.then(task, task)
    this.membershipTail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  sessionGroupParentOf(sessionId: string): string | undefined {
    return this.sessionGroupMembers.get(sessionId)?.parentSessionId
  }

  listSessionGroupMembers(): readonly {
    readonly sessionId: string
    readonly parentSessionId: string
  }[] {
    return [...this.sessionGroupMembers.entries()].map(([sessionId, record]) => ({
      sessionId,
      parentSessionId: record.parentSessionId,
    }))
  }

  directChildrenOf(parentSessionId: string): string[] {
    return [...this.sessionGroupMembers.entries()]
      .filter(([, record]) => record.parentSessionId === parentSessionId)
      .map(([sessionId]) => sessionId)
      .toSorted()
  }

  async setSessionGroupParent(sessionId: string, parentSessionId: string): Promise<void> {
    await this.serializeMembership(async () => {
      if (sessionId === parentSessionId) throw new Error('a session cannot govern itself')
      const record = parseSchema(
        sessionGroupMemberSchema,
        { parentSessionId },
        'session group member',
      )
      await this.sessionGroupMembers.put(sessionId, record)
    })
  }

  async clearSessionGroupParent(sessionId: string): Promise<void> {
    await this.serializeMembership(async () => {
      await this.sessionGroupMembers.delete(sessionId)
    })
  }

  archiveBatchOf(sessionId: string): SessionArchiveBatchRecord | undefined {
    return this.sessionArchiveBatches.get(sessionId)
  }

  async setArchiveBatch(sessionId: string, childSessionIds: readonly string[]): Promise<void> {
    const record = parseSchema(
      sessionArchiveBatchSchema,
      { childSessionIds: [...childSessionIds] },
      'session archive batch',
    )
    await this.sessionArchiveBatches.put(sessionId, record)
  }

  async clearArchiveBatch(sessionId: string): Promise<void> {
    await this.sessionArchiveBatches.delete(sessionId)
  }

  /** 一次写入删除多个归档批次行；恢复失败时不留下部分删除。 */
  async clearArchiveBatches(sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length === 0) return
    await this.sessionArchiveBatches.deleteMany(sessionIds)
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

  /** 仅清理尚未提交 adapter 会话记录的附属数据；已提交会话不可删除。 */
  async deleteUncommittedSessionArtifacts(sessionId: string): Promise<void> {
    if (this.adapterSessions.get(sessionId) !== undefined) {
      throw new Error('cannot clean artifacts of committed session ' + sessionId)
    }
    await this.sessionAdapterConfigs.delete(sessionId)
    await this.sessionAdapterResumeHandles.delete(sessionId)
    await this.deleteRevertPoints(sessionId)
  }

  /** 启动清理：删除没有 adapter 会话记录的孤立配置、恢复句柄与回退点。 */
  async cleanupOrphanArtifacts(): Promise<void> {
    const members = new Set(this.adapterSessions.keys())
    for (const [sessionId] of this.sessionAdapterConfigs.entries()) {
      if (!members.has(sessionId)) await this.sessionAdapterConfigs.delete(sessionId)
    }
    for (const [sessionId] of this.sessionAdapterResumeHandles.entries()) {
      if (!members.has(sessionId)) await this.sessionAdapterResumeHandles.delete(sessionId)
    }
    for (const [key, point] of this.sessionRevertPoints.entries()) {
      if (!members.has(point.sessionId)) await this.sessionRevertPoints.delete(key)
    }
  }
}
