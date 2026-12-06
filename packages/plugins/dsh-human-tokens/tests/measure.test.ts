import { describe, expect, it } from 'vitest'
import {
  advanceBlock, blockUnits, canAdvance, countsAsReading, countsBlockUnit, countsSubtree,
  DROP_MS, FORGET_AFTER_MS, intervalsLength, mergeIntervals, MIN_VISIBLE_PX, poolWeightOf,
  attentionMsFromChars, READ_SPEED, rowIdentity,
  type BlockElement, type BlockProgress, type BlockSample, type Interval,
} from '../src/client/measure.ts'

const FULL: Interval = { start: 0, end: 1 }

function sample(key: string, chars: number, span: Interval = FULL, visiblePx = 400): BlockSample {
  return { key, message: 'm1', sessionId: 's1', chars, span, visiblePx, visible: span.end > span.start }
}

function hidden(key: string, chars: number): BlockSample {
  return { key, message: 'm1', sessionId: 's1', chars, span: { start: 0, end: 0 }, visiblePx: 0, visible: false }
}

function tick(
  previous: BlockProgress | undefined,
  next: BlockSample,
  now: number,
  elapsedMs = 500,
  poolChars?: number,
): BlockProgress {
  const pool = poolChars ?? next.chars * Math.max(0, next.span.end - next.span.start)
  return advanceBlock(previous, next, now, elapsedMs, pool)
}

/** 连续采样若干轮，用来跳过 DROP_MS 门槛。 */
function run(previous: BlockProgress | undefined, next: BlockSample, rounds: number, start = 1000): BlockProgress {
  let block = tick(previous, next, start)
  for (let index = 1; index < rounds; index += 1) block = tick(block, next, start + index * 500)
  return block
}

const EMPTY_RECT = { top: 0, bottom: 0, left: 0, right: 0, height: 0, width: 0 }

function fakeElement(inner: { text: string; parent?: BlockElement | null; hasChild?: boolean }): BlockElement {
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
    expect(mergeIntervals([{ start: 0, end: 0.3 }], { start: 0.2, end: 0.6 })).toEqual([{ start: 0, end: 0.6 }])
  })

  it('keeps disjoint ranges apart', () => {
    expect(mergeIntervals([{ start: 0, end: 0.2 }], { start: 0.5, end: 0.7 })).toEqual([
      { start: 0, end: 0.2 },
      { start: 0.5, end: 0.7 },
    ])
  })

  it('clips to the block and ignores an empty span', () => {
    expect(mergeIntervals([], { start: -0.5, end: 1.5 })).toEqual([{ start: 0, end: 1 }])
    expect(mergeIntervals([{ start: 0, end: 0.2 }], { start: 0.5, end: 0.5 })).toEqual([{ start: 0, end: 0.2 }])
  })

  it('measures the union length', () => {
    expect(intervalsLength([{ start: 0, end: 0.3 }, { start: 0.5, end: 0.9 }])).toBeCloseTo(0.7)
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

  it('shares one read speed between blocks visible at the same time', () => {
    const a = run(undefined, sample('a', 500), 2)
    const b = run(undefined, sample('b', 500), 2)
    const a2 = tick(a, sample('a', 500), 5000, 500, 1000)
    const b2 = tick(b, sample('b', 500), 5000, 500, 1000)
    expect((a2.readChars - a.readChars) + (b2.readChars - b.readChars)).toBeCloseTo(READ_SPEED * 0.5)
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

  it('ignores a sliver thinner than a line', () => {
    const block = run(undefined, sample('a', 100, FULL, MIN_VISIBLE_PX - 1), 10)
    expect(block.readChars).toBe(0)
  })
})

describe('advanceBlock 轮次标识', () => {
  it('keeps the identifier from the stored progress, not from the sample', () => {
    // 采样读数不带轮次标识；如果它覆盖了已有标识，上报会因为空字符串被整批拒绝。
    const first = tick(undefined, sample('a', 100), 1000)
    expect(first.roundId).toBe('')
    const identified = { ...first, roundId: 'r1' }
    const second = tick(identified, sample('a', 100), 1500)
    expect(second.roundId).toBe('r1')
    expect(second.readChars).toBeGreaterThan(identified.readChars)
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

describe('poolWeightOf', () => {
  it('weighs by visible characters', () => {
    expect(poolWeightOf(sample('a', 400, { start: 0, end: 0.25 }))).toBeCloseTo(100)
  })
})

describe('attentionMsFromChars', () => {
  it('converts gained characters back into attention time at the shared speed', () => {
    expect(attentionMsFromChars(1)).toBe(100)
    expect(attentionMsFromChars(10)).toBe(1000)
  })

  it('returns zero for no progress', () => {
    expect(attentionMsFromChars(0)).toBe(0)
    expect(attentionMsFromChars(-1)).toBe(0)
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
  const base = { ariaHidden: false, formula: false, hidden: false, closedDetails: false, table: false, cssHidden: false }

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
      getAttribute: (name: string) => (name === 'data-chat-flow-key'
        ? '["n1","reasoning"]'
        : name === 'data-chat-node-key' ? 'n1'
          : name === 'data-chat-flow-kind' ? 'assistant-step'
            : name === 'data-chat-group-part' ? 'reasoning' : null),
    }
    expect(rowIdentity(element)).toEqual({ key: '["n1","reasoning"]', kind: 'assistant-step', groupPart: 'reasoning' })
  })

  it('falls back to the node key when no flow key is present', () => {
    const element = {
      getAttribute: (name: string) => (name === 'data-chat-node-key' ? 'k1' : name === 'data-chat-flow-kind' ? 'assistant-step' : null),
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