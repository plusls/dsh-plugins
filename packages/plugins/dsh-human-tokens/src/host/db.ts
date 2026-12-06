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

/** 当前的表结构版本，写在 SQLite 的 user_version 里。 */
const SCHEMA_VERSION = 3

/**
 * 建表语句。四张表各管一件事：
 * `blocks` 存每个段落的累计与去重依据，`days` 存日汇总，`slots` 存 5 分钟桶，`batches` 存已处理的批次。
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
  round_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  project TEXT NOT NULL DEFAULT '',
  first_seen_day TEXT NOT NULL,
  last_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS blocks_message ON blocks(message_key);
CREATE INDEX IF NOT EXISTS blocks_last_at ON blocks(last_at);
CREATE INDEX IF NOT EXISTS blocks_session ON blocks(session_id);
CREATE INDEX IF NOT EXISTS blocks_project ON blocks(project);

-- 消息去重单独一张表：blocks 会被清理，而一条消息只应计一次
CREATE TABLE IF NOT EXISTS messages (
  message_key TEXT PRIMARY KEY,
  first_seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_at ON messages(first_seen_at);

CREATE TABLE IF NOT EXISTS days (
  day TEXT PRIMARY KEY,
  read_chars INTEGER NOT NULL DEFAULT 0,
  completed_chars INTEGER NOT NULL DEFAULT 0,
  miss_chars INTEGER NOT NULL DEFAULT 0,
  typed_chars INTEGER NOT NULL DEFAULT 0,
  visible_ms INTEGER NOT NULL DEFAULT 0,
  messages INTEGER NOT NULL DEFAULT 0,
  revisits INTEGER NOT NULL DEFAULT 0,
  switches INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS slots (
  day TEXT NOT NULL,
  slot INTEGER NOT NULL,
  read_chars INTEGER NOT NULL DEFAULT 0,
  typed_chars INTEGER NOT NULL DEFAULT 0,
  visible_ms INTEGER NOT NULL DEFAULT 0,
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
 * 把旧版本的库补齐到当前结构。只处理已存在的库；新库由建表语句直接建成当前形状。
 * @param db - 数据库连接。
 * @param from - 升级前的版本号，0 表示新建。
 */
function migrate(db: DatabaseSync, from: number): void {
  if (from === 0 || from >= SCHEMA_VERSION) return
  if (from < 3) {
    // 早期版本没有会话与项目维度，已存在的行留空，接下来的上报会补上。
    db.exec("ALTER TABLE blocks ADD COLUMN session_id TEXT NOT NULL DEFAULT ''")
    db.exec("ALTER TABLE blocks ADD COLUMN project TEXT NOT NULL DEFAULT ''")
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
 * 打开数据库并建表。目录不存在时创建。
 * 表结构版本不匹配时直接抛错，不做自动迁移——统计数据的价值低于数据的正确性。
 * @param path - 数据库文件路径。
 * @returns 已打开并完成建表的连接。
 */
export function openDatabase(path: string): DatabaseSync {
  // 内存库没有父目录可建。
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
  const version = row?.user_version ?? 0
  if (version > SCHEMA_VERSION) {
    db.close()
    throw new Error(`human-tokens: 数据库版本 ${version} 高于代码支持的 ${SCHEMA_VERSION}`)
  }
  // 先补齐旧表缺的列，再执行建表与索引：索引语句会引用这些列。
  migrate(db, version)
  db.exec(SCHEMA)
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
  return db
}