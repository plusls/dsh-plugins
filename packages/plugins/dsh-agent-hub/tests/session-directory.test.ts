import { describe, expect, it } from 'vitest'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import {
  liveSessionDirectory,
  replaySessionDirectory,
  sessionDirectoryFrom,
  type SessionDirectoryView,
} from '../src/host/session-directory.ts'

function change(cwd: string, seq = 0): SessionEvent {
  return { type: 'workspace-root/change', seq: SessionSeq(seq), time: 0, data: { cwd } }
}

function liveSession(headerCwd: string | undefined, events: readonly SessionEvent[]): SessionDirectoryView {
  return {
    header: headerCwd === undefined ? {} : { cwd: headerCwd },
    snapshotEvents: () => events,
  }
}

describe('session directory helpers', () => {
  it('replays workspace-root changes over the header directory and keeps the last change', () => {
    expect(replaySessionDirectory('/base', [change('/first', 0), change('/second', 1)])).toBe('/second')
    expect(replaySessionDirectory(undefined, [change('/only-change')])).toBe('/only-change')
    expect(replaySessionDirectory(undefined, [])).toBeUndefined()
    expect(replaySessionDirectory('/base', [])).toBe('/base')
  })

  it('prefers the live workingDirectory projection and falls back to snapshot replay', () => {
    const events = [change('/moved')]
    const session = liveSession('/base', events)
    const projected = { get: () => '/projected' }
    expect(sessionDirectoryFrom(projected, { cwd: '/base' }, events, session)).toBe('/projected')
    expect(sessionDirectoryFrom(undefined, { cwd: '/base' }, events, session)).toBe('/moved')
    expect(sessionDirectoryFrom(undefined, { cwd: '/base' }, events)).toBe('/moved')
    expect(sessionDirectoryFrom(undefined, {}, events)).toBeUndefined()
    expect(liveSessionDirectory(projected, session, '/fallback')).toBe('/projected')
    expect(liveSessionDirectory(undefined, session, '/fallback')).toBe('/moved')
    expect(liveSessionDirectory(undefined, liveSession(undefined, []), '/fallback')).toBe('/fallback')
  })
})
