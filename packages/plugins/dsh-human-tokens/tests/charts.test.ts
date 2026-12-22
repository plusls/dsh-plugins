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
  readHuks: 0,
  rereadHuks: 0,
  typedHuks: 0,
  firstReadMs: 0,
  rereadMs: 0,
  typingMs: 0,
  revisits: 0,
  switches: 0,
  ...over,
})

describe('slot series', () => {
  it('fills a whole day with zeros and places sparse values', () => {
    const slots = [slot({ slot: 3, readHuks: 10, rereadHuks: 4, typedHuks: 7 })]
    expect(slotReadValues(slots)).toHaveLength(288)
    expect(slotReadValues(slots)[3]).toBe(10)
    expect(slotRereadValues(slots)[3]).toBe(4)
    expect(slotTypedValues(slots)[3]).toBe(7)
    expect(slotReadValues(slots)[4]).toBe(0)
  })

  it('ignores a bin outside the day', () => {
    const values = slotReadValues([slot({ slot: 300, readHuks: 5 })])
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

  it('handles an empty current bucket and the early-day window', () => {
    const values = Array.from({ length: 20 }, () => 12)
    values[10] = 0
    expect(smoothSlots(values, 10, 0)[10]).toBeCloseTo(12)
    const early = [12, 6, 0, 0, 0]
    expect(smoothSlots(early, 1, 0.5)[1]).toBeCloseTo(12)
    expect(smoothSlots([0, 0, 0], 1, 0.5)).toEqual([0, 0, 0])
  })
})

describe('dayBuckets', () => {
  it('lists consecutive days including today and crosses month boundaries', () => {
    expect(dayKeysEndingAt('2026-12-06', 3)).toEqual(['2026-12-04', '2026-12-05', '2026-12-06'])
    expect(dayKeysEndingAt('2026-03-02', 3)).toEqual(['2026-02-28', '2026-03-01', '2026-03-02'])
  })

  it('pads missing days and keeps ascending order', () => {
    const buckets = dailyBuckets(
      [
        {
          day: '2026-12-05',
          readHuks: 5,
          rereadHuks: 2,
          typedHuks: 3,
          firstReadMs: 0,
          rereadMs: 0,
          typingMs: 0,
          revisits: 0,
          switches: 0,
        },
      ],
      '2026-12-06',
      3,
    )
    expect(buckets.map((bucket) => bucket.day)).toEqual(['2026-12-04', '2026-12-05', '2026-12-06'])
    expect(buckets[1]).toEqual({ day: '2026-12-05', readHuks: 5, rereadHuks: 2, typedHuks: 3 })
    expect(buckets[0]?.readHuks).toBe(0)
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
    expect(zoomViewport({ start: 0, span: 288 }, 1, 0.5, 100)).toEqual({ start: 0, span: 288 })
    expect(zoomViewport({ start: 0, span: 12 }, -1, 0.5, 100)).toEqual({ start: 0, span: 12 })
    expect(zoomViewport({ start: 90, span: 12 }, 1, 1, 100).start).toBeLessThanOrEqual(100)
  })

  it('maps edges and keeps buckets selectable only up to now', () => {
    const viewport = { start: 90, span: 12 }
    expect(slotAtRatio(viewport, 287, 0)).toBe(90)
    expect(slotAtRatio(viewport, 287, 1)).toBe(101)
    expect(slotAtRatio(viewport, 287, 0.05)).toBe(91)
    expect(slotAtRatio(viewport, 95, 1)).toBe(95)
    expect(slotAtRatio({ start: 100, span: 12 }, 50, 0.5)).toBeUndefined()
    expect(slotLabel(0)).toBe('00:00')
    expect(slotLabel(144)).toBe('12:00')
    expect(slotLabel(287)).toBe('23:55')
  })
})
