import { describe, expect, it } from 'vitest'
import {
  dailyBuckets, dayKeysEndingAt, indexAtRatio, pickWindow, polylinePoints, slotLabel, slotTypedValues, slotValues, smooth,
} from '../src/client/charts.tsx'

describe('slotValues', () => {
  it('fills a whole day with zeros and places sparse bins', () => {
    const values = slotValues([
      { slot: 0, readChars: 10, typedChars: 0, visibleMs: 0, activeTypingMs: 0, switches: 0 },
      { slot: 287, readChars: 7, typedChars: 0, visibleMs: 0, activeTypingMs: 0, switches: 0 },
    ])
    expect(values).toHaveLength(288)
    expect(values[0]).toBe(10)
    expect(values[287]).toBe(7)
    expect(values[100]).toBe(0)
  })

  it('ignores a bin outside the day', () => {
    const values = slotValues([{ slot: 300, readChars: 99, typedChars: 0, visibleMs: 0, activeTypingMs: 0, switches: 0 }])
    expect(values).toHaveLength(288)
    expect(Math.max(...values)).toBe(0)
  })
})

describe('slotTypedValues', () => {
  it('fills a zero-filled day with the sparse typed counts', () => {
    const values = slotTypedValues([
      { slot: 5, readChars: 0, typedChars: 12, visibleMs: 0, activeTypingMs: 500, switches: 0 },
    ])
    expect(values).toHaveLength(288)
    expect(values[5]).toBe(12)
    expect(values[6]).toBe(0)
  })
})

describe('dailyBuckets', () => {
  it('pads missing days and keeps ascending order', () => {
    const buckets = dailyBuckets([
      { day: '2026-12-05', readChars: 5, completedChars: 0, missChars: 2, typedChars: 3, visibleMs: 0, activeTypingMs: 0, messages: 0, revisits: 0, switches: 0 },
    ], '2026-12-06', 3)
    expect(buckets.map(bucket => bucket.day)).toEqual(['2026-12-04', '2026-12-05', '2026-12-06'])
    expect(buckets[1]).toEqual({ day: '2026-12-05', readChars: 5, missChars: 2, typedChars: 3 })
    expect(buckets[0]).toEqual({ day: '2026-12-04', readChars: 0, missChars: 0, typedChars: 0 })
  })

  it('supports a thirty day window', () => {
    expect(dailyBuckets([], '2026-12-06', 30)).toHaveLength(30)
  })
})

describe('polylinePoints', () => {
  it('puts the peak at the top and an empty series on the baseline', () => {
    expect(polylinePoints([0, 10], 10, 20)).toBe('0.00,20.00 10.00,0.00')
    expect(polylinePoints([0, 0], 10, 20)).toBe('0.00,20.00 10.00,20.00')
  })

  it('returns nothing for an empty series', () => {
    expect(polylinePoints([], 10, 20)).toBe('')
  })
})

describe('pickWindow', () => {
  const day = Array.from({ length: 288 }, () => 0)

  it('focuses on the span that has data, ending now', () => {
    const values = [...day]
    values[200] = 5
    values[205] = 7
    // 数据跨 8 个桶，正好落在一小时档位内。
    expect(pickWindow(values, 207)).toEqual({ start: 196, end: 207, hours: 1 })
  })

  it('keeps one hour when the span exactly fits it', () => {
    const values = [...day]
    values[89] = 1
    // 从第 89 桶到当前第 100 桶正好 12 个桶，不应扩到两小时。
    expect(pickWindow(values, 100)).toEqual({ start: 89, end: 100, hours: 1 })
  })

  it('widen spacing one bucket earlier widens to two hours', () => {
    const values = [...day]
    values[88] = 1
    expect(pickWindow(values, 100)).toEqual({ start: 77, end: 100, hours: 2 })
  })

  it('widens until the whole active span fits', () => {
    const values = [...day]
    values[10] = 1
    values[200] = 1
    expect(pickWindow(values, 207)).toEqual({ start: 0, end: 207, hours: 24 })
  })

  it('falls back to one hour when the day has no activity', () => {
    expect(pickWindow(day, 100)).toEqual({ start: 89, end: 100, hours: 1 })
  })

  it('honours an explicit range ending now', () => {
    expect(pickWindow(day, 207, 6)).toEqual({ start: 136, end: 207, hours: 6 })
    expect(pickWindow(day, 2, 1)).toEqual({ start: 0, end: 2, hours: 1 })
  })

  it('lets an explicit range be narrower than the data span', () => {
    const values = [...day]
    values[10] = 1
    expect(pickWindow(values, 207, 1)).toEqual({ start: 196, end: 207, hours: 1 })
  })

  it('covers the single first bucket at midnight', () => {
    const values = [...day]
    values[0] = 4
    expect(pickWindow(values, 0)).toEqual({ start: 0, end: 0, hours: 1 })
  })

  it('covers data past the current clock reading', () => {
    const values = [...day]
    values[280] = 3
    expect(pickWindow(values, 207)).toEqual({ start: 269, end: 280, hours: 1 })
  })
})

describe('indexAtRatio', () => {
  it('maps the ends of the plot to the first and last bucket', () => {
    expect(indexAtRatio(0, 12)).toBe(0)
    expect(indexAtRatio(1, 12)).toBe(11)
    expect(indexAtRatio(0.5, 11)).toBe(5)
  })

  it('clamps the ratio into the plot', () => {
    expect(indexAtRatio(-1, 12)).toBe(0)
    expect(indexAtRatio(2, 12)).toBe(11)
  })

  it('returns zero for a single bucket window', () => {
    expect(indexAtRatio(0.7, 1)).toBe(0)
  })
})

describe('smooth', () => {
  it('averages a centered window and keeps the length', () => {
    expect(smooth([0, 3, 0], 3)).toEqual([1.5, 1, 1.5])
  })

  it('averages the ends over the available side only', () => {
    expect(smooth([6, 0], 3)).toEqual([3, 3])
  })

  it('does not lower the last bucket of a steady series', () => {
    // 只在当前窗口内平滑，未来补的零不会把端点压下去。
    expect(smooth([5, 5, 5]).at(-1)).toBe(5)
  })

  it('returns zeros for an all-zero day', () => {
    expect(smooth([0, 0, 0])).toEqual([0, 0, 0])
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

describe('slotLabel', () => {
  it('formats a five minute bin as a clock time', () => {
    expect(slotLabel(0)).toBe('00:00')
    expect(slotLabel(144)).toBe('12:00')
    expect(slotLabel(287)).toBe('23:55')
  })
})