import { describe, expect, it } from 'vitest'
import {
  dailyBuckets,
  dayKeysEndingAt,
  defaultViewport,
  slotAtRatio,
  slotLabel,
  slotReadValues,
  slotRereadValues,
  slotTypedValues,
  smoothSlots,
  zoomViewport,
  ZOOM_SPANS,
} from '../src/client/charts.tsx'

const slot = (over: Partial<Parameters<typeof slotReadValues>[0][number]> & { slot: number }) => ({
  readChars: 0,
  rereadChars: 0,
  typedChars: 0,
  activeReadMs: 0,
  activeRereadMs: 0,
  activeTypingMs: 0,
  switches: 0,
  ...over,
})

describe('slot series', () => {
  it('fills a whole day with zeros and places sparse values', () => {
    const slots = [slot({ slot: 3, readChars: 10, rereadChars: 4, typedChars: 7 })]
    expect(slotReadValues(slots)).toHaveLength(288)
    expect(slotReadValues(slots)[3]).toBe(10)
    expect(slotRereadValues(slots)[3]).toBe(4)
    expect(slotTypedValues(slots)[3]).toBe(7)
    expect(slotReadValues(slots)[4]).toBe(0)
  })

  it('ignores a bin outside the day', () => {
    const values = slotReadValues([slot({ slot: 300, readChars: 5 })])
    expect(Math.max(...values)).toBe(0)
  })
})

describe('smoothSlots', () => {
  it('averages completed buckets with their previous two', () => {
    const values = Array.from({ length: 20 }, (_, index) => index)
    const smoothed = smoothSlots(values, 10, 0)
    expect(smoothed[8]).toBeCloseTo((8 + 7 + 6) / 3)
    expect(smoothed[11]).toBe(0)
  })

  it('keeps a steady rate at the current bucket', () => {
    const values = Array.from({ length: 20 }, () => 12)
    values[10] = 3
    expect(smoothSlots(values, 10, 0.25)[10]).toBeCloseTo(12)
  })

  it('handles the bucket boundary with an empty current bucket', () => {
    const values = Array.from({ length: 20 }, () => 12)
    values[10] = 0
    expect(smoothSlots(values, 10, 0)[10]).toBeCloseTo(12)
  })

  it('averages over the available early-day span', () => {
    const values = Array.from({ length: 5 }, () => 0)
    values[0] = 12
    values[1] = 6
    expect(smoothSlots(values, 1, 0.5)[1]).toBeCloseTo(12)
  })

  it('returns zeros for an empty day', () => {
    expect(smoothSlots([0, 0, 0], 1, 0.5)).toEqual([0, 0, 0])
  })
})
describe('dayKeysEndingAt', () => {
  it('lists consecutive days including today, oldest first', () => {
    expect(dayKeysEndingAt('2026-12-06', 3)).toEqual(['2026-12-04', '2026-12-05', '2026-12-06'])
  })

  it('crosses a month boundary', () => {
    expect(dayKeysEndingAt('2026-03-02', 3)).toEqual(['2026-02-28', '2026-03-01', '2026-03-02'])
  })
})

describe('dailyBuckets', () => {
  it('pads missing days and keeps ascending order', () => {
    const buckets = dailyBuckets(
      [
        {
          day: '2026-12-05',
          readChars: 5,
          completedChars: 0,
          rereadChars: 2,
          typedChars: 3,
          activeReadMs: 0,
          activeRereadMs: 0,
          activeTypingMs: 0,
          messages: 0,
          revisits: 0,
          switches: 0,
        },
      ],
      '2026-12-06',
      3,
    )
    expect(buckets.map((bucket) => bucket.day)).toEqual(['2026-12-04', '2026-12-05', '2026-12-06'])
    expect(buckets[1]).toEqual({ day: '2026-12-05', readChars: 5, rereadChars: 2, typedChars: 3 })
    expect(buckets[0]?.readChars).toBe(0)
  })

  it('supports a thirty day window', () => {
    expect(dailyBuckets([], '2026-12-06', 30)).toHaveLength(30)
  })
})

describe('viewport', () => {
  it('centres three hours around the activity slot and clamps to the day', () => {
    expect(defaultViewport(100)).toEqual({ start: 82, span: 36 })
    expect(defaultViewport(5)).toEqual({ start: 0, span: 36 })
    expect(defaultViewport(287)).toEqual({ start: 252, span: 36 })
  })

  it('zooms through the preset spans around the anchor ratio', () => {
    const start = { start: 100, span: 24 }
    const zoomedOut = zoomViewport(start, 1, 0.5, 287)
    expect(zoomedOut.span).toBe(ZOOM_SPANS[ZOOM_SPANS.indexOf(24) + 1])
    expect(zoomedOut.start + zoomedOut.span / 2).toBeCloseTo(112, 0)
    expect(zoomViewport(start, -1, 0, 287).span).toBe(12)
  })

  it('does not zoom past the limits', () => {
    expect(zoomViewport({ start: 0, span: 288 }, 1, 0.5, 100)).toEqual({ start: 0, span: 288 })
    expect(zoomViewport({ start: 0, span: 12 }, -1, 0.5, 100)).toEqual({ start: 0, span: 12 })
  })

  it('keeps the start no later than now when zooming out near the end', () => {
    const zoomed = zoomViewport({ start: 90, span: 12 }, 1, 1, 100)
    expect(zoomed.start).toBeLessThanOrEqual(100)
  })
})

describe('slotAtRatio', () => {
  it('maps the plot ends to the first and last selectable bucket', () => {
    const viewport = { start: 90, span: 12 }
    expect(slotAtRatio(viewport, 287, 0)).toBe(90)
    expect(slotAtRatio(viewport, 287, 1)).toBe(101)
  })

  it('rounds to the nearest drawn bucket', () => {
    const viewport = { start: 90, span: 12 }
    // 第二个点画在 1/11 处，5% 更靠近它而不是第一个点。
    expect(slotAtRatio(viewport, 287, 0.05)).toBe(91)
  })

  it('never selects a bucket in the future', () => {
    expect(slotAtRatio({ start: 90, span: 12 }, 95, 1)).toBe(95)
  })

  it('returns undefined when the viewport is entirely in the future', () => {
    expect(slotAtRatio({ start: 100, span: 12 }, 50, 0.5)).toBeUndefined()
  })
})
describe('slotLabel', () => {
  it('formats a five minute bin as a clock time', () => {
    expect(slotLabel(0)).toBe('00:00')
    expect(slotLabel(144)).toBe('12:00')
    expect(slotLabel(287)).toBe('23:55')
  })
})
