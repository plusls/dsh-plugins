import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createReader } from '../src/client/reader.ts'
import { BLOCK_SELECTOR, messageKeyOf } from '../src/client/measure.ts'

/** 所有替身元素的共同基类，用来让 instanceof 判断成立。 */
class FakeElementBase {
  /** 存在的唯一目的是让这个类不是空的。 */
  readonly kind = 'element'
}

class FakeText {
  readonly nodeType = 3
  constructor(readonly textContent: string) {}
}

interface Rect {
  top: number
  bottom: number
  left: number
  right: number
  height: number
  width: number
}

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
    return this.childNodes.map((node) => node.textContent).join('')
  }
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null
  }
  hasAttribute(name: string): boolean {
    return name in this.attrs
  }
  getBoundingClientRect(): Rect {
    return this.rect
  }
  closest(selector: string): FakeElement | null {
    if (selector === '[data-conversation-scroll]') return this.port
    if (selector === '[data-conversation-session]') return this.chatRoot
    return null
  }
  querySelector(selector: string): FakeElement | null {
    if (selector === '[data-streaming]') return 'data-streaming' in this.attrs ? this : null
    return selector === BLOCK_SELECTOR ? (this.children[0] ?? null) : null
  }
  querySelectorAll(selector: string): Iterable<FakeElement> {
    return selector === BLOCK_SELECTOR ? this.children : []
  }
}

function eventTarget() {
  const listeners: Array<{ type: string; listener: () => void; capture: boolean }> = []
  return {
    addEventListener(
      type: string,
      listener: () => void,
      options?: { capture?: boolean; passive?: boolean },
    ) {
      listeners.push({ type, listener, capture: options?.capture === true })
    },
    removeEventListener(type: string, listener: () => void, options?: { capture?: boolean }) {
      const capture = options?.capture === true
      for (let index = listeners.length - 1; index >= 0; index -= 1) {
        const item = listeners[index]
        if (item?.type === type && item.listener === listener && item.capture === capture)
          listeners.splice(index, 1)
      }
    },
    fire(type: string) {
      for (const item of listeners) if (item.type === type) item.listener()
    },
    count() {
      return listeners.length
    },
  }
}

function scene(text = 'x'.repeat(200), secondText?: string, session = 's1') {
  const port = new FakeElement()
  port.attrs = { 'data-conversation-scroll': '' }
  port.rect = { top: 0, bottom: 800, left: 0, right: 800, height: 800, width: 800 }

  const chatRoot = new FakeElement()
  chatRoot.attrs = { 'data-conversation-session': session }
  chatRoot.rect = { top: 0, bottom: 800, left: 0, right: 800, height: 800, width: 800 }

  const makeRow = (key: string, top: number, content: string) => {
    const paragraph = new FakeElement()
    paragraph.tagName = 'P'
    paragraph.childNodes = [new FakeText(content)]
    paragraph.rect = { top, bottom: top + 200, left: 0, right: 800, height: 200, width: 800 }
    const row = new FakeElement()
    row.attrs = { 'data-chat-node-key': key, 'data-chat-flow-kind': 'assistant-step' }
    row.children = [paragraph]
    row.port = port
    row.chatRoot = chatRoot
    row.rect = { top, bottom: top + 200, left: 0, right: 800, height: 200, width: 800 }
    return { row, paragraph }
  }
  const created = [makeRow('n1', 100, text)]
  if (secondText !== undefined) created.push(makeRow('n2', 300, secondText))
  const hidden = new Set<string>()

  const docEvents = eventTarget()
  const winEvents = eventTarget()
  let focused = true
  const doc = {
    ...docEvents,
    documentElement: { clientHeight: 800 },
    visibilityState: 'visible',
    hasFocus: () => focused,
    querySelectorAll: (selector: string) => {
      if (selector === '[data-chat-node-key]')
        return created
          .map((item) => item.row)
          .filter((row) => !hidden.has(row.attrs['data-chat-node-key'] ?? ''))
      if (selector === '[data-conversation-session]') return [chatRoot]
      return []
    },
  }
  const win = { ...winEvents, innerWidth: 1200, visualViewport: null }
  return {
    doc,
    win,
    row: created[0]?.row,
    paragraph: created[0]?.paragraph,
    rows: created.map((item) => item.row),
    setRowVisible: (key: string, visible: boolean) => {
      if (visible) hidden.delete(key)
      else hidden.add(key)
    },
    setFocus: (value: boolean) => {
      focused = value
    },
    fireWindow: (type: string) => {
      winEvents.fire(type)
    },
    fireDocument: (type: string) => {
      docEvents.fire(type)
    },
    listenerCount: () => docEvents.count() + winEvents.count(),
  }
}
function setup(nowRef: { value: number }, text?: string, secondText?: string, session = 's1') {
  const sceneParts = scene(text, secondText, session)
  const reader = createReader({
    document: sceneParts.doc,
    window: sceneParts.win,
    now: () => nowRef.value,
    intervalMs: 500,
  })
  return { ...sceneParts, reader }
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
    const now = { value: 1000 }
    const { reader } = setup(now)
    reader.start()
    for (let index = 0; index < 20; index += 1) {
      now.value += 500
      vi.advanceTimersByTime(500)
    }
    reader.stop()
    const pending = reader.takePending()
    expect(pending.blocks.length).toBe(1)
    expect(pending.blocks[0]?.delta).toBeGreaterThan(0)
    expect(pending.blocks[0]?.progress).toBeGreaterThanOrEqual(pending.blocks[0]?.delta ?? 0)
    expect(pending.blocks[0]?.firstProgress).toBe(true)
    expect(pending.blocks[0]?.activeMs).toBeGreaterThan(0)
    expect(pending.produced[0]?.chars).toBe(200)
  })

  it('freezes the clock once the visible content has no remaining progress', () => {
    const now = { value: 1000 }
    const { reader } = setup(now, 'x')
    reader.start()
    for (let index = 0; index < 12; index += 1) {
      now.value += 500
      vi.advanceTimersByTime(500)
    }
    reader.stop()
    const block = reader.takePending().blocks[0]
    // 第一个采样只有初始时间；之后一轮建立覆盖，一轮推进到上限，其余轮次没有空间不再计时。
    expect(block?.delta).toBe(1)
    expect(block?.activeMs).toBe(1000)
  })

  it('keeps counting while a new paragraph still has room', () => {
    const now = { value: 1000 }
    const { reader } = setup(now, 'x', 'y'.repeat(100))
    reader.start()
    for (let index = 0; index < 12; index += 1) {
      now.value += 500
      vi.advanceTimersByTime(500)
    }
    reader.stop()
    const pending = reader.takePending()
    expect(pending.blocks.length).toBe(2)
    const active = pending.blocks.map((block) => block.activeMs)
    expect(Math.max(...active)).toBeGreaterThan(1000)
  })
  it('does not run the clock for a sliver that can never advance', () => {
    const now = { value: 1000 }
    const { reader, paragraph } = setup(now)
    if (paragraph !== undefined)
      paragraph.rect = { top: 795, bottom: 805, left: 0, right: 800, height: 10, width: 800 }
    reader.start()
    for (let index = 0; index < 6; index += 1) {
      now.value += 500
      vi.advanceTimersByTime(500)
    }
    reader.stop()
    expect(reader.takePending().blocks).toHaveLength(0)
  })

  it('pauses time and progress after the idle threshold and resumes on activity', () => {
    const now = { value: 1000 }
    const { reader, fireWindow } = setup(now)
    reader.start()
    for (let index = 0; index < 4; index += 1) {
      now.value += 500
      vi.advanceTimersByTime(500)
    }
    const first = reader.takePending()
    expect(first.blocks[0]?.activeMs).toBeGreaterThan(0)
    reader.commit(first)
    // 越过空闲阈值，期间没有任何操作事件。
    now.value = 62_000
    vi.advanceTimersByTime(500)
    expect(reader.takePending().blocks).toHaveLength(0)
    fireWindow('pointermove')
    now.value += 500
    vi.advanceTimersByTime(500)
    const resumed = reader.takePending()
    expect(resumed.blocks[0]?.activeMs).toBeGreaterThan(0)
    reader.stop()
  })

  it('counts time again after the page becomes visible', () => {
    const now = { value: 1000 }
    const { reader, doc, fireDocument } = setup(now)
    reader.start()
    now.value += 500
    vi.advanceTimersByTime(500)
    doc.visibilityState = 'hidden'
    vi.advanceTimersByTime(500)
    doc.visibilityState = 'visible'
    now.value = 70_000
    fireDocument('visibilitychange')
    vi.advanceTimersByTime(500)
    now.value += 500
    vi.advanceTimersByTime(500)
    expect(reader.takePending().blocks[0]?.activeMs).toBeGreaterThan(0)
    reader.stop()
  })

  it('unregisters its listeners on stop', () => {
    const now = { value: 1000 }
    const { reader, listenerCount } = setup(now)
    reader.start()
    expect(listenerCount()).toBeGreaterThan(0)
    reader.stop()
    expect(listenerCount()).toBe(0)
  })

  it('reports produced characters once and stops after commit', () => {
    const now = { value: 1000 }
    const { reader } = setup(now)
    reader.start()
    for (let index = 0; index < 4; index += 1) {
      now.value += 500
      vi.advanceTimersByTime(500)
    }
    const pending = reader.takePending()
    const message = messageKeyOf('n1', ['x'.repeat(200)])
    expect(pending.produced).toEqual([{ message, chars: 200 }])
    reader.commit(pending)
    for (let index = 0; index < 2; index += 1) {
      now.value += 500
      vi.advanceTimersByTime(500)
    }
    reader.stop()
    expect(reader.takePending().produced).toHaveLength(0)
  })

  it('treats changed text as a new content identity', () => {
    const now = { value: 1000 }
    const { reader, row } = setup(now)
    reader.start()
    now.value += 500
    vi.advanceTimersByTime(500)
    const first = reader.takePending()
    expect(first.produced).toEqual([{ message: messageKeyOf('n1', ['x'.repeat(200)]), chars: 200 }])
    reader.commit(first)
    expect(row).toBeDefined()
    const paragraph = row?.children[0]
    expect(paragraph).toBeDefined()
    if (paragraph !== undefined) paragraph.childNodes = [new FakeText('x'.repeat(100))]
    now.value += 500
    vi.advanceTimersByTime(500)
    reader.stop()
    expect(reader.takePending().produced).toEqual([
      { message: messageKeyOf('n1', ['x'.repeat(100)]), chars: 100 },
    ])
  })

  it('splits attention between paragraphs by visible characters', () => {
    const now = { value: 1000 }
    const { reader } = setup(now, 'x'.repeat(200), 'x'.repeat(100))
    reader.start()
    for (let index = 0; index < 8; index += 1) {
      now.value += 500
      vi.advanceTimersByTime(500)
    }
    reader.stop()
    const pending = reader.takePending()
    const large = pending.blocks.find(
      (block) => block.message === messageKeyOf('n1', ['x'.repeat(200)]),
    )
    const small = pending.blocks.find(
      (block) => block.message === messageKeyOf('n2', ['x'.repeat(100)]),
    )
    expect(large).toBeDefined()
    expect(small).toBeDefined()
    expect(large?.activeMs ?? 0).toBeGreaterThan(small?.activeMs ?? 0)
    expect(large?.delta ?? 0).toBeGreaterThan(small?.delta ?? 0)
    // 字符数 2:1，分摊后的字符增量与时间也近似 2:1。
    expect((large?.delta ?? 0) / Math.max(1, small?.delta ?? 0)).toBeCloseTo(2, 0)
  })

  it('marks only the first whole progress of each paragraph state', () => {
    const now = { value: 1000 }
    const { reader, setRowVisible } = setup(now)
    reader.start()
    for (let index = 0; index < 4; index += 1) {
      now.value += 500
      vi.advanceTimersByTime(500)
    }
    const first = reader.takePending()
    expect(first.blocks[0]?.firstProgress).toBe(true)
    reader.commit(first)
    now.value += 500
    vi.advanceTimersByTime(500)
    now.value += 500
    vi.advanceTimersByTime(500)
    const second = reader.takePending()
    expect(second.blocks[0]?.firstProgress).toBe(false)
    reader.commit(second)
    setRowVisible('n1', false)
    for (let index = 0; index < 50; index += 1) {
      now.value += 500
      vi.advanceTimersByTime(500)
    }
    setRowVisible('n1', true)
    for (let index = 0; index < 3; index += 1) {
      now.value += 500
      vi.advanceTimersByTime(500)
    }
    const rebuilt = reader.takePending()
    expect(rebuilt.blocks.some((block) => block.firstProgress)).toBe(true)
    reader.stop()
  })

  it('uses the same content key for the same message in another session', () => {
    const nowA = { value: 1000 }
    const nowB = { value: 1000 }
    const a = setup(nowA, 'hello world', undefined, 's1')
    const b = setup(nowB, 'hello world', undefined, 's2')
    a.reader.start()
    b.reader.start()
    for (let index = 0; index < 4; index += 1) {
      nowA.value += 500
      nowB.value += 500
      vi.advanceTimersByTime(500)
    }
    a.reader.stop()
    b.reader.stop()
    const keyA = a.reader.takePending().blocks[0]?.key
    const keyB = b.reader.takePending().blocks[0]?.key
    expect(keyA).toBe(keyB)
    expect(keyA?.startsWith(`${messageKeyOf('n1', ['hello world'])}:0`)).toBe(true)
  })

  it('ignores streaming messages entirely', () => {
    const now = { value: 1000 }
    const { reader, row } = setup(now)
    if (row !== undefined) row.attrs['data-streaming'] = ''
    reader.start()
    for (let index = 0; index < 6; index += 1) {
      now.value += 500
      vi.advanceTimersByTime(500)
    }
    reader.stop()
    const pending = reader.takePending()
    expect(pending.blocks).toHaveLength(0)
    expect(pending.produced).toHaveLength(0)
  })
  it('does not credit time across a frozen hidden gap even without timer ticks', () => {
    const now = { value: 1000 }
    const { reader, doc, fireDocument } = setup(now)
    reader.start()
    now.value += 500
    vi.advanceTimersByTime(500)
    now.value += 500
    vi.advanceTimersByTime(500)
    const first = reader.takePending()
    reader.commit(first)
    doc.visibilityState = 'hidden'
    now.value += 3000
    doc.visibilityState = 'visible'
    fireDocument('visibilitychange')
    now.value += 500
    vi.advanceTimersByTime(500)
    expect(reader.takePending().blocks).toHaveLength(0)
    now.value += 500
    vi.advanceTimersByTime(500)
    const resumed = reader.takePending()
    expect(resumed.blocks[0]?.activeMs).toBeGreaterThan(0)
    reader.stop()
  })

  it('does not credit time across a frozen gap ended by focus alone', () => {
    const now = { value: 1000 }
    const { reader, fireWindow } = setup(now)
    reader.start()
    now.value += 500
    vi.advanceTimersByTime(500)
    const first = reader.takePending()
    reader.commit(first)
    now.value += 3000
    fireWindow('focus')
    now.value += 500
    vi.advanceTimersByTime(500)
    expect(reader.takePending().blocks).toHaveLength(0)
    reader.stop()
  })

  it('keeps visible state across a long focus loss', () => {
    const now = { value: 1000 }
    const { reader, setFocus, fireWindow } = setup(now, 'x')
    reader.start()
    for (let index = 0; index < 6; index += 1) {
      now.value += 500
      vi.advanceTimersByTime(500)
    }
    const first = reader.takePending()
    expect(first.blocks.length).toBe(1)
    reader.commit(first)
    const before = reader.snapshot()[0]?.readChars
    setFocus(false)
    now.value += 500
    vi.advanceTimersByTime(500)
    now.value += 25_000
    setFocus(true)
    fireWindow('focus')
    for (let index = 0; index < 3; index += 1) {
      now.value += 500
      vi.advanceTimersByTime(500)
    }
    expect(reader.snapshot()[0]?.readChars).toBe(before)
    expect(reader.takePending().blocks).toHaveLength(0)
    reader.stop()
  })

  it('ignores localized sr-only footnote labels for identity and chars', () => {
    const addFootnote = (
      parts: ReturnType<typeof setup>,
      id: string | undefined,
      className: string | undefined,
      text: string,
    ) => {
      const element = new FakeElement()
      element.tagName = 'H2'
      if (id !== undefined) element.attrs['id'] = id
      if (className !== undefined) element.attrs['class'] = className
      element.childNodes = [new FakeText(text)]
      element.parentElement = parts.row ?? null
      element.rect = { top: 400, bottom: 440, left: 0, right: 800, height: 40, width: 800 }
      parts.row?.children.push(element)
    }
    const nowA = { value: 1000 }
    const nowB = { value: 1000 }
    const a = setup(nowA, 'same body')
    const b = setup(nowB, 'same body')
    addFootnote(a, 'footnote-label', 'sr-only', 'Footnotes')
    addFootnote(b, 'footnote-label', 'sr-only', '脚注')
    a.reader.start()
    b.reader.start()
    nowA.value += 500
    nowB.value += 500
    vi.advanceTimersByTime(500)
    nowA.value += 500
    nowB.value += 500
    vi.advanceTimersByTime(500)
    a.reader.stop()
    b.reader.stop()
    const pendingA = a.reader.takePending()
    const pendingB = b.reader.takePending()
    expect(pendingA.blocks[0]?.key).toBe(pendingB.blocks[0]?.key)
    expect(pendingA.produced).toEqual(pendingB.produced)
    expect(pendingA.produced[0]?.chars).toBe('same body'.length)
  })

  it('does not resend the first-progress marker for restored state', () => {
    const sourceNow = { value: 1000 }
    const source = setup(sourceNow)
    source.reader.start()
    for (let index = 0; index < 4; index += 1) {
      sourceNow.value += 500
      vi.advanceTimersByTime(500)
    }
    source.reader.stop()
    const rows = source.reader.snapshot()
    expect(rows[0]?.readChars).toBeGreaterThan(0)
    const now = { value: 1000 }
    const restored = setup(now)
    restored.reader.restoreProgress(rows)
    restored.reader.start()
    for (let index = 0; index < 4; index += 1) {
      now.value += 500
      vi.advanceTimersByTime(500)
    }
    restored.reader.stop()
    const pending = restored.reader.takePending()
    expect(pending.blocks.length).toBeGreaterThan(0)
    expect(pending.blocks.every((block) => !block.firstProgress)).toBe(true)
  })

  it('keeps separate pending entries for rebuilt states without lowering progress', () => {
    const now = { value: 1000 }
    const { reader, setRowVisible } = setup(now)
    reader.start()
    for (let index = 0; index < 6; index += 1) {
      now.value += 500
      vi.advanceTimersByTime(500)
    }
    setRowVisible('n1', false)
    for (let index = 0; index < 50; index += 1) {
      now.value += 500
      vi.advanceTimersByTime(500)
    }
    setRowVisible('n1', true)
    for (let index = 0; index < 3; index += 1) {
      now.value += 500
      vi.advanceTimersByTime(500)
    }
    reader.stop()
    const pending = reader.takePending().blocks
    const states = new Set(pending.map((block) => block.stateId))
    expect(states.size).toBeGreaterThanOrEqual(2)
    const snapshot = reader.snapshot()[0]
    expect(Math.max(...pending.map((block) => block.progress))).toBeGreaterThan(
      snapshot?.readChars ?? 0,
    )
  })
})
