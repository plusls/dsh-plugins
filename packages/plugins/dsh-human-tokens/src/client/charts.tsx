import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import type { DatedStats, SlotStats } from '../host/stats.ts'
import { compact } from './format.ts'
import { slotOf } from './time.ts'

/** 一天有多少个 5 分钟桶，与 Host 端一致。 */
const SLOTS_PER_DAY = 288
/** 每个小时的桶数。 */
const SLOTS_PER_HOUR = 12
/** 平滑窗口，3 个 5 分钟桶 = 15 分钟。 */
const SMOOTH_SLOTS = 3
/** 默认窗口，36 个桶 = 3 小时。 */
const DEFAULT_SPAN = 36
/** 缩放档位，单位是 5 分钟桶。 */
export const ZOOM_SPANS: readonly number[] = [12, 24, 36, 48, 72, 96, 144, SLOTS_PER_DAY]

const WIDTH = 100
const HEIGHT = 24

const COLORS = {
  read: 'var(--dsw-alias-chart-messages)',
  reread: 'var(--dsw-alias-state-warn-primary)',
  typed: 'var(--dsw-alias-state-success-primary)',
} as const

/** 曲线当前展示的桶范围。 */
export interface Viewport {
  readonly start: number
  readonly span: number
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function slotSeries(slots: readonly SlotStats[], pick: (slot: SlotStats) => number): number[] {
  const values = Array.from({ length: SLOTS_PER_DAY }, () => 0)
  for (const slot of slots) {
    if (slot.slot >= 0 && slot.slot < SLOTS_PER_DAY) values[slot.slot] = pick(slot)
  }
  return values
}

/** 5 分钟读入序列。 */
export function slotReadValues(slots: readonly SlotStats[]): number[] {
  return slotSeries(slots, (slot) => slot.readChars)
}

/** 5 分钟回读序列。 */
export function slotRereadValues(slots: readonly SlotStats[]): number[] {
  return slotSeries(slots, (slot) => slot.rereadChars)
}

/** 5 分钟输入序列。 */
export function slotTypedValues(slots: readonly SlotStats[]): number[] {
  return slotSeries(slots, (slot) => slot.typedChars)
}

/**
 * 把日期键换算成连续日期序号，用于比较与加减。
 * @param day - YYYY-MM-DD。
 * @returns UTC 日序号。
 */
function dayNumber(day: string): number {
  const [year, month, rest] = day.split('-').map(Number)
  return Date.UTC(year ?? 0, (month ?? 1) - 1, rest ?? 1) / 86_400_000
}

/**
 * 生成以某天结尾、连续 count 天的日期键，按时间正序。
 * @param today - 结束日期键。
 * @param count - 天数，默认 7。
 * @returns YYYY-MM-DD 列表。
 */
export function dayKeysEndingAt(today: string, count = 7): string[] {
  const base = dayNumber(today)
  const keys: string[] = []
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    const day = new Date((base - offset) * 86_400_000)
    keys.push(day.toISOString().slice(0, 10))
  }
  return keys
}

/** 日趋势里的一天。 */
export interface DailyBucket {
  readonly day: string
  readonly readChars: number
  readonly rereadChars: number
  readonly typedChars: number
}

/**
 * 把最近若干天的日汇总补齐成固定长度的时间序列。
 * @param days - Host 返回的日汇总，可能只有有记录的天。
 * @param today - 结束日期键。
 * @param period - 展示天数。
 * @returns 按时间正序、长度等于 period 的桶。
 */
export function dailyBuckets(
  days: readonly DatedStats[],
  today: string,
  period: number,
): DailyBucket[] {
  const byDay = new Map(days.map((day) => [day.day, day]))
  return dayKeysEndingAt(today, period).map((day) => {
    const row = byDay.get(day)
    return {
      day,
      readChars: row?.readChars ?? 0,
      rereadChars: row?.rereadChars ?? 0,
      typedChars: row?.typedChars ?? 0,
    }
  })
}

/**
 * 桶序号对应的本地时刻文本。
 * @param slot - 第几个 5 分钟桶。
 * @returns HH:MM。
 */
export function slotLabel(slot: number): string {
  const minutes = slot * 5
  const hour = `${Math.floor(minutes / 60)}`.padStart(2, '0')
  const minute = `${minutes % 60}`.padStart(2, '0')
  return `${hour}:${minute}`
}

/**
 * 过去 15 分钟的平滑值。已完成桶取自己和前两个桶的平均，
 * 当前桶按已经过去的时间比例加权，窗口两端只计实际经过的部分。
 * @param values - 一整天的序列。
 * @param currentSlot - 当前桶序号。
 * @param progress - 当前桶已经过去的比例，0 到 1。
 * @returns 等长的新序列，当前桶之后为零。
 */
export function smoothSlots(
  values: readonly number[],
  currentSlot: number,
  progress: number,
): number[] {
  const result = Array.from({ length: values.length }, () => 0)
  const last = Math.min(currentSlot, values.length - 1)
  for (let index = 0; index <= last; index += 1) {
    if (index < last) {
      let sum = 0
      let count = 0
      for (let offset = 0; offset < SMOOTH_SLOTS; offset += 1) {
        const source = index - offset
        if (source < 0) break
        sum += values[source] ?? 0
        count += 1
      }
      result[index] = count > 0 ? sum / count : 0
      continue
    }
    // 窗口是截至现在的一整段 15 分钟：当前桶的值只覆盖已过去的部分，直接累加计数；
    // 再往前三个桶只取窗口还覆盖到的部分，最后除以窗口长度得到平均桶速。
    let sum = 0
    for (let offset = 0; offset <= SMOOTH_SLOTS - 1; offset += 1) {
      const source = index - offset
      if (source < 0) break
      sum += values[source] ?? 0
    }
    if (index >= SMOOTH_SLOTS) sum += (values[index - SMOOTH_SLOTS] ?? 0) * (1 - progress)
    const duration = index >= SMOOTH_SLOTS ? SMOOTH_SLOTS : index + progress
    result[index] = duration > 0 ? sum / duration : 0
  }
  return result
}
/**
 * 默认视口：以某桶为中心取 3 小时，贴边时向内收。
 * @param center - 中心桶序号。
 * @returns 视口。
 */
export function defaultViewport(center: number): Viewport {
  return {
    start: clamp(Math.round(center - DEFAULT_SPAN / 2), 0, SLOTS_PER_DAY - DEFAULT_SPAN),
    span: DEFAULT_SPAN,
  }
}

/**
 * 按档位缩放视口，用光标或选中点在视口中的比例作为锚点。
 * @param viewport - 当前视口。
 * @param steps - 正数缩小范围（档位变大），负数放大。
 * @param ratio - 锚点在视口中的横向比例。
 * @param currentSlot - 当前桶序号，保证起始桶不晚于现在。
 * @returns 新视口。
 */
export function zoomViewport(
  viewport: Viewport,
  steps: number,
  ratio: number,
  currentSlot: number,
): Viewport {
  const found = ZOOM_SPANS.indexOf(viewport.span)
  const currentIndex = found >= 0 ? found : ZOOM_SPANS.indexOf(DEFAULT_SPAN)
  const nextSpan =
    ZOOM_SPANS[clamp(currentIndex + steps, 0, ZOOM_SPANS.length - 1)] ?? viewport.span
  if (nextSpan === viewport.span) return viewport
  const clampedRatio = clamp(ratio, 0, 1)
  const anchor = viewport.start + clampedRatio * viewport.span
  const upper = Math.max(0, Math.min(SLOTS_PER_DAY - nextSpan, currentSlot))
  const nextStart = clamp(Math.round(anchor - clampedRatio * nextSpan), 0, upper)
  return { start: nextStart, span: nextSpan }
}

/**
 * 视口里可以选中的最后一个桶，不能落在未来。
 * @param viewport - 视口。
 * @param currentSlot - 当前桶序号。
 * @returns 最后一个可选桶；整个视口都在未来时返回 -1。
 */
function selectableEnd(viewport: Viewport, currentSlot: number): number {
  return Math.min(viewport.start + viewport.span - 1, currentSlot)
}

function ratioAt(clientX: number, rect: DOMRect): number {
  return rect.width <= 0 ? 0 : (clientX - rect.left) / rect.width
}

/**
 * 把视口里的相对横坐标换算成可选的桶。与绘图的 (span - 1) 等距坐标保持一致，
 * 结果裁剪到已经发生的桶。
 * @param viewport - 当前视口。
 * @param currentSlot - 当前桶序号。
 * @param ratio - 相对横坐标，0 到 1。
 * @returns 桶序号；视口全在未来时 undefined。
 */
export function slotAtRatio(
  viewport: Viewport,
  currentSlot: number,
  ratio: number,
): number | undefined {
  const last = selectableEnd(viewport, currentSlot)
  if (last < viewport.start) return undefined
  const offset = Math.round(clamp(ratio, 0, 1) * (viewport.span - 1))
  return clamp(viewport.start + offset, viewport.start, last)
}

interface LineSeries {
  readonly label: string
  readonly color: string
  /** 已经平滑过的整日序列。 */
  readonly values: readonly number[]
}

interface LineChartProps {
  readonly title: string
  readonly unit: string
  readonly series: readonly LineSeries[]
  readonly viewport: Viewport
  readonly currentSlot: number
  readonly selectedSlot: number | undefined
  readonly onSelect: (slot: number) => void
  readonly onWheelZoom: (steps: number, ratio: number) => void
}

/**
 * 一条多序列的 5 分钟曲线，横轴是当前缩放视口，悬停、点击和方向键都能选点。
 */
function LineChart(props: LineChartProps) {
  const svgRef = useRef<SVGSVGElement | null>(null)
  const wheelAccum = useRef(0)
  const lastPointer = useRef(0)
  const latest = useRef(props)
  latest.current = props
  const { viewport, currentSlot } = props
  const endSelectable = selectableEnd(viewport, currentSlot)
  const visibleStart = viewport.start
  const visibleEnd = Math.min(viewport.start + viewport.span, currentSlot + 1)
  const selected = props.selectedSlot
  const max = Math.max(
    1,
    ...props.series.flatMap((series) =>
      series.values.slice(visibleStart, Math.max(visibleEnd, visibleStart)),
    ),
  )
  const xFor = (slot: number): number =>
    viewport.span <= 1 ? 0 : ((slot - viewport.start) / (viewport.span - 1)) * WIDTH
  const pointsOf = (values: readonly number[]): string => {
    if (visibleEnd <= visibleStart) return ''
    return Array.from({ length: visibleEnd - visibleStart }, (_, offset) => {
      const slot = visibleStart + offset
      const y = HEIGHT - ((values[slot] ?? 0) / max) * HEIGHT
      return `${xFor(slot).toFixed(2)},${y.toFixed(2)}`
    }).join(' ')
  }
  const select = (ratio: number): void => {
    const slot = slotAtRatio(viewport, currentSlot, ratio)
    if (slot === undefined || slot === selected) return
    props.onSelect(slot)
  }
  const selectAt = (event: PointerEvent<SVGSVGElement>): void => {
    select(ratioAt(event.clientX, event.currentTarget.getBoundingClientRect()))
  }
  const onPointerMove = (event: PointerEvent<SVGSVGElement>): void => {
    const now = Date.now()
    if (now - lastPointer.current < 80) return
    lastPointer.current = now
    selectAt(event)
  }
  useEffect(() => {
    const node = svgRef.current
    if (node === null) return undefined
    // React 把 wheel 当被动监听，只能挂原生监听才能阻止面板跟着滚动。
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1
      wheelAccum.current += event.deltaY * unit
      if (Math.abs(wheelAccum.current) < 40) return
      const steps = wheelAccum.current > 0 ? 1 : -1
      wheelAccum.current = 0
      const rect = node.getBoundingClientRect()
      latest.current.onWheelZoom(steps, ratioAt(event.clientX, rect))
    }
    node.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      node.removeEventListener('wheel', onWheel)
    }
  }, [])
  const onKey = (event: KeyboardEvent<SVGSVGElement>): void => {
    if (endSelectable < viewport.start) return
    const current = selected ?? endSelectable
    let next: number
    if (event.key === 'ArrowLeft') next = current - 1
    else if (event.key === 'ArrowRight') next = current + 1
    else if (event.key === 'Home') next = viewport.start
    else if (event.key === 'End') next = endSelectable
    else return
    event.preventDefault()
    props.onSelect(clamp(next, viewport.start, endSelectable))
  }
  const selectedText =
    selected === undefined
      ? ''
      : props.series
          .map((series) => `${series.label} ${compact(series.values[selected] ?? 0)} ${props.unit}`)
          .join(' · ')
  const label =
    `${props.title}，${slotLabel(viewport.start)} 到 ${slotLabel(viewport.start + viewport.span - 1)}` +
    (selected === undefined ? '' : `，选中 ${slotLabel(selected)} ${selectedText}`)
  return (
    <div className="ht-chart">
      <div className="ht-chartHead">
        <div className="ht-chartTitleBlock">
          <span className="ht-chartTitle">{props.title}</span>
          <span className="ht-chartHint" aria-live="polite">
            {selected === undefined
              ? `${slotLabel(viewport.start)} 到 ${slotLabel(viewport.start + viewport.span - 1)}`
              : `${slotLabel(selected)} · ${selectedText}`}
          </span>
        </div>
      </div>
      {props.series.length > 1 ? (
        <div className="ht-legend">
          {props.series.map((series) => (
            <span className="ht-legendItem" key={series.label}>
              <span className="ht-legendDot" style={{ background: series.color }} />
              {series.label}
            </span>
          ))}
        </div>
      ) : null}
      <div className="ht-chartFrame">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          role="group"
          aria-label={label}
          tabIndex={0}
          onPointerMove={onPointerMove}
          onClick={selectAt}
          onKeyDown={onKey}
        >
          {[0.25, 0.5, 0.75].map((ratio) => (
            <line
              key={ratio}
              x1="0"
              x2={WIDTH}
              y1={HEIGHT * ratio}
              y2={HEIGHT * ratio}
              stroke="var(--dsw-alias-border-l1)"
              strokeWidth="0.3"
              vectorEffect="non-scaling-stroke"
            />
          ))}
          <line
            x1="0"
            x2={WIDTH}
            y1={HEIGHT}
            y2={HEIGHT}
            stroke="var(--dsw-alias-border-l2)"
            strokeWidth="0.5"
            vectorEffect="non-scaling-stroke"
          />
          {props.series.map((series) => (
            <polyline
              key={series.label}
              points={pointsOf(series.values)}
              fill="none"
              stroke={series.color}
              strokeWidth="0.7"
              vectorEffect="non-scaling-stroke"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ))}
          {selected === undefined || visibleEnd <= visibleStart ? null : (
            <g>
              <line
                x1={xFor(selected)}
                x2={xFor(selected)}
                y1="0"
                y2={HEIGHT}
                stroke="var(--dsw-alias-border-l3)"
                strokeWidth="0.4"
                strokeDasharray="1 1"
                vectorEffect="non-scaling-stroke"
              />
              {props.series.map((series) => (
                <circle
                  key={series.label}
                  cx={xFor(selected)}
                  cy={HEIGHT - ((series.values[selected] ?? 0) / max) * HEIGHT}
                  r="0.9"
                  fill={series.color}
                  stroke="var(--dsw-alias-bg-layer-2)"
                  strokeWidth="0.35"
                />
              ))}
            </g>
          )}
        </svg>
        {max <= 1 && props.series.every((series) => series.values.every((value) => value === 0)) ? (
          <div className="ht-chartEmpty">这段时间暂无记录</div>
        ) : null}
      </div>
      <div className="ht-chartAxis">
        <span>{slotLabel(viewport.start)}</span>
        <span>{slotLabel(viewport.start + Math.floor(viewport.span / 2))}</span>
        <span>{slotLabel(viewport.start + viewport.span - 1)}</span>
      </div>
    </div>
  )
}

function shortDay(day: string): string {
  return `${day.slice(5, 7)}-${day.slice(8, 10)}`
}

interface DailySeries {
  readonly label: string
  readonly color: string
  readonly value: (bucket: DailyBucket) => number
}

interface DailyChartProps {
  readonly title: string
  readonly buckets: readonly DailyBucket[]
  readonly today: string
  readonly series: readonly DailySeries[]
  readonly periodControl?: {
    readonly period: number
    readonly setPeriod: (period: 7 | 30) => void
  }
}

function DailyChart(props: DailyChartProps) {
  const [hover, setHover] = useState<string | undefined>(undefined)
  const { buckets, series } = props
  const totals = buckets.map((bucket) => series.reduce((sum, item) => sum + item.value(bucket), 0))
  const max = Math.max(...totals, 0)
  const dense = buckets.length > 7
  const hoverIndex = hover === undefined ? -1 : buckets.findIndex((bucket) => bucket.day === hover)
  const hovered = hoverIndex >= 0 ? buckets[hoverIndex] : undefined
  const sums = series.map((item) => ({
    item,
    total: buckets.reduce((sum, bucket) => sum + item.value(bucket), 0),
  }))
  const hint =
    hovered === undefined
      ? max === 0
        ? '暂无数据'
        : sums.map(({ item, total }) => `${item.label} ${compact(total)}`).join(' · ')
      : `${hovered.day === props.today ? '今天' : shortDay(hovered.day)} · ${series
          .map((item) => `${item.label} ${compact(item.value(hovered))}`)
          .join(' · ')}`
  const summary = sums.map(({ item, total }) => `${item.label} ${compact(total)}`).join('，')
  const onKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    const current = hoverIndex === -1 ? buckets.length - 1 : hoverIndex
    let next: number
    if (event.key === 'ArrowLeft') next = current - 1
    else if (event.key === 'ArrowRight') next = current + 1
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = buckets.length - 1
    else return
    event.preventDefault()
    setHover(buckets[Math.min(buckets.length - 1, Math.max(0, next))]?.day)
  }
  const labelStep = dense ? 5 : 1
  return (
    <div className="ht-chart">
      <div className="ht-chartHead">
        <div className="ht-chartTitleBlock">
          <span className="ht-chartTitle">{props.title}</span>
          <span className="ht-chartHint" aria-live="polite">
            {hint}
          </span>
        </div>
        {props.periodControl === undefined ? null : (
          <div className="ht-ranges" role="group" aria-label="天数范围">
            {([7, 30] as const).map((candidate) => (
              <button
                key={candidate}
                type="button"
                className="ht-range"
                aria-pressed={props.periodControl?.period === candidate}
                onClick={() => {
                  props.periodControl?.setPeriod(candidate)
                }}
              >{`${candidate}天`}</button>
            ))}
          </div>
        )}
      </div>
      {series.length > 1 ? (
        <div className="ht-legend">
          {series.map((item) => (
            <span className="ht-legendItem" key={item.label}>
              <span className="ht-legendDot" style={{ background: item.color }} />
              {item.label}
            </span>
          ))}
        </div>
      ) : null}
      <div className="ht-chartFrame">
        <div
          className="ht-bars"
          data-dense={dense}
          role="group"
          tabIndex={0}
          aria-label={`近 ${buckets.length} 天${props.title}：${summary}`}
          onKeyDown={onKey}
        >
          {buckets.map((bucket, index) => {
            const total = totals[index] ?? 0
            return (
              <div
                key={bucket.day}
                className="ht-barCell"
                data-today={bucket.day === props.today}
                onMouseEnter={() => {
                  setHover(bucket.day)
                }}
                onMouseLeave={() => {
                  setHover(undefined)
                }}
                aria-hidden="true"
              >
                <div
                  className="ht-barStack"
                  style={{ height: total === 0 ? 0 : `${Math.max((total / max) * 100, 2)}%` }}
                >
                  {series.map((item) => {
                    const value = item.value(bucket)
                    return (
                      <span
                        key={item.label}
                        className="ht-barSeg"
                        style={{
                          height: total === 0 ? 0 : `${(value / total) * 100}%`,
                          background: item.color,
                        }}
                      />
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
        {max === 0 ? <div className="ht-chartEmpty">暂无数据</div> : null}
      </div>
      <div className="ht-barLabels" data-dense={dense}>
        {buckets.map((bucket, index) => {
          const show = !dense || index % labelStep === 0 || index === buckets.length - 1
          return (
            <span
              key={bucket.day}
              data-today={bucket.day === props.today}
              data-edge={index === 0 ? 'start' : index === buckets.length - 1 ? 'end' : undefined}
            >
              {show ? (bucket.day === props.today ? '今天' : shortDay(bucket.day)) : ''}
            </span>
          )
        })}
      </div>
    </div>
  )
}

/**
 * 图表视图：今日读入与输入两条曲线共用缩放视口与选中点，日趋势支持 7/30 天。
 * @param props - 完整汇总。
 */
export function Charts(props: {
  readonly slots: readonly SlotStats[]
  readonly days: readonly DatedStats[]
  readonly today: string
}) {
  const now = new Date()
  const currentSlot = slotOf(now)
  const progress = (now.getMinutes() % 5) / 5
  const readRaw = slotReadValues(props.slots)
  const rereadRaw = slotRereadValues(props.slots)
  const typedRaw = slotTypedValues(props.slots)
  const read = smoothSlots(readRaw, currentSlot, progress)
  const reread = smoothSlots(rereadRaw, currentSlot, progress)
  const typed = smoothSlots(typedRaw, currentSlot, progress)
  let lastActive = -1
  for (let slot = 0; slot < SLOTS_PER_DAY; slot += 1) {
    if ((readRaw[slot] ?? 0) > 0 || (rereadRaw[slot] ?? 0) > 0 || (typedRaw[slot] ?? 0) > 0)
      lastActive = slot
  }
  const [pinned, setPinned] = useState<Viewport | undefined>(undefined)
  const [selectedState, setSelected] = useState<number | undefined>(undefined)
  // 跨日刷新后昨天的视口与选点没有意义，重置回今天的默认视图。
  useEffect(() => {
    setPinned(undefined)
    setSelected(undefined)
  }, [props.today])
  const viewport = pinned ?? defaultViewport(lastActive >= 0 ? lastActive : currentSlot)
  const endSelectable = selectableEnd(viewport, currentSlot)
  const selected =
    endSelectable < viewport.start
      ? undefined
      : clamp(
          selectedState ?? (lastActive >= 0 ? lastActive : currentSlot),
          viewport.start,
          endSelectable,
        )
  const select = (slot: number): void => {
    setSelected(slot)
    setPinned((current) => current ?? viewport)
  }
  const zoomBy = (steps: number, ratio: number): void => {
    const next = zoomViewport(viewport, steps, ratio, currentSlot)
    if (next === viewport) return
    setPinned(next)
    const anchor = selected ?? currentSlot
    const nextEnd = selectableEnd(next, currentSlot)
    if (nextEnd >= next.start) {
      setSelected(clamp(anchor, next.start, nextEnd))
    }
  }
  const zoomStep = (steps: number): void => {
    const anchor = selected ?? endSelectable
    const ratio = viewport.span <= 1 ? 0 : (anchor - viewport.start + 0.5) / viewport.span
    zoomBy(steps, ratio)
  }
  const spanLabel = `${viewport.span / SLOTS_PER_HOUR} 小时`
  const chartProps = {
    viewport,
    currentSlot,
    selectedSlot: selected,
    onSelect: select,
    onWheelZoom: zoomBy,
  }
  const [period, setPeriod] = useState<7 | 30>(7)
  const buckets = dailyBuckets(props.days, props.today, period)
  return (
    <div>
      <div className="ht-zoomRow">
        <button
          type="button"
          className="ht-zoomButton"
          aria-label="扩大时间范围"
          onClick={() => {
            zoomStep(1)
          }}
        >
          缩小
        </button>
        <span className="ht-zoomSpan">{spanLabel}</span>
        <button
          type="button"
          className="ht-zoomButton"
          aria-label="缩小时间范围"
          onClick={() => {
            zoomStep(-1)
          }}
        >
          放大
        </button>
        <span className="ht-zoomHint">曲线和读数都是 15 分钟平滑值，不是原始 5 分钟桶</span>
      </div>
      <LineChart
        {...chartProps}
        title="今日读入"
        unit="huk"
        series={[
          { label: '首次阅读', color: COLORS.read, values: read },
          { label: '回读', color: COLORS.reread, values: reread },
        ]}
      />
      <LineChart
        {...chartProps}
        title="今日输入"
        unit="字"
        series={[{ label: '人类输入', color: COLORS.typed, values: typed }]}
      />
      <DailyChart
        title="每日阅读"
        buckets={buckets}
        today={props.today}
        series={[
          { label: '首次阅读', color: COLORS.read, value: (bucket) => bucket.readChars },
          { label: '回读', color: COLORS.reread, value: (bucket) => bucket.rereadChars },
        ]}
        periodControl={{ period, setPeriod }}
      />
      <DailyChart
        title="每日输入"
        buckets={buckets}
        today={props.today}
        series={[{ label: '人类输入', color: COLORS.typed, value: (bucket) => bucket.typedChars }]}
      />
    </div>
  )
}
