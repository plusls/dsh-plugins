import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createReader } from '../src/client/reader.ts'
import { BLOCK_SELECTOR } from '../src/client/measure.ts'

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

class FakeElement {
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

interface BlockConfig {
  text: string
  rect?: Partial<Rect>
}

function scene(blocks: readonly BlockConfig[], session = 's1') {
  const port = new FakeElement()
  port.attrs = { 'data-conversation-scroll': '' }
  port.rect = { top: 0, bottom: 800, left: 0, right: 800, height: 800, width: 800 }
  const chatRoot = new FakeElement()
  chatRoot.attrs = { 'data-conversation-session': session }
  chatRoot.rect = { top: 0, bottom: 800, left: 0, right: 800, height: 800, width: 800 }
  const roots: FakeElement[] = [chatRoot]
  const row = new FakeElement()
  row.attrs = {
    'data-chat-node-key': 'n1',
    'data-chat-flow-kind': 'assistant-step',
    'data-chat-turn': '1',
  }
  row.port = port
  row.chatRoot = chatRoot
  row.rect = { top: 0, bottom: 800, left: 0, right: 800, height: 800, width: 800 }
  row.children = blocks.map((block) => {
    const paragraph = new FakeElement()
    paragraph.tagName = 'P'
    paragraph.childNodes = [new FakeText(block.text)]
    const rect = {
      top: 0,
      bottom: 100,
      left: 0,
      right: 800,
      height: 100,
      width: 800,
      ...block.rect,
    }
    paragraph.rect = { ...rect, bottom: rect.top + rect.height }
    return paragraph
  })
  const rows: FakeElement[] = [row]
  let visible = true
  let sessionPresent = true
  const docEvents = eventTarget()
  const winEvents = eventTarget()
  let focused = true
  const doc = {
    ...docEvents,
    documentElement: { clientHeight: 800 },
    visibilityState: 'visible',
    hasFocus: () => focused,
    querySelectorAll: (selector: string) => {
      if (selector === '[data-chat-node-key]') return visible && sessionPresent ? rows : []
      if (selector === '[data-conversation-session]') return sessionPresent ? roots : []
      return []
    },
  }
  const win = { ...winEvents, innerWidth: 1200, visualViewport: null }
  return {
    doc,
    win,
    row,
    roots,
    setRowVisible: (value: boolean) => {
      visible = value
    },
    setSessionPresent: (value: boolean) => {
      sessionPresent = value
    },
    setFocus: (value: boolean) => {
      focused = value
    },
    addRow: (text: string, rect: Partial<Rect>) => {
      const extra = new FakeElement()
      extra.attrs = {
        'data-chat-node-key': 'n2',
        'data-chat-flow-kind': 'assistant-step',
        'data-chat-turn': '2',
      }
      extra.port = port
      extra.chatRoot = chatRoot
      extra.rect = { ...row.rect }
      const paragraph = new FakeElement()
      paragraph.tagName = 'P'
      paragraph.childNodes = [new FakeText(text)]
      const blockRect = {
        top: 0,
        bottom: 100,
        left: 0,
        right: 800,
        height: 100,
        width: 800,
        ...rect,
      }
      paragraph.rect = { ...blockRect, bottom: blockRect.top + blockRect.height }
      extra.children = [paragraph]
      rows.push(extra)
      return extra
    },
    addSession: (id: string, rect: Partial<Rect>) => {
      const root = new FakeElement()
      root.attrs = { 'data-conversation-session': id }
      root.rect = { top: 0, bottom: 800, left: 0, right: 800, height: 800, width: 800, ...rect }
      roots.push(root)
      return root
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

function setup(nowRef: { value: number }, blocks: readonly BlockConfig[], intervalMs = 100) {
  const parts = scene(blocks)
  const reader = createReader({
    document: parts.doc,
    window: parts.win,
    now: () => nowRef.value,
    intervalMs,
  })
  const tick = (count = 1, step = intervalMs): void => {
    for (let index = 0; index < count; index += 1) {
      nowRef.value += step
      vi.advanceTimersByTime(intervalMs)
    }
  }
  return { ...parts, reader, tick }
}

describe('采样器', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('does not update coverage or time before the dwell threshold', () => {
    const now = { value: 1000 }
    const { reader, tick } = setup(now, [{ text: '你好世界' }])
    reader.start()
    tick(6)
    expect(reader.takePending().buckets).toEqual([])
    expect(reader.snapshot()[0]?.qualified).toBe(false)
    tick(1)
    const pending = reader.takePending()
    expect(pending.buckets).toHaveLength(1)
    const block = pending.buckets[0]?.blocks[0]
    expect(block?.minTop).toBe(0)
    expect(block?.maxBottom).toBe(1)
    expect(block?.huks).toBe(4)
    expect(block?.exposedMs).toBeGreaterThan(0)
    expect(block?.weightedActiveMs).toBeGreaterThan(0)
    reader.stop()
  })

  it('does not credit a newly visible block with the previous interval', () => {
    const now = { value: 1000 }
    const { reader, tick, setRowVisible } = setup(now, [{ text: '你好世界' }], 500)
    reader.start()
    setRowVisible(false)
    tick(2)
    setRowVisible(true)
    tick(1)
    expect(reader.takePending().buckets).toEqual([])
    expect(reader.snapshot()[0]?.qualified).toBe(false)
    expect(reader.snapshot()[0]?.dwellMs).toBe(0)
    reader.stop()
  })

  it('records exposed time per block and splits weighted active time', () => {
    const now = { value: 1000 }
    const { reader, tick } = setup(now, [
      { text: '你好世界', rect: { top: 600, height: 400 } },
      { text: 'hello world', rect: { top: 600, height: 400 } },
    ])
    reader.start()
    tick(7)
    const bucket = reader.takePending().buckets[0]
    expect(bucket?.blocks).toHaveLength(2)
    const blockTime = (bucket?.blocks ?? []).reduce((sum, block) => sum + block.exposedMs, 0)
    const weighted = (bucket?.blocks ?? []).reduce((sum, block) => sum + block.weightedActiveMs, 0)
    // 段级暴露各自记录完整可见时长，所以段级之和大于全局活跃时间；加权分摊之和等于全局时间。
    expect(blockTime).toBeGreaterThan(weighted)
    expect(weighted).toBeGreaterThanOrEqual(99)
    expect(weighted).toBeLessThanOrEqual(101)
    reader.stop()
  })

  it('keeps first-visit observation neutral after coverage reaches full span', () => {
    const now = { value: 1000 }
    const { reader, tick, row } = setup(now, [
      { text: '你好世界', rect: { top: 700, height: 200 } },
    ])
    reader.start()
    tick(8)
    let pending = reader.takePending()
    expect(pending.buckets[0]?.blocks[0]?.maxBottom).toBeCloseTo(0.5)
    row.children[0]!.rect.top = 0
    row.children[0]!.rect.height = 100
    tick(2)
    pending = reader.takePending()
    const block = pending.buckets[0]?.blocks[0]
    expect(block?.minTop).toBe(0)
    expect(block?.maxBottom).toBeCloseTo(1)
    tick(3)
    const after = reader.takePending()
    expect(after.buckets[0]?.blocks[0]?.weightedActiveMs ?? 0).toBeGreaterThan(0)
    expect(after.buckets[0]?.blocks[0]?.exposedMs ?? 0).toBeGreaterThan(0)
    expect(reader.snapshot()[0]?.runId).toBeTruthy()
    reader.stop()
  })

  it('splits elapsed time across 5-minute bucket boundaries', () => {
    const now = { value: 298_500 }
    const { reader, tick } = setup(now, [{ text: '你好世界' }], 500)
    reader.start()
    tick(4)
    const buckets = reader.takePending().buckets
    const first = buckets.find((bucket) => bucket.bucketStartMs === 0)
    const second = buckets.find((bucket) => bucket.bucketStartMs === 300_000)
    expect(first?.blocks[0]?.exposedMs).toBe(500)
    expect(first?.blocks[0]?.weightedActiveMs).toBe(500)
    expect(first?.blocks[0]?.runId).toBe(second?.blocks[0]?.runId)
    expect(second?.blocks[0]?.exposedMs).toBe(500)
    expect(second?.blocks[0]?.weightedActiveMs).toBe(500)
    reader.stop()
  })

  it('prefers the visible duplicate sample over a barely visible copy', () => {
    const now = { value: 1000 }
    const { reader, tick, addRow } = setup(now, [{ text: '你好世界' }])
    addRow('你好世界', { top: 790, height: 10 })
    reader.start()
    tick(7)
    expect(reader.takePending().buckets[0]?.blocks[0]?.huks).toBe(4)
    reader.stop()
  })

  it('keeps the run for a short session switch and clears it after 20 seconds away', () => {
    const now = { value: 1000 }
    const { reader, tick, setSessionPresent } = setup(now, [{ text: '你好世界' }])
    reader.start()
    tick(7)
    const first = reader.takePending()
    const firstRunId = first.buckets[0]?.blocks[0]?.runId
    expect(firstRunId).toBeTruthy()
    reader.commit(first)
    setSessionPresent(false)
    tick(100)
    setSessionPresent(true)
    tick(7)
    const shortReturn = reader.takePending()
    expect(
      shortReturn.buckets
        .flatMap((bucket) => bucket.blocks)
        .every((block) => block.runId === firstRunId),
    ).toBe(true)
    reader.commit(shortReturn)
    setSessionPresent(false)
    tick(210)
    expect(reader.snapshot()).toEqual([])
    setSessionPresent(true)
    tick(7)
    const pending = reader.takePending()
    const entries = pending.buckets.flatMap((bucket) => bucket.blocks)
    expect(entries.some((block) => block.runId !== firstRunId)).toBe(true)
    reader.stop()
  })

  it('keeps the run across a paused window longer than 20 seconds', () => {
    const now = { value: 1000 }
    const { reader, tick, setFocus, fireWindow } = setup(now, [{ text: '你好世界' }])
    reader.start()
    tick(7)
    const first = reader.takePending()
    const firstRunId = first.buckets[0]?.blocks[0]?.runId
    reader.commit(first)
    setFocus(false)
    fireWindow('blur')
    tick(250)
    setFocus(true)
    fireWindow('focus')
    tick(10)
    const entries = reader.takePending().buckets.flatMap((bucket) => bucket.blocks)
    expect(entries.length).toBeGreaterThan(0)
    expect(entries.every((block) => block.runId === firstRunId)).toBe(true)
    reader.stop()
  })

  it('forgets an absent session after a delayed sampling callback', () => {
    const now = { value: 1000 }
    const { reader, tick, setSessionPresent } = setup(now, [{ text: '你好世界' }])
    reader.start()
    tick(7)
    const first = reader.takePending()
    const firstRunId = first.buckets[0]?.blocks[0]?.runId
    reader.commit(first)
    setSessionPresent(false)
    now.value += 21_000
    vi.advanceTimersByTime(100)
    expect(reader.snapshot()).toEqual([])
    setSessionPresent(true)
    tick(7)
    const entries = reader.takePending().buckets.flatMap((bucket) => bucket.blocks)
    expect(entries.some((block) => block.runId !== firstRunId)).toBe(true)
    reader.stop()
  })

  it('pauses reading time while editing and after composition end grace', () => {
    const now = { value: 1000 }
    const { reader, tick, fireWindow } = setup(now, [
      { text: '你好世界', rect: { top: 700, height: 200 } },
    ])
    reader.start()
    tick(7)
    reader.commit(reader.takePending())
    fireWindow('input')
    tick(9)
    expect(reader.takePending().buckets).toEqual([])
    tick(1)
    const atGrace = reader.takePending()
    expect(atGrace.buckets[0]?.blocks[0]?.exposedMs ?? 0).toBe(0)
    expect(atGrace.buckets[0]?.blocks[0]?.weightedActiveMs ?? 0).toBe(0)
    reader.commit(atGrace)
    tick(10)
    const resumed = reader.takePending()
    expect(resumed.buckets[0]?.blocks[0]?.exposedMs).toBeGreaterThan(0)
    reader.stop()
  })

  it('suspends reading time while IME composition is active beyond the edit grace', () => {
    const now = { value: 1000 }
    const { reader, tick, fireWindow } = setup(now, [
      { text: '你好世界', rect: { top: 700, height: 200 } },
    ])
    reader.start()
    tick(7)
    reader.commit(reader.takePending())
    fireWindow('compositionstart')
    tick(30)
    expect(reader.takePending().buckets).toEqual([])
    fireWindow('compositionend')
    tick(9)
    expect(reader.takePending().buckets).toEqual([])
    tick(10)
    expect(reader.takePending().buckets[0]?.blocks[0]?.exposedMs).toBeGreaterThan(0)
    reader.stop()
  })

  it('creates a new run after being off-screen for 20 seconds', () => {
    const now = { value: 1000 }
    const { reader, tick, setRowVisible } = setup(now, [{ text: '你好世界' }])
    reader.start()
    tick(7)
    const first = reader.takePending()
    const firstRunId = first.buckets[0]?.blocks[0]?.runId
    expect(firstRunId).toBeTruthy()
    reader.commit(first)
    expect(reader.takePending().buckets).toEqual([])
    setRowVisible(false)
    tick(210)
    expect(reader.snapshot()).toEqual([])
    setRowVisible(true)
    tick(7)
    const pending = reader.takePending()
    const entries = pending.buckets.flatMap((bucket) => bucket.blocks)
    expect(entries.some((block) => block.runId !== firstRunId)).toBe(true)
    reader.stop()
  })

  it('records all visible sessions while counting switches on the largest one', () => {
    const now = { value: 1000 }
    const parts = setup(now, [{ text: '你好世界' }])
    parts.addSession('side', { left: 800, right: 1200, width: 400 })
    parts.reader.start()
    parts.tick(3)
    const viewed = parts.reader
      .takePending()
      .viewedSessions.map((item) => item.sessionId)
      .toSorted()
    expect(viewed).toEqual(['s1', 'side'])
    parts.roots[0]!.rect = { top: 0, bottom: 800, left: 0, right: 100, height: 800, width: 100 }
    parts.tick(2)
    const switches = parts.reader
      .takePending()
      .buckets.reduce((sum, bucket) => sum + bucket.switches, 0)
    expect(switches).toBe(1)
    parts.reader.stop()
  })

  it('pauses when unfocused and cleans up listeners on stop', () => {
    const now = { value: 1000 }
    const { reader, tick, setFocus, fireWindow, listenerCount } = setup(now, [{ text: '你好世界' }])
    reader.start()
    expect(listenerCount()).toBeGreaterThan(0)
    tick(7)
    const before = reader.takePending()
    setFocus(false)
    fireWindow('blur')
    tick(5)
    expect(reader.takePending().buckets).toEqual(before.buckets)
    reader.stop()
    expect(listenerCount()).toBe(0)
  })

  it('commits sent increments without dropping newer pending data', () => {
    const now = { value: 1000 }
    const { reader, tick } = setup(now, [{ text: '你好世界', rect: { top: 700, height: 200 } }])
    reader.start()
    tick(7)
    const first = reader.takePending()
    expect(first.buckets[0]?.blocks).toHaveLength(1)
    reader.commit(first)
    expect(reader.takePending().buckets).toEqual([])
    tick(3)
    const second = reader.takePending()
    expect(second.buckets[0]?.blocks).toHaveLength(1)
    expect(second.buckets[0]?.blocks[0]?.runId).toBe(first.buckets[0]?.blocks[0]?.runId)
    reader.stop()
  })
})
