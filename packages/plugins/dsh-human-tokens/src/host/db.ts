/**
 * 阅读统计的存储层：一个独立的 SQLite 文件，不与会话数据共用。
 *
 * 统计数据的写入频率远高于会话数据，且可以随时丢弃，因此单独一个库，避免与 DSH 主库争用写锁。
 *
 * @module host/db
 */

import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * 建表语句。各表分工：`blocks` 按内容身份存段落累计与完成状态，`sessions` 与 `session_days` 存会话维度贡献，
 * `days` 存日汇总，`slots` 存 5 分钟桶，`batches` 存已处理的批次，
 * `messages` 保证一条消息只计一次，`produced_messages` 记录见过的 AI 产出量。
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

/**
 * 数据库文件的默认位置。放在 DSH 家目录的 data 分类下，与 DSH 自己的库分开。
 * @returns 绝对路径。
 */
export function defaultDatabasePath(): string {
  const home = process.env['DSH_HOME']?.trim() || join(homedir(), '.dsh')
  return join(home, 'data', 'human-tokens.db')
}

/** 后续版本新增的列，缺了说明这是旧结构留下的库。每次加列都要登记在这里。 */
const REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  days: ['reread_chars', 'active_read_ms', 'active_reread_ms', 'active_typing_ms'],
  slots: ['reread_chars', 'active_read_ms', 'active_reread_ms', 'active_typing_ms'],
  sessions: ['project', 'last_at'],
  session_days: ['session_id', 'day', 'read_chars', 'completed_chars', 'messages', 'last_at'],
}

/** 已经废弃的列，出现就说明是旧结构，提示删库重建。 */
const OBSOLETE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  blocks: ['round_id', 'session_id', 'project'],
}

function schemaError(path: string, cause?: unknown): Error {
  const message = `human-tokens: 无法在 ${path} 上建立表结构。如果这是旧版本留下的库，删除该文件后重新开始`
  return cause === undefined ? new Error(message) : new Error(message, { cause })
}

/**
 * 校验已有表的列是否齐全。CREATE TABLE IF NOT EXISTS 不会给旧表补列，
 * 不迁移的约定下只能在这里识别，否则会在第一次查询时才报列名错误。
 * @param db - 已建表的连接。
 * @param path - 库文件路径，用于报错提示。
 */
function assertColumns(db: DatabaseSync, path: string): void {
  for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
    const names = new Set(db.prepare(`PRAGMA table_info(${table})`).all()
      .map(row => row['name'])
      .filter(name => typeof name === 'string'))
    if (columns.some(column => !names.has(column))) throw schemaError(path)
  }
  for (const [table, columns] of Object.entries(OBSOLETE_COLUMNS)) {
    const names = new Set(db.prepare(`PRAGMA table_info(${table})`).all()
      .map(row => row['name'])
      .filter(name => typeof name === 'string'))
    if (columns.some(column => names.has(column))) throw schemaError(path)
  }
}

/**
 * 打开数据库并建表。目录不存在时创建，库文件不存在时新建。
 *
 * 不做结构迁移：建表语句都是 IF NOT EXISTS，已有的库按原样使用；缺列由
 * assertColumns 识别并提示删库重建。改动表结构时删掉库文件重来，统计数据的价值不值得维护升级路径。
 * @param path - 数据库文件路径。
 * @returns 已打开并完成建表的连接。
 */
export function openDatabase(path: string): DatabaseSync {
  // 内存库没有父目录可建。
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  try {
    db.exec(SCHEMA)
    assertColumns(db, path)
  } catch (error) {
    // 建表或列校验失败时先关掉连接，错误里带上路径，用户才知道该删哪个文件。
    db.close()
    throw schemaError(path, error)
  }
  return db
}
