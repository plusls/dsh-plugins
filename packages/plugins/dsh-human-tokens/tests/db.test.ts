import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../src/host/db.ts'

describe('openDatabase', () => {
  it('refuses a database left by an older structure and names the file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'human-tokens-'))
    const path = join(dir, 'human-tokens.db')
    try {
      const old = new DatabaseSync(path)
      old.exec(`
        CREATE TABLE days (day TEXT PRIMARY KEY, read_chars INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE slots (day TEXT NOT NULL, slot INTEGER NOT NULL, read_chars INTEGER NOT NULL DEFAULT 0);
      `)
      old.close()
      expect(() => openDatabase(path)).toThrow(/无法在 .*human-tokens.db 上建立表结构/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses a database whose blocks table still has the round column', () => {
    const dir = mkdtempSync(join(tmpdir(), 'human-tokens-'))
    const path = join(dir, 'human-tokens.db')
    try {
      const old = new DatabaseSync(path)
      old.exec(`
        CREATE TABLE blocks (key TEXT PRIMARY KEY, message_key TEXT NOT NULL, chars INTEGER, read_chars INTEGER, completed INTEGER, completed_chars INTEGER, revisits INTEGER, first_seen_day TEXT, last_at INTEGER, round_id TEXT, session_id TEXT, project TEXT);
      `)
      old.close()
      expect(() => openDatabase(path)).toThrow(/无法在 .*human-tokens.db 上建立表结构/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('creates a fresh database in memory', () => {
    const db = openDatabase(':memory:')
    expect(db.prepare('SELECT COUNT(*) AS n FROM days').get()?.['n']).toBe(0)
    db.close()
  })
})