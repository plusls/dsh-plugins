import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadProgress, saveProgress } from '../src/client/cache.ts'
import type { BlockProgress } from '../src/client/measure.ts'

function memoryStorage() {
  const items = new Map<string, string>()
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value) },
    items,
  }
}

const row: BlockProgress = {
  key: 's1:n1:0',
  message: 's1:n1',
  sessionId: 's1',
  chars: 100,
  intervals: [{ start: 0.1, end: 0.4 }],
  readChars: 12,
  visibleMs: 1500,
  roundId: 'round-a',
  visible: true,
  lastSeen: 1234,
}

describe('段落进度缓存', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('round trips progress including its round and session', () => {
    vi.stubGlobal('sessionStorage', memoryStorage())
    saveProgress([row])
    const loaded = loadProgress()
    expect(loaded).toHaveLength(1)
    expect(loaded[0]).toEqual({ ...row, visible: false })
    expect(loaded[0]?.roundId).toBe('round-a')
  })

  it('ignores rows missing required fields', () => {
    const storage = memoryStorage()
    vi.stubGlobal('sessionStorage', storage)
    storage.setItem('dsh-human-tokens.progress', JSON.stringify([{ key: 'k', message: 'm', chars: 1 }]))
    expect(loadProgress()).toEqual([])
  })

  it('returns empty when storage is unavailable or corrupt', () => {
    expect(loadProgress()).toEqual([])
    const storage = memoryStorage()
    vi.stubGlobal('sessionStorage', storage)
    storage.setItem('dsh-human-tokens.progress', 'not json')
    expect(loadProgress()).toEqual([])
  })
})
