/**
 * 阅读统计的存储层：一个独立的 SQLite 文件，不与会话数据共用。
 *
 * 统计数据的写入频率远高于会话数据，且可以随时丢弃，因此单独一个库，避免与 DSH 主库争用写锁。
 *
 * @module host/db
 */

import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * 插件私有库的结构标记，写在 SQLite 的 application_id 里。
 * 历史实现曾用 user_version 记录 2 和 3，后来停用；只有带这个标记的库才按本版本体系解释 user_version。
 */
export const STRUCTURE_APPLICATION_ID = 0x48544b31

/** 基线结构版本，后续迁移从基线加一开始编号。 */
export const BASELINE_VERSION = 1

/**
 * 基线结构，版本 1。各表分工：`blocks` 按内容身份存段落累计与完成状态，`sessions` 与 `session_days`
 * 存会话维度贡献，`days` 存日汇总，`slots` 存 5 分钟桶，`batches` 存已处理的批次，
 * `messages` 保证一条消息只计一次，`produced_messages` 记录见过的 AI 产出量。
 * 稳定的基线不再修改；后续结构变化追加到 MIGRATIONS，新旧库都按顺序执行迁移。
 * 新库初始化时执行基线建表，再运行全部迁移，保证结构与迁移后的旧库一致。
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS blocks (
  key TEXT PRIMARY KEY,
  message_key TEXT NOT NULL,
  chars INTEGER NOT NULL,
  read_chars INTEGER NOT NULL DEFAULT 0,
  completed INTEGER NOT NULL DEFAULT 0,
  completed_chars INTEGER NOT NULL DEFAULT 0,
  revisits INTEGER NOT NULL DEFAULT 0,
  first_seen_day TEXT NOT NULL,
  last_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS blocks_message ON blocks(message_key);
CREATE INDEX IF NOT EXISTS blocks_last_at ON blocks(last_at);

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  project TEXT NOT NULL DEFAULT '',
  last_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_last_at ON sessions(last_at);
CREATE INDEX IF NOT EXISTS sessions_project ON sessions(project);

-- 会话贡献按天保留，排行只查询近两周的日期行
CREATE TABLE IF NOT EXISTS session_days (
  session_id TEXT NOT NULL,
  day TEXT NOT NULL,
  read_chars INTEGER NOT NULL DEFAULT 0,
  completed_chars INTEGER NOT NULL DEFAULT 0,
  messages INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, day)
);
CREATE INDEX IF NOT EXISTS session_days_day ON session_days(day);
CREATE INDEX IF NOT EXISTS session_days_last_at ON session_days(last_at);

-- 消息去重单独一张表：blocks 会被清理，而一条消息只应计一次
CREATE TABLE IF NOT EXISTS messages (
  message_key TEXT PRIMARY KEY,
  first_seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_at ON messages(first_seen_at);

-- AI 产出按消息取历史最大值，单独成表所以不随段落清理而丢失
CREATE TABLE IF NOT EXISTS produced_messages (
  message_key TEXT PRIMARY KEY,
  chars INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS days (
  day TEXT PRIMARY KEY,
  read_chars INTEGER NOT NULL DEFAULT 0,
  completed_chars INTEGER NOT NULL DEFAULT 0,
  reread_chars INTEGER NOT NULL DEFAULT 0,
  typed_chars INTEGER NOT NULL DEFAULT 0,
  active_read_ms INTEGER NOT NULL DEFAULT 0,
  active_reread_ms INTEGER NOT NULL DEFAULT 0,
  active_typing_ms INTEGER NOT NULL DEFAULT 0,
  messages INTEGER NOT NULL DEFAULT 0,
  revisits INTEGER NOT NULL DEFAULT 0,
  switches INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS slots (
  day TEXT NOT NULL,
  slot INTEGER NOT NULL,
  read_chars INTEGER NOT NULL DEFAULT 0,
  reread_chars INTEGER NOT NULL DEFAULT 0,
  typed_chars INTEGER NOT NULL DEFAULT 0,
  active_read_ms INTEGER NOT NULL DEFAULT 0,
  active_reread_ms INTEGER NOT NULL DEFAULT 0,
  active_typing_ms INTEGER NOT NULL DEFAULT 0,
  switches INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, slot)
);

CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS batches_at ON batches(at);
`

/** 一次结构迁移。版本号从基线加一开始连续递增。 */
export interface Migration {
  readonly version: number
  /** 迁移用途，写入错误信息，便于定位失败的是哪一步。 */
  readonly name: string
  /** 在独立事务里执行；抛错会回滚这一步且不推进版本号。 */
  up: (db: DatabaseSync) => void
}

/**
 * 有序迁移列表。结构变化时追加条目，版本号连续递增。
 * SQLite 删列从 3.35 起可用；需要重排列时用「建新表、复制、删旧表、改名」的写法。
 * 迁移只向前，不写回退；旧版本插件打开更高版本的库会拒绝启动，避免写坏新结构。
 * 当前结构没有外键；将来引入外键后，涉及重建表的迁移需要先扩展执行器，
 * 因为 node:sqlite 默认开启 foreign_keys，且事务内的开关不生效。
 */
export const MIGRATIONS: readonly Migration[] = []

/** 当前结构版本，等于基线加迁移条数。 */
export const SCHEMA_VERSION = BASELINE_VERSION + MIGRATIONS.length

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

/**
 * 判断错误是不是 SQLite 的 SQLITE_BUSY。
 * @param error - 捕获到的值。
 * @returns 是否忙锁错误。
 */
function isSqliteBusy(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const errcode: unknown = Reflect.get(error, 'errcode')
  return typeof errcode === 'number' && (errcode & 0xff) === 5
}

/** 首次切换 WAL 需要的重试次数与间隔；journal_mode 语句不走 busy_timeout，只能自己重试。 */
const WAL_RETRY_ATTEMPTS = 100
const WAL_RETRY_DELAY_MS = 50

/**
 * 把连接切到 WAL。已经是 WAL 时跳过；转换需要排他锁，另一个进程持有事务或读锁时
 * SQLite 会立即报 SQLITE_BUSY，这里有限次重试，总等待时间大约是连接忙等超时。
 * @param db - 数据库连接。
 */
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

function validateMigrations(migrations: readonly Migration[]): void {
  for (const [index, migration] of migrations.entries()) {
    if (migration.version !== BASELINE_VERSION + 1 + index) {
      throw new Error(
        `human-tokens: 迁移版本必须从 ${BASELINE_VERSION + 1} 开始连续递增，第 ${index + 1} 条是 ${migration.version}`,
      )
    }
  }
}

/**
 * 校验已初始化库的版本不超过当前代码支持的上限；未标记的库没有版本体系，跳过。
 * @param db - 数据库连接。
 */
function assertSupportedVersion(db: DatabaseSync): void {
  if (readAppId(db) !== STRUCTURE_APPLICATION_ID) return
  const version = readVersion(db)
  if (version > SCHEMA_VERSION) throw versionTooHigh(version, SCHEMA_VERSION)
}
/**
 * 在写锁内确认库已按本插件版本体系初始化：标记不是本插件时视为首次打开或版本体系之前的旧库，
 * 执行基线建表并写入标记与基线版本；标记已经是本插件时校验版本区间，不做任何结构写入。
 * @param db - 已打开的连接。
 */
function initializeStructure(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const target = SCHEMA_VERSION
    if (readAppId(db) === STRUCTURE_APPLICATION_ID) {
      const version = readVersion(db)
      if (version > target) throw versionTooHigh(version, target)
      if (version < BASELINE_VERSION) {
        throw new Error(
          `human-tokens: 数据库结构版本 ${version} 低于基线 ${BASELINE_VERSION}，库已损坏`,
        )
      }
    } else {
      db.exec(SCHEMA)
      db.exec(`PRAGMA application_id = ${STRUCTURE_APPLICATION_ID}`)
      db.exec(`PRAGMA user_version = ${BASELINE_VERSION}`)
    }
    db.exec('COMMIT')
  } catch (error) {
    rollbackQuietly(db)
    throw error
  }
}

/**
 * 按版本顺序执行待应用的迁移，每条迁移单独一个事务，拿到写锁后重新读取版本号，
 * 所以多个进程同时启动也只会有一条执行迁移。失败回滚当前这条，数据库保持之前的版本。
 * @param db - 已初始化结构标记的连接。
 * @param migrations - 迁移列表，测试可以换成自定义迁移。
 */
export function applyMigrations(
  db: DatabaseSync,
  migrations: readonly Migration[] = MIGRATIONS,
): void {
  validateMigrations(migrations)
  if (readAppId(db) !== STRUCTURE_APPLICATION_ID) {
    throw new Error('human-tokens: 数据库尚未初始化结构标记')
  }
  const target = BASELINE_VERSION + migrations.length
  for (const migration of migrations) {
    try {
      db.exec('BEGIN IMMEDIATE')
    } catch (error) {
      throw new Error(`human-tokens: 迁移 ${migration.version}（${migration.name}）无法开始事务`, {
        cause: error,
      })
    }
    let pending = false
    try {
      if (readAppId(db) !== STRUCTURE_APPLICATION_ID) {
        throw new Error('human-tokens: 数据库尚未初始化结构标记')
      }
      const version = readVersion(db)
      if (version > target) throw versionTooHigh(version, target)
      if (version < BASELINE_VERSION) {
        throw new Error(
          `human-tokens: 数据库结构版本 ${version} 低于基线 ${BASELINE_VERSION}，库已损坏`,
        )
      }
      pending = version < migration.version
    } catch (error) {
      rollbackQuietly(db)
      throw error
    }
    if (!pending) {
      db.exec('COMMIT')
      continue
    }
    try {
      migration.up(db)
      db.exec(`PRAGMA user_version = ${migration.version}`)
      db.exec('COMMIT')
    } catch (error) {
      rollbackQuietly(db)
      throw new Error(
        `human-tokens: 迁移 ${migration.version}（${migration.name}）失败，数据库保持旧版本`,
        { cause: error },
      )
    }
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
 * 打开数据库、确认结构版本并应用迁移。目录不存在时创建，库文件不存在时新建。
 * 已有文件先用只读连接预检版本，高于支持的版本会在任何写入前拒绝；
 * 基线建表与迁移都在写事务里完成，成功后才切换到 WAL。
 * @param path - 数据库文件路径。
 * @returns 已打开的连接。
 */
export function openDatabase(path: string): DatabaseSync {
  // 内存库没有父目录可建，也没有文件可预检。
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
    applyMigrations(db)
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
