import { useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { DatedStats, SlotStats } from '../host/stats.ts'
import { compact } from './format.ts'
import { slotOf } from './time.ts'

/** 一天有多少个 5 分钟桶，与 Host 端一致。 */
const SLOTS_PER_DAY = 288

const SLOTS_PER_HOUR = 12

/** 折线图的逻辑尺寸，viewBox 等比缩放适配容器。 */
const WIDTH = 100
const HEIGHT = 24

/** 可选的时间窗，单位小时。 */
export const RANGE_HOURS = [1, 2, 6, 24] as const

/** 曲线当前展示的闭区间桶范围。 */
export interface ChartWindow {
  readonly start: number
  readonly end: number
  /** 选中的预设小时数，自动时为覆盖数据所需的最小档位。 */
  readonly hours: number
}

/** 读入、回读、输入各自的颜色，取主题里的图表与状态色。 */
const COLORS = {
  read: 'var(--dsw-alias-chart-messages)',
  miss: 'var(--dsw-alias-state-warn-primary)',
  typed: 'var(--dsw-alias-state-success-primary)',
} as const

/**
 * 把一天的 5 分钟桶铺成按时间排序的数组。缺失的桶补零。
 * @param slots - Host 返回的稀疏桶。
 * @returns 长度为 288 的读入数组。
 */
export function slotValues(slots: readonly SlotStats[]): number[] {
  const values = Array.from({ length: SLOTS_PER_DAY }, () => 0)
  for (const slot of slots) {
    if (slot.slot >= 0 && slot.slot < SLOTS_PER_DAY) values[slot.slot] = slot.readChars
  }
  return values
}

/**
 * 输入量的 5 分钟序列。
 * @param slots - Host 返回的稀疏桶。
 * @returns 长度为 288 的输入数组。
 */
export function slotTypedValues(slots: readonly SlotStats[]): number[] {
  const values = Array.from({ length: SLOTS_PER_DAY }, () => 0)
  for (const slot of slots) {
    if (slot.slot >= 0 && slot.slot < SLOTS_PER_DAY) values[slot.slot] = slot.typedChars
  }
  return values
}

/**
 * 把数值序列换算成折线点。纵轴按当前最大值归一化，全零时画在底线。
 * @param values - 纵轴数值，等距排列。
 * @param width - 逻辑宽度。
 * @param height - 逻辑高度。
 * @returns SVG 需要的点串。
 */
export function polylinePoints(values: readonly number[], width: number, height: number): string {
  if (values.length === 0) return ''
  const max = Math.max(...values, 1)
  const step = values.length === 1 ? 0 : width / (values.length - 1)
  return values
    .map((value, index) => `${(index * step).toFixed(2)},${(height - (value / max) * height).toFixed(2)}`)
    .join(' ')
}

/**
 * 对序列做居中滑动平均，让 5 分钟桶的毛刺变成可读的曲线。
 * 只在调用方给出的序列内部平均：窗口边缘按实际可用的邻居计算，窗口外与未来的桶都不参与。
 * @param values - 序列，通常已经是当前窗口的切片。
 * @param window - 取平均的桶数，默认 3 即 15 分钟。
 * @returns 等长的新序列。
 */
export function smooth(values: readonly number[], window = 3): number[] {
  const radius = Math.floor(window / 2)
  return values.map((_, index) => {
    let sum = 0
    let count = 0
    for (let offset = -radius; offset <= radius; offset += 1) {
      const value = values[index + offset]
      if (value === undefined) continue
      sum += value
      count += 1
    }
    return count === 0 ? 0 : sum / count
  })
}

/**
 * 生成以某天结尾、连续 count 天的日期键，按时间正序。
 * Host 只返回有记录的天，这里补齐空天，柱状图才能保持固定宽度。
 * @param today - 结束日期键。
 * @param count - 天数，默认 7。
 * @returns YYYY-MM-DD 列表。
 */
export function dayKeysEndingAt(today: string, count = 7): string[] {
  const [year, month, dayOfMonth] = today.split('-').map(Number)
  const base = new Date(year ?? 0, (month ?? 1) - 1, dayOfMonth ?? 1)
  const keys: string[] = []
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    const day = new Date(base.getFullYear(), base.getMonth(), base.getDate() - offset)
    const monthText = `${day.getMonth() + 1}`.padStart(2, '0')
    const dayText = `${day.getDate()}`.padStart(2, '0')
    keys.push(`${day.getFullYear()}-${monthText}-${dayText}`)
  }
  return keys
}

/** 日趋势里的一天。 */
export interface DailyBucket {
  readonly day: string
  readonly readChars: number
  readonly missChars: number
  readonly typedChars: number
}

/**
 * 把最近若干天的日汇总补齐成固定长度的时间序列。
 * @param days - Host 返回的日汇总，可能只有有记录的天。
 * @param today - 结束日期键。
 * @param period - 展示天数。
 * @returns 按时间正序、长度等于 period 的桶。
 */
export function dailyBuckets(days: readonly DatedStats[], today: string, period: number): DailyBucket[] {
  const byDay = new Map(days.map(day => [day.day, day]))
  return dayKeysEndingAt(today, period).map(day => {
    const row = byDay.get(day)
    return {
      day,
      readChars: row?.readChars ?? 0,
      missChars: row?.missChars ?? 0,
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
 * 选出要展示的时间窗。自动模式以现在为终点，取覆盖今天已有数据所需的最小预设档位；
 * 全天无数据时退回 1 小时，避免把一整天的空白铺开。
 * @param values - 一整天 288 个桶的活动量，两条曲线通常取它们的和。
 * @param nowSlot - 当前桶序号。
 * @param hours - 指定的窗口小时数；省略时自动。
 * @returns 闭区间桶范围与生效的小时档位。
 */
export function pickWindow(values: readonly number[], nowSlot: number, hours?: number): ChartWindow {
  let firstActive = -1
  let lastActive = -1
  for (const [index, value] of values.entries()) {
    if (value <= 0) continue
    if (firstActive === -1) firstActive = index
    lastActive = index
  }
  // 时钟偏差可能让今天的桶落在未来，终点取两者较大者。
  const end = Math.min(SLOTS_PER_DAY - 1, Math.max(nowSlot, lastActive))
  if (hours !== undefined) {
    const start = Math.max(0, end - hours * SLOTS_PER_HOUR + 1)
    return { start, end, hours }
  }
  if (firstActive === -1) {
    const start = Math.max(0, end - SLOTS_PER_HOUR + 1)
    return { start, end, hours: 1 }
  }
  const needed = end - firstActive + 1
  const chosen = RANGE_HOURS.find(candidate => candidate * SLOTS_PER_HOUR >= needed) ?? 24
  const start = Math.max(0, end - chosen * SLOTS_PER_HOUR + 1)
  return { start, end, hours: chosen }
}

/**
 * 把指针在绘图区的相对横坐标换算成桶下标。
 * @param ratio - 相对横坐标，0 到 1。
 * @param count - 当前窗口桶数。
 * @returns 桶下标；只有一桶时恒为 0。
 */
export function indexAtRatio(ratio: number, count: number): number {
  if (count <= 1) return 0
  const clamped = Math.min(1, Math.max(0, ratio))
  return Math.min(count - 1, Math.round(clamped * (count - 1)))
}

const RANGE_OPTIONS: readonly { readonly hours?: number; readonly label: string }[] = [
  { label: '自动' },
  ...RANGE_HOURS.map(hours => ({ hours, label: `${hours}h` })),
]

interface LineChartProps {
  readonly title: string
  readonly values: readonly number[]
  readonly view: ChartWindow
  readonly color: string
  readonly unit: string
  readonly today: string
  /** 只有第一张图渲染时间范围控件。 */
  readonly rangeControl?: {
    readonly range: number | undefined
    readonly setRange: (hours: number | undefined) => void
  }
}

/**
 * 一条 5 分钟曲线。窗口内平滑，悬停与方向键查看桶的原始值。
 */
function LineChart(props: LineChartProps) {
  const [hover, setHover] = useState<{ day: string; slot: number } | undefined>(undefined)
  const visible = props.values.slice(props.view.start, props.view.end + 1)
  const visibleSmoothed = smooth(visible)
  const count = visible.length
  const max = Math.max(...visible, 0)
  const scaledMax = Math.max(...visibleSmoothed, 0)
  const yOf = (value: number): number => HEIGHT - (value / Math.max(scaledMax, 1)) * HEIGHT
  const single = count <= 1
  const singleY = yOf(visibleSmoothed[0] ?? 0)
  const points = single
    ? `0,${singleY} ${WIDTH},${singleY}`
    : polylinePoints(visibleSmoothed, WIDTH, HEIGHT)
  const area = single
    ? `0,${HEIGHT} 0,${singleY} ${WIDTH},${singleY} ${WIDTH},${HEIGHT}`
    : `0,${HEIGHT} ${points} ${WIDTH},${HEIGHT}`
  const peakIndex = max > 0 ? visible.indexOf(max) : -1
  // 悬停按日期加绝对桶号记录，切换时间窗或跨日刷新后不会落到别的时刻。
  const hoverSlot = hover !== undefined && hover.day === props.today
    && hover.slot >= props.view.start && hover.slot <= props.view.end
    ? hover.slot
    : undefined
  const hoverIndex = hoverSlot === undefined ? undefined : hoverSlot - props.view.start
  const hint = hoverIndex === undefined
    ? (peakIndex === -1
      ? '这段时间暂无记录'
      : `峰值 ${compact(max)} ${props.unit} · ${slotLabel(props.view.start + peakIndex)}`)
    : `${slotLabel(props.view.start + hoverIndex)} · ${compact(visible[hoverIndex] ?? 0)} ${props.unit}`
  const xOf = (index: number): number => (count <= 1 ? WIDTH / 2 : (index / (count - 1)) * WIDTH)
  const setSlot = (slot: number): void => {
    setHover({
      day: props.today,
      slot: Math.min(props.view.end, Math.max(props.view.start, slot)),
    })
  }
  const moveHover = (direction: number): void => {
    setSlot((hoverSlot ?? props.view.end) + direction)
  }
  const onKey = (event: KeyboardEvent<SVGSVGElement>): void => {
    if (event.key === 'ArrowLeft') moveHover(-1)
    else if (event.key === 'ArrowRight') moveHover(1)
    else if (event.key === 'Home') setSlot(props.view.start)
    else if (event.key === 'End') setSlot(props.view.end)
    else return
    event.preventDefault()
  }
  const label = `${props.title}，${slotLabel(props.view.start)} 到 ${slotLabel(props.view.end)}${peakIndex === -1
    ? '，这段时间暂无记录'
    : `，峰值 ${compact(max)} ${props.unit} 出现在 ${slotLabel(props.view.start + peakIndex)}`}`
  return (
    <div className='ht-chart'>
      <div className='ht-chartHead'>
        <div className='ht-chartTitleBlock'>
          <span className='ht-chartTitle'>{props.title}</span>
          <span className='ht-chartHint' aria-live='polite'>{hint}</span>
        </div>
        {props.rangeControl === undefined
          ? null
          : (
            <div className='ht-ranges' role='group' aria-label='时间范围'>
              {RANGE_OPTIONS.map(option => (
                <button
                  key={option.label}
                  type='button'
                  className='ht-range'
                  aria-pressed={props.rangeControl?.range === option.hours}
                  title={option.hours === undefined ? '自动聚焦有记录的时间段' : `展示最近 ${option.hours} 小时`}
                  onClick={() => {
                    props.rangeControl?.setRange(option.hours)
                    setHover(undefined)
                  }}
                >{option.label}</button>
              ))}
            </div>
          )}
      </div>
      <div className='ht-chartFrame'>
        <svg
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          role='img'
          tabIndex={0}
          aria-label={label}
          onKeyDown={onKey}
          onMouseMove={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            if (rect.width <= 0) return
            setHover({
              day: props.today,
              slot: props.view.start + indexAtRatio((event.clientX - rect.left) / rect.width, count),
            })
          }}
          onMouseLeave={() => { setHover(undefined) }}
        >
          {[0.25, 0.5, 0.75].map(ratio => (
            <line
              key={ratio}
              x1='0' x2={WIDTH} y1={HEIGHT * ratio} y2={HEIGHT * ratio}
              stroke='var(--dsw-alias-border-l1)' strokeWidth='0.3' vectorEffect='non-scaling-stroke'
            />
          ))}
          <line
            x1='0' x2={WIDTH} y1={HEIGHT} y2={HEIGHT}
            stroke='var(--dsw-alias-border-l2)' strokeWidth='0.5' vectorEffect='non-scaling-stroke'
          />
          <polygon points={area} fill={props.color} fillOpacity='0.14' />
          <polyline
            points={points}
            fill='none'
            stroke={props.color}
            strokeWidth='0.7'
            vectorEffect='non-scaling-stroke'
            strokeLinejoin='round'
            strokeLinecap='round'
          />
          {hoverIndex === undefined ? null : (
            <g>
              <line
                x1={xOf(hoverIndex)} x2={xOf(hoverIndex)} y1='0' y2={HEIGHT}
                stroke='var(--dsw-alias-border-l3)' strokeWidth='0.4' strokeDasharray='1 1' vectorEffect='non-scaling-stroke'
              />
              <circle
                cx={xOf(hoverIndex)}
                cy={yOf(visibleSmoothed[hoverIndex] ?? 0)}
                r='0.9'
                fill={props.color}
                stroke='var(--dsw-alias-bg-layer-2)'
                strokeWidth='0.35'
              />
            </g>
          )}
        </svg>
        {max === 0 ? <div className='ht-chartEmpty'>这段时间暂无记录</div> : null}
      </div>
      <div className='ht-chartAxis'>
        <span>{slotLabel(props.view.start)}</span>
        <span>{slotLabel(Math.floor((props.view.start + props.view.end) / 2))}</span>
        <span>{slotLabel(props.view.end)}</span>
      </div>
    </div>
  )
}

/**
 * 把日期键换成 MM-DD 短标签。
 * @param day - YYYY-MM-DD。
 * @returns 补零后的短日期。
 */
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
  /** 第一张日趋势图渲染周期切换。 */
  readonly periodControl?: {
    readonly period: number
    readonly setPeriod: (period: 7 | 30) => void
  }
}

/**
 * 日趋势柱状图。多个系列堆叠，只有起止与刻度位置显示日期标签，方向键逐日读数。
 */
function DailyChart(props: DailyChartProps) {
  const [hover, setHover] = useState<string | undefined>(undefined)
  const { buckets, series } = props
  const totals = buckets.map(bucket => series.reduce((sum, item) => sum + item.value(bucket), 0))
  const max = Math.max(...totals, 0)
  const dense = buckets.length > 7
  const hoverIndex = hover === undefined ? -1 : buckets.findIndex(bucket => bucket.day === hover)
  const hovered = hoverIndex >= 0 ? buckets[hoverIndex] : undefined
  const sums = series.map(item => ({ item, total: buckets.reduce((sum, bucket) => sum + item.value(bucket), 0) }))
  const hint = hovered === undefined
    ? (max === 0
      ? '暂无数据'
      : sums.map(({ item, total }) => `${item.label} ${compact(total)}`).join(' · '))
    : `${hovered.day === props.today ? '今天' : shortDay(hovered.day)} · ${series
      .map(item => `${item.label} ${compact(item.value(hovered))}`)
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
  // 三十天视图标签会挤在一起，只标起点、每五天和今天。
  const labelStep = dense ? 5 : 1
  return (
    <div className='ht-chart'>
      <div className='ht-chartHead'>
        <div className='ht-chartTitleBlock'>
          <span className='ht-chartTitle'>{props.title}</span>
          <span className='ht-chartHint' aria-live='polite'>{hint}</span>
        </div>
        {props.periodControl === undefined
          ? null
          : (
            <div className='ht-ranges' role='group' aria-label='天数范围'>
              {([7, 30] as const).map(candidate => (
                <button
                  key={candidate}
                  type='button'
                  className='ht-range'
                  aria-pressed={props.periodControl?.period === candidate}
                  onClick={() => { props.periodControl?.setPeriod(candidate) }}
                >{`${candidate}天`}</button>
              ))}
            </div>
          )}
      </div>
      {series.length > 1
        ? (
          <div className='ht-legend'>
            {series.map(item => (
              <span className='ht-legendItem' key={item.label}>
                <span className='ht-legendDot' style={{ background: item.color }} />
                {item.label}
              </span>
            ))}
          </div>
        )
        : null}
      <div className='ht-chartFrame'>
        <div
          className='ht-bars'
          data-dense={dense}
          role='group'
          tabIndex={0}
          aria-label={`近 ${buckets.length} 天${props.title}：${summary}`}
          onKeyDown={onKey}
        >
          {buckets.map((bucket, index) => {
            const total = totals[index] ?? 0
            return (
              <div
                key={bucket.day}
                className='ht-barCell'
                data-today={bucket.day === props.today}
                onMouseEnter={() => { setHover(bucket.day) }}
                onMouseLeave={() => { setHover(undefined) }}
                aria-hidden='true'
              >
                <div className='ht-barStack' style={{ height: total === 0 ? 0 : `${Math.max((total / max) * 100, 2)}%` }}>
                  {series.map(item => {
                    const value = item.value(bucket)
                    return (
                      <span
                        key={item.label}
                        className='ht-barSeg'
                        style={{ height: total === 0 ? 0 : `${(value / total) * 100}%`, background: item.color }}
                      />
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
        {max === 0 ? <div className='ht-chartEmpty'>暂无数据</div> : null}
      </div>
      <div className='ht-barLabels' data-dense={dense}>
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
 * 图表视图：今日读入与输入两条曲线共用时间范围，日趋势支持 7 天与 30 天。
 * @param props - 完整汇总。
 */
export function Charts(props: { readonly slots: readonly SlotStats[]; readonly days: readonly DatedStats[]; readonly today: string }) {
  const [range, setRange] = useState<number | undefined>(undefined)
  const [period, setPeriod] = useState<7 | 30>(7)
  const readValues = slotValues(props.slots)
  const typedValues = slotTypedValues(props.slots)
  // 自动窗口要覆盖任一系列的活动，否则只有输入时会看不到曲线。
  const combined = readValues.map((value, index) => value + (typedValues[index] ?? 0))
  const view = pickWindow(combined, slotOf(new Date()), range)
  const buckets = dailyBuckets(props.days, props.today, period)
  return (
    <div>
      <LineChart
        title='今日读入'
        values={readValues}
        view={view}
        color={COLORS.read}
        unit='huk'
        today={props.today}
        rangeControl={{ range, setRange }}
      />
      <LineChart
        title='今日输入'
        values={typedValues}
        view={view}
        color={COLORS.typed}
        unit='字'
        today={props.today}
      />
      <DailyChart
        title='每日阅读'
        buckets={buckets}
        today={props.today}
        series={[
          { label: '首次阅读', color: COLORS.read, value: bucket => bucket.readChars },
          { label: '回读', color: COLORS.miss, value: bucket => bucket.missChars },
        ]}
        periodControl={{ period, setPeriod }}
      />
      <DailyChart
        title='每日输入'
        buckets={buckets}
        today={props.today}
        series={[{ label: '人类输入', color: COLORS.typed, value: bucket => bucket.typedChars }]}
      />
    </div>
  )
}