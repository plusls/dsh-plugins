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
    [12, 0, 12],
    [500, 500, 0],
    [200, 500, 0],
    [30, 20, 10],
    [40, 10, 0],
    [19, 0, 19],
    [0, 10, 0],
    [-50, 80, 0],
    [-200, 50, 0],
  ])('net %i with %i pending credits %i', (net, pending, credited) => {
    expect(creditTyping(net, pending)).toEqual({ credited, left: 0 })
  })

  it('applies the threshold after deducting known paste', () => {
    expect(creditTyping(PASTE_THRESHOLD, 0)).toEqual({ credited: 0, left: 0 })
    expect(creditTyping(PASTE_THRESHOLD - 1, 0)).toEqual({ credited: PASTE_THRESHOLD - 1, left: 0 })
  })
})

describe('isComposerTarget', () => {
  it('accepts an element inside the chat input', () => {
    const input = {
      closest: (selector: string) => (selector === '[data-composer-input]' ? {} : null),
    }
    expect(isComposerTarget(input)).toBe(true)
  })

  it('rejects an element elsewhere on the page', () => {
    // 搜索框、设置面板的粘贴不该从聊天输入的额度里扣。
    expect(isComposerTarget({ closest: () => null })).toBe(false)
  })

  it('rejects a target that is not an element', () => {
    expect(isComposerTarget(null)).toBe(false)
    expect(isComposerTarget('text')).toBe(false)
  })
})

interface Harness {
  readonly document: PasteDocument
  paste: (target: unknown, text: string, selected?: string) => void
  grow: (chars: number) => number
}

let release: (() => void) | undefined

afterEach(() => {
  release?.()
  release = undefined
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
    document,
    paste: (target, text, selected) => {
      selection = selected ?? ''
      const clipboardData = { getData: () => text }
      listeners.get('paste')?.({ target, clipboardData })
      selection = ''
    },
    // 走真实模块的扣减，这样监听没接上时测试会失败。
    grow: (chars) => takeTyped(chars),
  }
}

describe('attachPasteTracking', () => {
  it('does not charge a paste made outside the composer', () => {
    const h = harness()
    const elsewhere = { closest: () => null }
    h.paste(elsewhere, 'x'.repeat(100))
    // 其它输入框粘贴不应消耗额度，聊天框里敲的字照常计入。
    expect(h.grow(10)).toBe(10)
  })

  it('charges a paste made inside the composer', () => {
    const h = harness()
    const input = {
      closest: (selector: string) => (selector === '[data-composer-input]' ? {} : null),
    }
    h.paste(input, 'x'.repeat(100))
    expect(h.grow(100)).toBe(0)
  })

  it('does not leave credit behind when a paste replaces a selection', () => {
    const h = harness()
    const input = {
      closest: (selector: string) => (selector === '[data-composer-input]' ? {} : null),
    }
    // 粘贴 100 字替换掉 30 字选中内容，草稿只涨 70。
    h.paste(input, 'x'.repeat(100), 'y'.repeat(30))
    expect(h.grow(70)).toBe(0)
    // 差额不能留成额度，否则紧接着手打的字会被误扣。
    expect(h.grow(10)).toBe(10)
  })

  it('drops a paste credit that was never consumed in time', () => {
    const h = harness()
    const input = {
      closest: (selector: string) => (selector === '[data-composer-input]' ? {} : null),
    }
    h.paste(input, 'x'.repeat(10))
    // 过期后的真实输入按输入计算，不再被旧额度吞掉。
    expect(takeTyped(5, Date.now() + PASTE_TTL_MS + 1)).toBe(5)
  })

  it('expires a paste credit within the ttl if consumed normally', () => {
    const h = harness()
    const input = {
      closest: (selector: string) => (selector === '[data-composer-input]' ? {} : null),
    }
    h.paste(input, 'x'.repeat(10))
    expect(takeTyped(10, Date.now() + PASTE_TTL_MS - 1)).toBe(0)
  })

  it('clears an expired credit before a new paste so it cannot be revived', () => {
    const nowSpy = vi.spyOn(Date, 'now')
    try {
      const h = harness()
      const input = {
        closest: (selector: string) => (selector === '[data-composer-input]' ? {} : null),
      }
      nowSpy.mockReturnValue(1_000)
      h.paste(input, 'x'.repeat(10))
      nowSpy.mockReturnValue(1_000 + PASTE_TTL_MS + 1)
      h.paste(input, 'y'.repeat(5))
      // 新一轮粘贴只消费新额度，旧余额作废。
      expect(takeTyped(5, 1_000 + PASTE_TTL_MS + 2)).toBe(0)
      expect(takeTyped(3, 1_000 + PASTE_TTL_MS + 3)).toBe(3)
    } finally {
      nowSpy.mockRestore()
    }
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
