import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  attachPasteTracking,
  creditTyping,
  isComposerTarget,
  PASTE_THRESHOLD,
  PASTE_TTL_MS,
  takeTyped,
  type PasteDocument,
} from '../src/client/paste.ts'

describe('creditTyping', () => {
  it.each([
    [12, 12],
    [PASTE_THRESHOLD - 1, PASTE_THRESHOLD - 1],
    [PASTE_THRESHOLD, 0],
    [500, 0],
    [0, 0],
    [-50, 0],
  ])('net %i credits %i', (net, credited) => {
    expect(creditTyping(net)).toBe(credited)
  })
})

describe('isComposerTarget', () => {
  it('accepts the composer and rejects elsewhere', () => {
    const input = {
      closest: (selector: string) => (selector === '[data-composer-input]' ? {} : null),
    }
    expect(isComposerTarget(input)).toBe(true)
    expect(isComposerTarget({ closest: () => null })).toBe(false)
    expect(isComposerTarget(null)).toBe(false)
  })
})

interface Harness {
  paste: (target: unknown, pasted: string, selected?: string) => void
  drop: (target: unknown, pasted: string) => void
  grow: (huks: number, now?: number) => number
}

let release: (() => void) | undefined

afterEach(() => {
  release?.()
  release = undefined
  vi.restoreAllMocks()
})

function harness(): Harness {
  const listeners = new Map<string, (event: unknown) => void>()
  let selection = ''
  const document: PasteDocument = {
    addEventListener: (type, listener) => {
      listeners.set(type, listener)
    },
    removeEventListener: (type) => {
      listeners.delete(type)
    },
    getSelection: () => ({ toString: () => selection }),
  }
  release = attachPasteTracking(document)
  return {
    paste: (target, pasted, selected = '') => {
      selection = selected
      listeners.get('paste')?.({ target, clipboardData: { getData: () => pasted } })
      selection = ''
    },
    drop: (target, pasted) => {
      listeners.get('drop')?.({ target, dataTransfer: { getData: () => pasted } })
    },
    grow: (huks, now) => takeTyped(huks, now),
  }
}

describe('attachPasteTracking', () => {
  const input = {
    closest: (selector: string) => (selector === '[data-composer-input]' ? {} : null),
  }

  it('only ignores pastes inside the composer', () => {
    const h = harness()
    h.paste({ closest: () => null }, '字'.repeat(100))
    expect(h.grow(10)).toBe(10)
    h.paste(input, '字'.repeat(100))
    expect(h.grow(100)).toBe(0)
  })

  it('ignores the entire revision that follows a paste regardless of word boundaries', () => {
    const h = harness()
    h.paste(input, ' ')
    // 在 foobar 中间粘贴空格，粘贴片段本身 0 huk，但草稿净增长 1 huk，仍然整笔不算手动输入。
    expect(h.grow(1)).toBe(0)
    expect(h.grow(3)).toBe(3)
  })

  it('does not swallow typing after a no-op paste replacing identical selection', () => {
    const h = harness()
    h.paste(input, '甲', '甲')
    expect(h.grow(1)).toBe(1)
  })

  it('does not credit the rest of a paste revision replacing a selection', () => {
    const h = harness()
    h.paste(input, '字'.repeat(100), '字'.repeat(30))
    expect(h.grow(70)).toBe(0)
    expect(h.grow(10)).toBe(10)
  })

  it('treats drop as a paste and consumes the marker only once', () => {
    const h = harness()
    h.drop(input, 'hello world')
    expect(h.grow(2)).toBe(0)
    expect(h.grow(2)).toBe(2)
  })

  it('expires a stale paste marker', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const h = harness()
    h.paste(input, 'hello world')
    expect(h.grow(5, 1_000 + PASTE_TTL_MS + 1)).toBe(5)
  })

  it('starts a fresh window for a new paste', () => {
    const nowSpy = vi.spyOn(Date, 'now')
    const h = harness()
    nowSpy.mockReturnValue(1_000)
    h.paste(input, 'a')
    nowSpy.mockReturnValue(1_000 + PASTE_TTL_MS + 1)
    h.paste(input, 'b')
    expect(h.grow(5, 1_000 + PASTE_TTL_MS + 2)).toBe(0)
    expect(h.grow(5, 1_000 + PASTE_TTL_MS + 3)).toBe(5)
  })

  it('ignores an empty paste', () => {
    const h = harness()
    h.paste(input, '')
    expect(h.grow(4)).toBe(4)
  })

  it('stops listening once the last user releases', () => {
    const listeners = new Map<string, (event: unknown) => void>()
    const document: PasteDocument = {
      addEventListener: (type, listener) => {
        listeners.set(type, listener)
      },
      removeEventListener: (type) => {
        listeners.delete(type)
      },
      getSelection: () => null,
    }
    const stop = attachPasteTracking(document)
    expect(listeners.size).toBe(2)
    stop()
    expect(listeners.size).toBe(0)
  })
})
