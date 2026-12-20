import { describe, expect, it } from 'vitest'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  applyMigrations,
  BASELINE_VERSION,
  openDatabase,
  SCHEMA_VERSION,
  STRUCTURE_APPLICATION_ID,
} from '../src/host/db.ts'

function tempPath(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'human-tokens-'))
  return {
    path: join(dir, 'human-tokens.db'),
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function pragmaValue(db: DatabaseSync, name: string): unknown {
  return db.prepare(`PRAGMA ${name}`).get()?.[name]
}

function listObjects(db: DatabaseSync): string[] {
  return db
    .prepare("SELECT type || ':' || name AS item FROM sqlite_master ORDER BY name")
    .all()
    .map((row) => String(row['item']))
}

function hashOf(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** 生成一个 WAL 中还有未检查点更改、版本高于当前支持的库快照。 */
function hotWalSnapshot(snapPath: string): void {
  const source = `${snapPath}.source.db`
  const writer = new DatabaseSync(source)
  writer.exec('PRAGMA journal_mode = WAL')
  writer.exec('PRAGMA wal_autocheckpoint = 0')
  writer.exec(`PRAGMA application_id = ${STRUCTURE_APPLICATION_ID}`)
  writer.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
  writer.exec('CREATE TABLE future_only (id INTEGER PRIMARY KEY)')
  writer.exec('INSERT INTO future_only (id) VALUES (1)')
  copyFileSync(source, snapPath)
  if (existsSync(`${source}-wal`)) copyFileSync(`${source}-wal`, `${snapPath}-wal`)
  writer.close()
  rmSync(`${snapPath}.source.db`, { force: true })
  rmSync(`${snapPath}.source.db-wal`, { force: true })
  rmSync(`${snapPath}.source.db-shm`, { force: true })
}

function versionedMemoryDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec(`PRAGMA application_id = ${STRUCTURE_APPLICATION_ID}`)
  db.exec(`PRAGMA user_version = ${BASELINE_VERSION}`)
  db.exec('CREATE TABLE sample (value TEXT)')
  return db
}

describe('openDatabase', () => {
  it('accepts a database with legacy columns and historical version stamps', () => {
    const file = tempPath()
    try {
      const old = new DatabaseSync(file.path)
      old.exec('PRAGMA user_version = 3')
      old.exec(`
        CREATE TABLE blocks (key TEXT PRIMARY KEY, message_key TEXT NOT NULL, chars INTEGER, read_chars INTEGER, completed INTEGER, completed_chars INTEGER, revisits INTEGER, first_seen_day TEXT, last_at INTEGER, round_id TEXT NOT NULL, session_id TEXT, project TEXT);
        CREATE TABLE sessions (session_id TEXT PRIMARY KEY, project TEXT, read_chars INTEGER, completed_chars INTEGER, messages INTEGER, last_at INTEGER);
      `)
      old.close()
      const db = openDatabase(file.path)
      expect(pragmaValue(db, 'application_id')).toBe(STRUCTURE_APPLICATION_ID)
      expect(pragmaValue(db, 'user_version')).toBe(SCHEMA_VERSION)
      expect(
        db
          .prepare('PRAGMA table_info(blocks)')
          .all()
          .map((row) => row['name']),
      ).toContain('round_id')
      expect(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_days'")
          .get(),
      ).toBeDefined()
      db.close()
    } finally {
      file.cleanup()
    }
  })

  it('creates a fresh database at the baseline version', () => {
    const db = openDatabase(':memory:')
    expect(db.prepare('SELECT COUNT(*) AS n FROM days').get()?.['n']).toBe(0)
    expect(pragmaValue(db, 'application_id')).toBe(STRUCTURE_APPLICATION_ID)
    expect(pragmaValue(db, 'user_version')).toBe(SCHEMA_VERSION)
    db.close()
  })

  it('rejects a newer structure before writing anything and names the file', () => {
    const file = tempPath()
    try {
      const future = new DatabaseSync(file.path)
      future.exec(`PRAGMA application_id = ${STRUCTURE_APPLICATION_ID}`)
      future.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
      future.exec('CREATE TABLE future_only (id INTEGER PRIMARY KEY)')
      const before = listObjects(future)
      future.close()
      expect(() => openDatabase(file.path)).toThrow(/高于当前插件支持/)
      expect(() => openDatabase(file.path)).toThrow(file.path)
      const check = new DatabaseSync(file.path)
      expect(pragmaValue(check, 'user_version')).toBe(SCHEMA_VERSION + 1)
      expect(listObjects(check)).toEqual(before)
      expect(pragmaValue(check, 'journal_mode')).toBe('delete')
      check.close()
    } finally {
      file.cleanup()
    }
  })

  it('leaves an uncheckpointed WAL database untouched when rejecting a newer version', () => {
    const file = tempPath()
    try {
      hotWalSnapshot(file.path)
      expect(existsSync(`${file.path}-wal`)).toBe(true)
      const mainBefore = hashOf(file.path)
      const walBefore = hashOf(`${file.path}-wal`)
      expect(() => openDatabase(file.path)).toThrow(/高于当前插件支持/)
      expect(hashOf(file.path)).toBe(mainBefore)
      expect(hashOf(`${file.path}-wal`)).toBe(walBefore)
    } finally {
      file.cleanup()
    }
  })

  it('does not recreate baseline objects when reopening a versioned database', () => {
    const file = tempPath()
    try {
      const db = openDatabase(file.path)
      db.exec('DROP TABLE produced_messages')
      db.close()
      const reopened = openDatabase(file.path)
      expect(
        reopened
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'produced_messages'",
          )
          .get(),
      ).toBeUndefined()
      expect(pragmaValue(reopened, 'user_version')).toBe(SCHEMA_VERSION)
      expect(pragmaValue(reopened, 'journal_mode')).toBe('wal')
      reopened.close()
    } finally {
      file.cleanup()
    }
  })

  it('retries the WAL switch while another connection holds a read lock', async () => {
    const file = tempPath()
    const markerPath = `${file.path}.locked`
    try {
      const db = openDatabase(file.path)
      db.exec('PRAGMA journal_mode = DELETE')
      db.close()
      const script = [
        "const { DatabaseSync } = require('node:sqlite')",
        "const fs = require('node:fs')",
        'const [path, marker] = process.argv.slice(1)',
        'const db = new DatabaseSync(path)',
        "db.exec('PRAGMA journal_mode = DELETE')",
        "db.exec('BEGIN DEFERRED')",
        "db.prepare('SELECT COUNT(*) FROM days').get()",
        "fs.writeFileSync(marker, '')",
        "setTimeout(() => { db.exec('ROLLBACK'); db.close() }, 300)",
      ].join('\n')
      const child = spawn(process.execPath, ['-e', script, file.path, markerPath], {
        stdio: 'inherit',
      })
      const exited = new Promise((resolve) => {
        child.once('exit', resolve)
      })
      const deadline = Date.now() + 3000
      while (!existsSync(markerPath)) {
        if (Date.now() > deadline) throw new Error('子进程没有锁住数据库')
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      const reopened = openDatabase(file.path)
      expect(pragmaValue(reopened, 'journal_mode')).toBe('wal')
      reopened.close()
      await exited
    } finally {
      file.cleanup()
    }
  })
})

describe('applyMigrations', () => {
  it('runs pending migrations in order and skips applied ones', () => {
    const db = versionedMemoryDb()
    const ran: number[] = []
    const first = [
      {
        version: 2,
        name: 'add column',
        up: (target: DatabaseSync) => {
          target.exec('ALTER TABLE sample ADD COLUMN extra INTEGER')
          ran.push(2)
        },
      },
      {
        version: 3,
        name: 'backfill',
        up: (target: DatabaseSync) => {
          target.prepare('UPDATE sample SET extra = 1').run()
          ran.push(3)
        },
      },
    ]
    applyMigrations(db, first)
    expect(ran).toEqual([2, 3])
    expect(pragmaValue(db, 'user_version')).toBe(3)
    applyMigrations(
      db,
      first.map((migration) => ({
        ...migration,
        up: () => {
          throw new Error('must not rerun')
        },
      })),
    )
    db.close()
  })

  it('commits successful migrations and rolls back only the failing one', () => {
    const db = versionedMemoryDb()
    expect(() =>
      applyMigrations(db, [
        {
          version: 2,
          name: 'column a',
          up: (target) => {
            target.exec('ALTER TABLE sample ADD COLUMN a INTEGER')
          },
        },
        {
          version: 3,
          name: 'column b',
          up: (target) => {
            target.exec('ALTER TABLE sample ADD COLUMN b INTEGER')
            throw new Error('boom')
          },
        },
      ]),
    ).toThrow(/迁移 3（column b）失败/)
    expect(pragmaValue(db, 'user_version')).toBe(2)
    expect(
      db
        .prepare('PRAGMA table_info(sample)')
        .all()
        .map((row) => row['name']),
    ).toEqual(['value', 'a'])
    applyMigrations(db, [
      {
        version: 2,
        name: 'column a',
        up: () => {
          throw new Error('must not rerun')
        },
      },
      {
        version: 3,
        name: 'column b',
        up: (target) => {
          target.exec('ALTER TABLE sample ADD COLUMN b INTEGER')
        },
      },
    ])
    expect(pragmaValue(db, 'user_version')).toBe(3)
    db.close()
  })

  it('keeps the migration context when COMMIT fails', () => {
    const db = versionedMemoryDb()
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('CREATE TABLE parent (id INTEGER PRIMARY KEY)')
    db.exec(
      'CREATE TABLE child (parent_id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)',
    )
    expect(() =>
      applyMigrations(db, [
        {
          version: 2,
          name: 'orphan insert',
          up: (target) => {
            target.exec('INSERT INTO child (parent_id) VALUES (99)')
          },
        },
      ]),
    ).toThrow(/迁移 2（orphan insert）失败/)
    expect(pragmaValue(db, 'user_version')).toBe(BASELINE_VERSION)
    expect(db.prepare('SELECT COUNT(*) AS n FROM child').get()?.['n']).toBe(0)
    db.close()
  })

  it('rejects a gap in the migration list before running anything', () => {
    const db = versionedMemoryDb()
    expect(() => applyMigrations(db, [{ version: 3, name: 'gap', up: () => {} }])).toThrow(
      /迁移版本必须从 2 开始连续递增/,
    )
    expect(pragmaValue(db, 'user_version')).toBe(BASELINE_VERSION)
    db.close()
  })

  it('requires the plugin structure marker', () => {
    const db = new DatabaseSync(':memory:')
    expect(() => applyMigrations(db)).toThrow(/尚未初始化结构标记/)
    db.close()
  })
})
