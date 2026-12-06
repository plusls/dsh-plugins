import { afterEach, describe, expect, it } from 'vitest'
import { attachPasteTracking, creditTyping, isComposerTarget, takeTyped, type PasteDocument } from '../src/client/paste.ts'

describe('creditTyping', () => {
  it('counts typed text when nothing was pasted', () => {
    expect(creditTyping(12, 0)).toEqual({ credited: 12, left: 0 })
  })

  it('drops the whole pasted length when it all arrives at once', () => {
    expect(creditTyping(500, 500)).toEqual({ credited: 0, left: 0 })
  })

  it('keeps a remainder when the paste exceeds this revision growth', () => {
    expect(creditTyping(200, 500)).toEqual({ credited: 0, left: 300 })
  })

  it('credits only the part above the pasted remainder', () => {
    expect(creditTyping(300, 200)).toEqual({ credited: 100, left: 0 })
  })

  it('gives the credit back when text is deleted', () => {
    expect(creditTyping(-50, 80)).toEqual({ credited: 0, left: 30 })
  })

  it('never leaves a negative remainder', () => {
    expect(creditTyping(-200, 50)).toEqual({ credited: 0, left: 0 })
  })

  it('ignores an empty revision', () => {
    expect(creditTyping(0, 10)).toEqual({ credited: 0, left: 10 })
  })
})

describe('isComposerTarget', () => {
  it('accepts an element inside the chat input', () => {
    const input = { closest: (selector: string) => (selector === '[data-composer-input]' ? {} : null) }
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
  paste(target: unknown, text: string, selected?: string): void
  grow(chars: number): number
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
    addEventListener: (type, listener) => { listeners.set(type, listener) },
    removeEventListener: type => { listeners.delete(type) },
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
    grow: chars => takeTyped(chars),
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
    const input = { closest: (selector: string) => (selector === '[data-composer-input]' ? {} : null) }
    h.paste(input, 'x'.repeat(100))
    expect(h.grow(100)).toBe(0)
  })

  it('does not leave credit behind when a paste replaces a selection', () => {
    const h = harness()
    const input = { closest: (selector: string) => (selector === '[data-composer-input]' ? {} : null) }
    // 粘贴 100 字替换掉 30 字选中内容，草稿只涨 70。
    h.paste(input, 'x'.repeat(100), 'y'.repeat(30))
    expect(h.grow(70)).toBe(0)
    // 差额不能留成额度，否则紧接着手打的字会被误扣。
    expect(h.grow(10)).toBe(10)
  })

  it('stops listening once the last user releases', () => {
    const listeners = new Map<string, (event: unknown) => void>()
    const document: PasteDocument = {
      addEventListener: (type, listener) => { listeners.set(type, listener) },
      removeEventListener: type => { listeners.delete(type) },
      getSelection: () => null,
    }
    const stop = attachPasteTracking(document)
    expect(listeners.size).toBe(2)
    stop()
    expect(listeners.size).toBe(0)
  })
})