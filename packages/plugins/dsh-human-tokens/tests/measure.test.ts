import { describe, expect, it } from 'vitest'
import {
  advanceBlock,
  attentionOf,
  blockUnits,
  canAdvance,
  countsAsReading,
  countsBlockUnit,
  countsSubtree,
  DROP_MS,
  FORGET_AFTER_MS,
  hasProgressRoom,
  intervalsLength,
  mergeIntervals,
  messageKeyOf,
  MIN_VISIBLE_PX,
  poolWeightOf,
  READ_SPEED,
  rowIdentity,
  type BlockElement,
  type BlockProgress,
  type BlockSample,
  type Interval,
} from '../src/client/measure.ts'

const FULL: Interval = { start: 0, end: 1 }

function sample(key: string, chars: number, span: Interval = FULL, visiblePx = 400): BlockSample {
  return {
    key,
    message: 'm1',
    sessionId: 's1',
    chars,
    span,
    visiblePx,
    visible: span.end > span.start,
  }
}

function hidden(key: string, chars: number): BlockSample {
  return {
    key,
    message: 'm1',
    sessionId: 's1',
    chars,
    span: { start: 0, end: 0 },
    visiblePx: 0,
    visible: false,
  }
}

function tick(
  previous: BlockProgress | undefined,
  next: BlockSample,
  now: number,
  attentionMs = 500,
  active = true,
): BlockProgress {
  return advanceBlock(previous, next, now, {
    elapsedMs: 500,
    attentionMs: active ? attentionMs : 0,
    active,
  })
}

/** 连续采样若干轮，用来跳过 DROP_MS 门槛。 */
function run(
  previous: BlockProgress | undefined,
  next: BlockSample,
  rounds: number,
  start = 1000,
): BlockProgress {
  let block = tick(previous, next, start)
  for (let index = 1; index < rounds; index += 1) block = tick(block, next, start + index * 500)
  return block
}

const EMPTY_RECT = { top: 0, bottom: 0, left: 0, right: 0, height: 0, width: 0 }

function fakeElement(inner: {
  text: string
  parent?: BlockElement | null
  hasChild?: boolean
}): BlockElement {
  return {
    nodeType: 1,
    tagName: 'P',
    textContent: inner.text,
    childNodes: [],
    parentElement: inner.parent ?? null,
    getAttribute: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => EMPTY_RECT,
    closest: () => null,
    querySelectorAll: () => [],
    // 只用于判断「是否还有更内层的块」，返回非空即可。
    querySelector: () => (inner.hasChild === true ? (inner.parent ?? null) : null),
  }
}

describe('mergeIntervals', () => {
  it('merges overlapping ranges', () => {
    expect(mergeIntervals([{ start: 0, end: 0.3 }], { start: 0.2, end: 0.6 })).toEqual([
      { start: 0, end: 0.6 },
    ])
  })

  it('keeps disjoint ranges apart', () => {
    expect(mergeIntervals([{ start: 0, end: 0.2 }], { start: 0.5, end: 0.7 })).toEqual([
      { start: 0, end: 0.2 },
      { start: 0.5, end: 0.7 },
    ])
  })

  it('clips to the block and ignores an empty span', () => {
    expect(mergeIntervals([], { start: -0.5, end: 1.5 })).toEqual([{ start: 0, end: 1 }])
    expect(mergeIntervals([{ start: 0, end: 0.2 }], { start: 0.5, end: 0.5 })).toEqual([
      { start: 0, end: 0.2 },
    ])
  })

  it('measures the union length', () => {
    expect(
      intervalsLength([
        { start: 0, end: 0.3 },
        { start: 0.5, end: 0.9 },
      ]),
    ).toBeCloseTo(0.7)
  })
})

describe('advanceBlock 起步', () => {
  it('records coverage on the first sight but does not advance yet', () => {
    const first = tick(undefined, sample('a', 100), 1000)
    expect(first.readChars).toBe(0)
    expect(intervalsLength(first.intervals)).toBeCloseTo(1)
    expect(first.visibleMs).toBe(500)
  })

  it('leaves the first sight uncredited, so a block seen once never advances', () => {
    const first = tick(undefined, sample('a', 100), 1000)
    expect(first.visibleMs).toBeGreaterThanOrEqual(DROP_MS)
    expect(first.readChars).toBe(0)
    const second = tick(first, sample('a', 100), 1500)
    expect(second.readChars).toBeGreaterThan(0)
  })
})

describe('advanceBlock 推进', () => {
  it('advances at the shared read speed', () => {
    const warmed = run(undefined, sample('a', 1000), 2)
    const next = tick(warmed, sample('a', 1000), 5000)
    expect(next.readChars - warmed.readChars).toBeCloseTo(READ_SPEED * 0.5)
  })

  it('keeps the total advance within one read speed when both blocks share the interval', () => {
    const a = run(undefined, sample('a', 500), 2)
    const b = run(undefined, sample('b', 500), 2)
    const weightA = poolWeightOf(sample('a', 500))
    const weightB = poolWeightOf(sample('b', 500))
    const shareA = attentionOf(sample('a', 500), 500, weightA + weightB)
    const shareB = attentionOf(sample('b', 500), 500, weightA + weightB)
    expect(shareA + shareB).toBeCloseTo(500)
    const a2 = tick(a, sample('a', 500), 5000, shareA)
    const b2 = tick(b, sample('b', 500), 5000, shareB)
    expect(a2.readChars - a.readChars + (b2.readChars - b.readChars)).toBeCloseTo(READ_SPEED * 0.5)
    expect(a2.readChars - a.readChars).toBeCloseTo((READ_SPEED * shareA) / 1000)
  })

  it('never advances past the accumulated coverage', () => {
    const block = run(undefined, sample('a', 100, { start: 0, end: 0.3 }), 80)
    expect(block.readChars).toBeCloseTo(30)
    expect(block.readChars).toBeLessThanOrEqual(30)
  })

  it('keeps advancing while new coverage appears', () => {
    const first = run(undefined, sample('a', 1000, { start: 0, end: 0.5 }), 120)
    const capped = first.readChars
    expect(capped).toBeCloseTo(500)
    const scrolled = run(first, sample('a', 1000, { start: 0.5, end: 1 }), 2, 50_000)
    expect(scrolled.readChars).toBeGreaterThan(capped)
  })

  it('stops advancing after the cap but still records the observation', () => {
    const capped = run(undefined, sample('a', 10), 40)
    expect(capped.readChars).toBeCloseTo(10)
    const later = tick(capped, sample('a', 10), 100_000, 500)
    expect(later.readChars).toBeCloseTo(10)
    expect(later.visibleMs).toBe(capped.visibleMs + 500)
  })

  it('ignores idle samples entirely except for visibility timestamps', () => {
    const active = tick(undefined, sample('a', 100), 1000)
    const idle = tick(active, sample('a', 100), 1500, 500, false)
    expect(idle.readChars).toBe(active.readChars)
    expect(idle.visibleMs).toBe(active.visibleMs)
    expect(idle.intervals).toEqual(active.intervals)
    expect(idle.lastSeen).toBe(1500)
  })

  it('ignores a sliver thinner than a line', () => {
    const block = run(undefined, sample('a', 100, FULL, MIN_VISIBLE_PX - 1), 10)
    expect(block.readChars).toBe(0)
  })
})

describe('canAdvance', () => {
  it('refuses a block that was never on screen', () => {
    expect(canAdvance(undefined, sample('a', 100))).toBe(false)
  })

  it('refuses a block that is not being seen this round', () => {
    const first = tick(undefined, sample('a', 100), 1000)
    expect(canAdvance(first, hidden('a', 100))).toBe(false)
  })

  it('refuses a block that already reached its coverage', () => {
    const block = run(undefined, sample('a', 100), 80)
    expect(canAdvance(block, sample('a', 100))).toBe(false)
  })

  it('admits the same block again once new coverage is revealed', () => {
    const block = run(undefined, sample('a', 1000, { start: 0, end: 0.5 }), 120)
    expect(canAdvance(block, sample('a', 1000, { start: 0, end: 0.5 }))).toBe(false)
    expect(canAdvance(block, sample('a', 1000, { start: 0.5, end: 1 }))).toBe(true)
  })
})

describe('attentionOf', () => {
  it('splits the interval by visible characters and conserves it', () => {
    const a = sample('a', 400, { start: 0, end: 0.25 })
    const b = sample('b', 100)
    const total = poolWeightOf(a) + poolWeightOf(b)
    expect(attentionOf(a, 500, total) + attentionOf(b, 500, total)).toBeCloseTo(500)
    expect(attentionOf(a, 500, total)).toBeCloseTo(250)
  })

  it('returns zero without time or visible weight', () => {
    expect(attentionOf(sample('a', 100), 0, 100)).toBe(0)
    expect(attentionOf(sample('a', 100), 500, 0)).toBe(0)
  })
})

describe('poolWeightOf', () => {
  it('weighs by visible characters', () => {
    expect(poolWeightOf(sample('a', 400, { start: 0, end: 0.25 }))).toBeCloseTo(100)
  })
})

describe('hasProgressRoom', () => {
  it('reports room for a fresh visible block', () => {
    expect(hasProgressRoom(undefined, sample('a', 100))).toBe(true)
  })

  it('reports no room once the coverage cap is reached', () => {
    const filled = run(undefined, sample('a', 100), 80)
    expect(filled.readChars).toBeCloseTo(100)
    expect(hasProgressRoom(filled, sample('a', 100))).toBe(false)
  })

  it('reports room again when a new part becomes visible', () => {
    const half = run(undefined, sample('a', 100, { start: 0, end: 0.5 }), 80)
    expect(hasProgressRoom(half, sample('a', 100, { start: 0, end: 0.5 }))).toBe(false)
    expect(hasProgressRoom(half, sample('a', 100, { start: 0.5, end: 1 }))).toBe(true)
  })
})

describe('messageKeyOf', () => {
  it('is stable and independent of the session', () => {
    expect(messageKeyOf('n1', ['hello', 'world'])).toBe(messageKeyOf('n1', ['hello', 'world']))
  })

  it('changes with content, block split or node', () => {
    const base = messageKeyOf('n1', ['hello', 'world'])
    expect(messageKeyOf('n1', ['hello', 'worlds'])).not.toBe(base)
    expect(messageKeyOf('n1', ['hello world'])).not.toBe(base)
    expect(messageKeyOf('n2', ['hello', 'world'])).not.toBe(base)
  })
})

describe('blockUnits', () => {
  it('keeps the outermost block so a tight list item keeps its own text', () => {
    const row = fakeElement({ text: 'row' })
    const parentItem = fakeElement({ text: '父项子项', parent: row })
    const childItem = fakeElement({ text: '子项', parent: parentItem })
    expect(blockUnits([parentItem, childItem], row)).toEqual([parentItem])
  })

  it('keeps sibling blocks separate', () => {
    const row = fakeElement({ text: 'row' })
    const first = fakeElement({ text: '一', parent: row })
    const second = fakeElement({ text: '二', parent: row })
    expect(blockUnits([first, second], row)).toEqual([first, second])
  })

  it('falls back to the whole row when there is no block element', () => {
    const row = fakeElement({ text: 'plain' })
    expect(blockUnits([], row)).toEqual([row])
  })
})

describe('countsBlockUnit', () => {
  it('counts paragraphs and code', () => {
    expect(countsBlockUnit({ tag: 'p', streaming: false })).toBe(true)
    expect(countsBlockUnit({ tag: 'pre', streaming: false })).toBe(true)
  })

  it('skips tables and streaming messages', () => {
    expect(countsBlockUnit({ tag: 'table', streaming: false })).toBe(false)
    expect(countsBlockUnit({ tag: 'p', streaming: true })).toBe(false)
  })
})

describe('countsSubtree', () => {
  const base = {
    ariaHidden: false,
    formula: false,
    hidden: false,
    closedDetails: false,
    table: false,
    cssHidden: false,
  }

  it('counts ordinary text', () => {
    expect(countsSubtree(base)).toBe(true)
  })

  it('skips hidden, collapsed, decorative, formula and table subtrees', () => {
    expect(countsSubtree({ ...base, hidden: true })).toBe(false)
    expect(countsSubtree({ ...base, closedDetails: true })).toBe(false)
    expect(countsSubtree({ ...base, ariaHidden: true })).toBe(false)
    expect(countsSubtree({ ...base, formula: true })).toBe(false)
    expect(countsSubtree({ ...base, table: true })).toBe(false)
  })

  it('skips elements hidden by CSS', () => {
    expect(countsSubtree({ ...base, cssHidden: true })).toBe(false)
  })
})

describe('countsAsReading', () => {
  it('counts only the assistant response row', () => {
    expect(countsAsReading({ kind: 'assistant-step', groupPart: null })).toBe(true)
    expect(countsAsReading({ kind: 'assistant-step', groupPart: 'response' })).toBe(true)
  })

  it('skips reasoning, user and tool rows', () => {
    expect(countsAsReading({ kind: 'assistant-step', groupPart: 'reasoning' })).toBe(false)
    expect(countsAsReading({ kind: 'user', groupPart: null })).toBe(false)
    expect(countsAsReading({ kind: 'tool', groupPart: null })).toBe(false)
  })
})

describe('rowIdentity', () => {
  it('prefers the flow key and reports the group', () => {
    const element = {
      getAttribute: (name: string) =>
        name === 'data-chat-flow-key'
          ? '["n1","reasoning"]'
          : name === 'data-chat-node-key'
            ? 'n1'
            : name === 'data-chat-flow-kind'
              ? 'assistant-step'
              : name === 'data-chat-group-part'
                ? 'reasoning'
                : null,
    }
    expect(rowIdentity(element)).toEqual({
      key: '["n1","reasoning"]',
      kind: 'assistant-step',
      groupPart: 'reasoning',
    })
  })

  it('falls back to the node key when no flow key is present', () => {
    const element = {
      getAttribute: (name: string) =>
        name === 'data-chat-node-key'
          ? 'k1'
          : name === 'data-chat-flow-kind'
            ? 'assistant-step'
            : null,
    }
    expect(rowIdentity(element)).toEqual({ key: 'k1', kind: 'assistant-step', groupPart: null })
  })

  it('ignores a row without a key', () => {
    expect(rowIdentity({ getAttribute: () => null })).toBeUndefined()
  })
})

describe('FORGET_AFTER_MS', () => {
  it('is shorter than a minute, so a paragraph is re-measured soon after leaving', () => {
    expect(FORGET_AFTER_MS).toBeLessThanOrEqual(60_000)
  })
})
