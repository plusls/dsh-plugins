import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createReader } from '../src/client/reader.ts'
import { BLOCK_SELECTOR } from '../src/client/measure.ts'

/** 所有替身元素的共同基类，用来让 instanceof 判断成立。 */
class FakeElementBase {
  /** 存在的唯一目的是让这个类不是空的。 */
  readonly kind = 'element'
}

class FakeText {
  readonly nodeType = 3
  constructor(readonly textContent: string) {}
}

interface Rect { top: number; bottom: number; left: number; right: number; height: number; width: number }

class FakeElement extends FakeElementBase {
  readonly nodeType = 1
  tagName = 'DIV'
  childNodes: Array<FakeText | FakeElement> = []
  parentElement: FakeElement | null = null
  attrs: Record<string, string> = {}
  children: FakeElement[] = []
  port: FakeElement | null = null
  chatRoot: FakeElement | null = null
  rect: Rect = { top: 0, bottom: 0, left: 0, right: 800, height: 0, width: 800 }
  get textContent(): string {
    return this.childNodes.map(node => node.textContent).join('')
  }
  getAttribute(name: string): string | null { return this.attrs[name] ?? null }
  hasAttribute(name: string): boolean { return name in this.attrs }
  getBoundingClientRect(): Rect { return this.rect }
  closest(selector: string): FakeElement | null {
    if (selector === '[data-conversation-scroll]') return this.port
    if (selector === '[data-conversation-session]') return this.chatRoot
    return null
  }
  querySelector(selector: string): FakeElement | null {
    return selector === BLOCK_SELECTOR ? (this.children[0] ?? null) : null
  }
  querySelectorAll(selector: string): Iterable<FakeElement> {
    return selector === BLOCK_SELECTOR ? this.children : []
  }
}

function scene(text = 'x'.repeat(200)) {
  const port = new FakeElement()
  port.attrs = { 'data-conversation-scroll': '' }
  port.rect = { top: 0, bottom: 800, left: 0, right: 800, height: 800, width: 800 }

  const chatRoot = new FakeElement()
  chatRoot.attrs = { 'data-conversation-session': 's1' }
  chatRoot.rect = { top: 0, bottom: 800, left: 0, right: 800, height: 800, width: 800 }

  const paragraph = new FakeElement()
  paragraph.tagName = 'P'
  paragraph.childNodes = [new FakeText(text)]
  paragraph.rect = { top: 100, bottom: 300, left: 0, right: 800, height: 200, width: 800 }

  const row = new FakeElement()
  row.attrs = { 'data-chat-node-key': 'n1', 'data-chat-flow-kind': 'assistant-step' }
  row.children = [paragraph]
  row.port = port
  row.chatRoot = chatRoot
  row.rect = { top: 100, bottom: 300, left: 0, right: 800, height: 200, width: 800 }

  const doc = {
    documentElement: { clientHeight: 800 },
    visibilityState: 'visible',
    hasFocus: () => true,
    querySelectorAll: (selector: string) => {
      if (selector === '[data-chat-node-key]') return [row]
      if (selector === '[data-conversation-session]') return [chatRoot]
      return []
    },
  }
  return { doc, win: { innerWidth: 1200, visualViewport: null }, row, paragraph }
}

describe('采样器', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('Node', { TEXT_NODE: 3, ELEMENT_NODE: 1 })
    vi.stubGlobal('Element', FakeElementBase)
    vi.stubGlobal('HTMLElement', FakeElementBase)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('accumulates read characters once the paragraph stays in view', () => {
    const { doc, win } = scene()
    let now = 1000
    const reader = createReader({
      document: doc,
      window: win,
      now: () => now,
      intervalMs: 500,
    })
    reader.start()
    for (let index = 0; index < 20; index += 1) {
      now += 500
      vi.advanceTimersByTime(500)
    }
    reader.stop()
    const pending = reader.takePending()
    expect(pending.blocks.length).toBe(1)
    expect(pending.blocks[0]?.delta).toBeGreaterThan(0)
    expect(pending.blocks[0]?.roundId).not.toBe('')
    expect(pending.blocks[0]?.activeMs).toBeGreaterThan(0)
    expect(pending.produced[0]?.chars).toBe(200)
  })

  it('attributes attention time to the block by its visible weight', () => {
    const { doc, win } = scene()
    let now = 1000
    const reader = createReader({ document: doc, window: win, now: () => now, intervalMs: 500 })
    reader.start()
    for (let index = 0; index < 6; index += 1) {
      now += 500
      vi.advanceTimersByTime(500)
    }
    reader.stop()
    const pending = reader.takePending()
    const block = pending.blocks[0]
    expect(block).toBeDefined()
    // 唯一可推进的段落拿走整轮时间；字符按速率由同一个预算推进。
    expect(block?.activeMs).toBeGreaterThan(0)
    expect(block?.activeMs).toBeLessThanOrEqual(6 * 500)
  })
  it('reports produced characters once and stops after commit', () => {
    const { doc, win } = scene()
    let now = 1000
    const reader = createReader({
      document: doc,
      window: win,
      now: () => now,
      intervalMs: 500,
    })
    reader.start()
    for (let index = 0; index < 4; index += 1) {
      now += 500
      vi.advanceTimersByTime(500)
    }
    const pending = reader.takePending()
    expect(pending.produced).toEqual([{ message: 's1:n1', chars: 200 }])
    reader.commit(pending)
    for (let index = 0; index < 2; index += 1) {
      now += 500
      vi.advanceTimersByTime(500)
    }
    reader.stop()
    expect(reader.takePending().produced).toHaveLength(0)
  })

  it('keeps the largest observed produced count when text shrinks', () => {
    const { doc, win, row } = scene()
    let now = 1000
    const reader = createReader({ document: doc, window: win, now: () => now, intervalMs: 500 })
    reader.start()
    now += 500
    vi.advanceTimersByTime(500)
    const first = reader.takePending()
    expect(first.produced).toEqual([{ message: 's1:n1', chars: 200 }])
    reader.commit(first)
    // 文本变短后不再上报，也不覆盖历史最大值。
    const paragraph = row.children[0]
    expect(paragraph).toBeDefined()
    if (paragraph !== undefined) paragraph.childNodes = [new FakeText('x'.repeat(100))]
    now += 500
    vi.advanceTimersByTime(500)
    reader.stop()
    expect(reader.takePending().produced).toHaveLength(0)
  })
  it('stops counting attention once a short paragraph reaches its cap', () => {
    const { doc, win } = scene('x')
    let now = 1000
    const reader = createReader({ document: doc, window: win, now: () => now, intervalMs: 500 })
    reader.start()
    for (let index = 0; index < 8; index += 1) {
      now += 500
      vi.advanceTimersByTime(500)
    }
    reader.stop()
    const block = reader.takePending().blocks[0]
    // 一个字符的段落在第一个推进轮次就填满上限，这一轮记满 500ms，之后不再计时。
    expect(block?.delta).toBe(1)
    expect(block?.activeMs).toBe(500)
  })
})