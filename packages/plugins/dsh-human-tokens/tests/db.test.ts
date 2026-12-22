import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, SCHEMA_VERSION, STRUCTURE_APPLICATION_ID } from '../src/host/db.ts'
import { prune } from '../src/host/prune.ts'
import {
  BLOCK_RETENTION_MS,
  BUCKET_RETENTION_MS,
  VIEWED_SESSION_RETENTION_MS,
} from '../src/host/retention.ts'

function numberValue(value: unknown): number {
  return typeof value === 'number' ? value : 0
}

function pragma(db: DatabaseSync, name: string): number {
  const row = db.prepare(`PRAGMA ${name}`).get()
  return row === undefined ? -1 : numberValue(Reflect.get(row, name))
}

function tables(db: DatabaseSync): string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
  return rows.flatMap((row) => {
    const name = Reflect.get(row, 'name')
    return typeof name === 'string' ? [name] : []
  })
}

function columns(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all()
  return rows.flatMap((row) => {
    const name = Reflect.get(row, 'name')
    return typeof name === 'string' ? [name] : []
  })
}

function countOf(db: DatabaseSync, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()
  return row === undefined ? 0 : numberValue(Reflect.get(row, 'n'))
}

function tempDatabase(run: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'human-tokens-'))
  try {
    run(join(dir, 'human-tokens.db'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('openDatabase', () => {
  it('creates the current schema directly', () => {
    const db = openDatabase(':memory:')
    expect(pragma(db, 'application_id')).toBe(STRUCTURE_APPLICATION_ID)
    expect(pragma(db, 'user_version')).toBe(SCHEMA_VERSION)
    expect(SCHEMA_VERSION).toBe(4)
    expect(tables(db)).toEqual(['batches', 'blocks', 'buckets', 'viewed_sessions'])
    expect(columns(db, 'blocks')).toEqual([
      'session_id',
      'message_key',
      'block_index',
      'huks',
      'min_top',
      'max_bottom',
      'first_exposed_ms',
      'reread_exposed_ms',
      'revisits',
      'last_at',
      'last_run_id',
    ])
    expect(columns(db, 'buckets')).toEqual([
      'bucket_start_ms',
      'read_huks',
      'reread_huks',
      'typed_huks',
      'first_read_ms',
      'reread_ms',
      'typing_ms',
      'revisits',
      'switches',
    ])
  })

  it('keeps data when the schema version matches', () => {
    tempDatabase((path) => {
      const first = openDatabase(path)
      first
        .prepare('INSERT INTO viewed_sessions (session_id, last_viewed_at) VALUES (?, ?)')
        .run('s1', 100)
      first.close()
      const second = openDatabase(path)
      expect(countOf(second, 'viewed_sessions')).toBe(1)
      second.close()
    })
  })

  it('rejects a database with a newer schema version', () => {
    tempDatabase((path) => {
      const writer = new DatabaseSync(path)
      writer.exec(`PRAGMA application_id = ${STRUCTURE_APPLICATION_ID}`)
      writer.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
      writer.close()
      expect(() => openDatabase(path)).toThrow(/高于当前插件支持/)
    })
  })

  it('resets a marked database from an older schema version', () => {
    tempDatabase((path) => {
      const writer = new DatabaseSync(path)
      writer.exec(`PRAGMA application_id = ${STRUCTURE_APPLICATION_ID}`)
      writer.exec('PRAGMA user_version = 2')
      writer.exec('CREATE TABLE days (day TEXT PRIMARY KEY, read_chars INTEGER)')
      writer.exec('CREATE TABLE blocks (key TEXT PRIMARY KEY, read_chars INTEGER)')
      writer.exec("INSERT INTO days VALUES ('2026-12-07', 10)")
      writer.close()
      const db = openDatabase(path)
      expect(pragma(db, 'user_version')).toBe(SCHEMA_VERSION)
      expect(tables(db)).toEqual(['batches', 'blocks', 'buckets', 'viewed_sessions'])
      expect(countOf(db, 'blocks')).toBe(0)
      expect(() => db.prepare('SELECT read_chars FROM blocks LIMIT 1')).toThrow()
      db.close()
    })
  })

  it('resets an unmarked legacy database directly to the current schema', () => {
    tempDatabase((path) => {
      const writer = new DatabaseSync(path)
      writer.exec('PRAGMA user_version = 3')
      writer.exec('CREATE TABLE old_blocks (key TEXT)')
      writer.exec('CREATE TABLE messages (message_key TEXT PRIMARY KEY, first_seen_at INTEGER)')
      writer.close()
      const db = openDatabase(path)
      expect(pragma(db, 'application_id')).toBe(STRUCTURE_APPLICATION_ID)
      expect(pragma(db, 'user_version')).toBe(SCHEMA_VERSION)
      expect(tables(db)).toEqual(['batches', 'blocks', 'buckets', 'viewed_sessions'])
      db.close()
    })
  })

  it('refuses a database owned by another application', () => {
    tempDatabase((path) => {
      const writer = new DatabaseSync(path)
      writer.exec('PRAGMA application_id = 123')
      writer.close()
      expect(() => openDatabase(path)).toThrow(/不属于本插件/)
    })
  })
})

describe('prune', () => {
  it('keeps 14 days of blocks/batches and 180 days of buckets/viewed sessions', () => {
    const db = openDatabase(':memory:')
    const now = 2_000_000_000_000
    db.prepare(
      'INSERT INTO blocks (session_id, message_key, block_index, huks, min_top, max_bottom, last_at, last_run_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('s1', 'm1', 0, 10, 0, 1, now - BLOCK_RETENTION_MS - 1, 'r1')
    db.prepare(
      'INSERT INTO blocks (session_id, message_key, block_index, huks, min_top, max_bottom, last_at, last_run_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('s1', 'm2', 0, 10, 0, 1, now, 'r2')
    db.prepare('INSERT INTO batches (id, at) VALUES (?, ?)').run('old', now - 15 * 86_400_000)
    db.prepare('INSERT INTO batches (id, at) VALUES (?, ?)').run('new', now)
    db.prepare('INSERT INTO buckets (bucket_start_ms) VALUES (?)').run(
      Math.floor((now - BUCKET_RETENTION_MS - 300_000) / 300_000) * 300_000,
    )
    db.prepare('INSERT INTO viewed_sessions (session_id, last_viewed_at) VALUES (?, ?)').run(
      'old',
      now - VIEWED_SESSION_RETENTION_MS - 1,
    )
    prune(db, now)
    expect(countOf(db, 'blocks')).toBe(1)
    expect(countOf(db, 'batches')).toBe(1)
    expect(countOf(db, 'buckets')).toBe(0)
    expect(countOf(db, 'viewed_sessions')).toBe(0)
  })
})
