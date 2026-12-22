/**
 * 阅读统计的存储层：一个独立的 SQLite 文件，不与会话数据共用。
 *
 * 统计是可丢弃的派生数据，只保留当前结构版本。应用标记和版本不是当前值时重置全部表，
 * 版本高于插件支持的库拒绝打开。
 *
 * @module host/db
 */

import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'

/**
 * 插件私有库的结构标记，写在 SQLite 的 application_id 里。
 * 只有带这个标记的库才按本插件的版本号解释 user_version。
 */
export const STRUCTURE_APPLICATION_ID = 0x48544b31

/** 当前表结构版本；结构变化时递增，旧版本数据库会重置。 */
export const SCHEMA_VERSION = 2

/** 当前表结构。 */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS block_read_states (
  session_id TEXT NOT NULL,
  message_key TEXT NOT NULL,
  block_index INTEGER NOT NULL CHECK (block_index >= 0),
  huks INTEGER NOT NULL CHECK (huks > 0),
  min_top REAL NOT NULL CHECK (min_top >= 0 AND min_top <= 1),
  max_bottom REAL NOT NULL CHECK (max_bottom >= 0 AND max_bottom <= 1 AND max_bottom >= min_top),
  first_exposed_ms INTEGER NOT NULL DEFAULT 0 CHECK (first_exposed_ms >= 0),
  reread_exposed_ms INTEGER NOT NULL DEFAULT 0 CHECK (reread_exposed_ms >= 0),
  revisits INTEGER NOT NULL DEFAULT 0 CHECK (revisits >= 0),
  last_at INTEGER NOT NULL,
  last_run_id TEXT NOT NULL,
  PRIMARY KEY (session_id, message_key, block_index)
);
CREATE INDEX IF NOT EXISTS block_read_states_last_at ON block_read_states(last_at);

CREATE TABLE IF NOT EXISTS reading_metric_buckets (
  bucket_start_ms INTEGER PRIMARY KEY CHECK (bucket_start_ms >= 0 AND bucket_start_ms % 300000 = 0),
  read_huks REAL NOT NULL DEFAULT 0,
  reread_huks REAL NOT NULL DEFAULT 0,
  typed_huks INTEGER NOT NULL DEFAULT 0,
  first_read_ms INTEGER NOT NULL DEFAULT 0,
  reread_ms INTEGER NOT NULL DEFAULT 0,
  typing_ms INTEGER NOT NULL DEFAULT 0,
  revisits INTEGER NOT NULL DEFAULT 0,
  switches INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS viewed_sessions (
  session_id TEXT PRIMARY KEY,
  last_viewed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS viewed_sessions_last_viewed_at ON viewed_sessions(last_viewed_at);

CREATE TABLE IF NOT EXISTS cache_output_manifest (
  session_id TEXT PRIMARY KEY,
  revision TEXT NOT NULL,
  title TEXT
);

CREATE TABLE IF NOT EXISTS cache_output_huk_days (
  session_id TEXT NOT NULL,
  day_start_ms INTEGER NOT NULL CHECK (day_start_ms >= 0 AND day_start_ms % 86400000 = 0),
  huks INTEGER NOT NULL CHECK (huks > 0),
  messages INTEGER NOT NULL CHECK (messages > 0),
  PRIMARY KEY (session_id, day_start_ms)
);
CREATE INDEX IF NOT EXISTS cache_output_huk_days_day_start_ms ON cache_output_huk_days(day_start_ms);

CREATE TABLE IF NOT EXISTS metric_batches (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS metric_batches_at ON metric_batches(at);
`

/** 丢弃这个统计库里所有用户表，也兼容更早的未知表名。 */
function dropAllTables(db: DatabaseSync): void {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
  const rowSchema = z.object({ name: z.string() })
  for (const row of rows) {
    const { name } = rowSchema.parse(row)
    db.exec(`DROP TABLE IF EXISTS "${name.replaceAll('"', '""')}"`)
  }
}

function readAppId(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA application_id').get()
  const value = row?.['application_id']
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error('human-tokens: 无法读取数据库的 application_id')
  }
  return value
}

function readVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get()
  const value = row?.['user_version']
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error('human-tokens: 无法读取数据库的 user_version')
  }
  return value
}

function versionTooHigh(version: number, target: number): Error {
  return new Error(
    `human-tokens: 数据库结构版本 ${version} 高于当前插件支持的 ${target}，请升级插件；如需回到旧版本请先恢复备份`,
  )
}

function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK')
  } catch {
    /* 事务可能已被 SQLite 自动回滚 */
  }
}

/** 等待若干毫秒。openDatabase 是同步接口，这里只能用阻塞等待。 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function isSqliteBusy(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const errcode: unknown = Reflect.get(error, 'errcode')
  return typeof errcode === 'number' && (errcode & 0xff) === 5
}

const WAL_RETRY_ATTEMPTS = 100
const WAL_RETRY_DELAY_MS = 50

function enableWal(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA journal_mode').get()
  if (row?.['journal_mode'] === 'wal') return
  for (let attempt = 1; ; attempt += 1) {
    try {
      db.exec('PRAGMA journal_mode = WAL')
      return
    } catch (error) {
      if (!isSqliteBusy(error) || attempt >= WAL_RETRY_ATTEMPTS) throw error
      sleepSync(WAL_RETRY_DELAY_MS)
    }
  }
}

function assertSupportedVersion(db: DatabaseSync): void {
  if (readAppId(db) !== STRUCTURE_APPLICATION_ID) return
  const version = readVersion(db)
  if (version > SCHEMA_VERSION) throw versionTooHigh(version, SCHEMA_VERSION)
}

/**
 * 初始化或重置结构。
 * @param db - 已打开的连接。
 */
function initializeStructure(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const appId = readAppId(db)
    if (appId !== 0 && appId !== STRUCTURE_APPLICATION_ID) {
      throw new Error(`human-tokens: 数据库 application_id ${appId} 不属于本插件`)
    }
    if (appId === STRUCTURE_APPLICATION_ID) {
      const version = readVersion(db)
      if (version > SCHEMA_VERSION) throw versionTooHigh(version, SCHEMA_VERSION)
      if (version === SCHEMA_VERSION) {
        db.exec('COMMIT')
        return
      }
      if (version < 1) {
        throw new Error(`human-tokens: 数据库结构版本 ${version} 无效，库已损坏`)
      }
    }
    dropAllTables(db)
    db.exec(SCHEMA)
    db.exec(`PRAGMA application_id = ${STRUCTURE_APPLICATION_ID}`)
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    db.exec('COMMIT')
  } catch (error) {
    rollbackQuietly(db)
    throw error
  }
}

/**
 * 数据库文件的默认位置。放在 DSH 家目录的 data 分类下，与 DSH 自己的库分开。
 * @returns 绝对路径。
 */
export function defaultDatabasePath(): string {
  const home = process.env['DSH_HOME']?.trim() || join(homedir(), '.dsh')
  return join(home, 'data', 'human-tokens.db')
}

/**
 * 打开数据库，确认结构版本；版本不同时重建表。目录不存在时创建，库文件不存在时新建。
 * @param path - 数据库文件路径。
 * @returns 已打开的连接。
 */
export function openDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  let db: DatabaseSync | undefined
  try {
    if (path !== ':memory:' && existsSync(path)) {
      const probe = new DatabaseSync(path, { readOnly: true })
      try {
        probe.exec('PRAGMA busy_timeout = 5000')
        assertSupportedVersion(probe)
      } finally {
        probe.close()
      }
    }
    db = new DatabaseSync(path)
    db.exec('PRAGMA busy_timeout = 5000')
    initializeStructure(db)
    enableWal(db)
    return db
  } catch (error) {
    db?.close()
    if (error instanceof Error) {
      throw new Error(`human-tokens: 打开数据库 ${path} 失败：${error.message}`, { cause: error })
    }
    throw error
  }
}
