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
 * 只在调用方给出的序列内部平均：窗口边缘按实际可用的邻居计算，窗口外与未来的桶都不参与，
 * 否则终点会被未来的零压低，固定窗口也会混入窗外的数据。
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
 * @param values - 一整天 288 个桶的读入。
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

/**
 * 今日读入曲线：默认聚焦到最近有活动的时间段，可切换固定窗口或回到自动；
 * 平滑只在窗口内计算，悬停与方向键可查看每个桶的原始数值。
 * @param props - Host 汇总里的桶数据与本次查询归属的日期键。
 */
export function SlotChart(props: { readonly slots: readonly SlotStats[]; readonly today: string }) {
  const [hover, setHover] = useState<number | undefined>(undefined)
  const [range, setRange] = useState<number | undefined>(undefined)
  const values = slotValues(props.slots)
  const view = pickWindow(values, slotOf(new Date()), range)
  const visible = values.slice(view.start, view.end + 1)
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
  // 状态跨渲染保留；窗口变化或跨日刷新后旧下标可能失效，先按当前桶数过滤。
  const hoverIndex = hover !== undefined && hover < count ? hover : undefined
  const hint = hoverIndex === undefined
    ? (peakIndex === -1
      ? '这段时间暂无记录'
      : `峰值 ${compact(max)} · ${slotLabel(view.start + peakIndex)}`)
    : `${slotLabel(view.start + hoverIndex)} · ${compact(visible[hoverIndex] ?? 0)} huk`
  const xOf = (index: number): number => (count <= 1 ? WIDTH / 2 : (index / (count - 1)) * WIDTH)
  const moveHover = (direction: number): void => {
    const current = hoverIndex ?? count - 1
    setHover(Math.min(count - 1, Math.max(0, current + direction)))
  }
  const onKey = (event: KeyboardEvent<SVGSVGElement>): void => {
    if (event.key === 'ArrowLeft') moveHover(-1)
    else if (event.key === 'ArrowRight') moveHover(1)
    else if (event.key === 'Home') setHover(0)
    else if (event.key === 'End') setHover(count - 1)
    else return
    event.preventDefault()
  }
  const frameLabel = `今日读入，${slotLabel(view.start)} 到 ${slotLabel(view.end)}${peakIndex === -1
    ? '，这段时间暂无记录'
    : `，峰值 ${compact(max)} 出现在 ${slotLabel(view.start + peakIndex)}`}`
  return (
    <div className='ht-chart'>
      <div className='ht-chartHead'>
        <div className='ht-chartTitleBlock'>
          <span className='ht-chartTitle'>今日读入</span>
          <span className='ht-chartHint' aria-live='polite'>{hint}</span>
        </div>
        <div className='ht-ranges' role='group' aria-label='时间范围'>
          {RANGE_OPTIONS.map(option => (
            <button
              key={option.label}
              type='button'
              className='ht-range'
              aria-pressed={range === option.hours}
              title={option.hours === undefined ? '自动聚焦有记录的时间段' : `展示最近 ${option.hours} 小时`}
              onClick={() => { setRange(option.hours); setHover(undefined) }}
            >{option.label}</button>
          ))}
        </div>
      </div>
      <div className='ht-chartFrame'>
        <svg
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          role='img'
          tabIndex={0}
          aria-label={frameLabel}
          onKeyDown={onKey}
          onMouseMove={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            if (rect.width <= 0) return
            setHover(indexAtRatio((event.clientX - rect.left) / rect.width, count))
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
          <polygon points={area} fill='var(--dsw-alias-chart-messages)' opacity='0.14' />
          <polyline
            points={points}
            fill='none'
            stroke='var(--dsw-alias-chart-messages)'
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
                fill='var(--dsw-alias-chart-messages)'
                stroke='var(--dsw-alias-bg-layer-2)'
                strokeWidth='0.35'
              />
            </g>
          )}
        </svg>
        {max === 0 ? <div className='ht-chartEmpty'>这段时间暂无记录</div> : null}
      </div>
      <div className='ht-chartAxis'>
        <span>{slotLabel(view.start)}</span>
        <span>{slotLabel(Math.floor((view.start + view.end) / 2))}</span>
        <span>{slotLabel(view.end)}</span>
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

/**
 * 最近七天的读入柱状图。固定补齐 7 天，Host 只返回有记录的天；方向键可切换日期读数。
 * @param props - 日汇总与本次查询归属的日期键。
 */
export function DayChart(props: { readonly days: readonly DatedStats[]; readonly today: string }) {
  const [hover, setHover] = useState<string | undefined>(undefined)
  const byDay = new Map(props.days.map(day => [day.day, day]))
  const days = dayKeysEndingAt(props.today).map(key => ({
    day: key,
    readChars: byDay.get(key)?.readChars ?? 0,
  }))
  const max = Math.max(...days.map(day => day.readChars), 0)
  const total = days.reduce((sum, day) => sum + day.readChars, 0)
  const hoverIndex = days.findIndex(day => day.day === hover)
  const hovered = hoverIndex === -1 ? undefined : days[hoverIndex]
  const hint = hovered === undefined
    ? (max > 0 ? `近 ${days.length} 天合计 ${compact(total)}` : '暂无数据')
    : `${hovered.day} · ${compact(hovered.readChars)} huk`
  const summary = days
    .map(day => `${day.day === props.today ? '今天' : shortDay(day.day)} ${compact(day.readChars)}`)
    .join('，')
  const onKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    const current = hoverIndex === -1 ? days.length - 1 : hoverIndex
    let next: number
    if (event.key === 'ArrowLeft') next = current - 1
    else if (event.key === 'ArrowRight') next = current + 1
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = days.length - 1
    else return
    event.preventDefault()
    setHover(days[Math.min(days.length - 1, Math.max(0, next))]?.day)
  }
  return (
    <div className='ht-chart'>
      <div className='ht-chartHead'>
        <div className='ht-chartTitleBlock'>
          <span className='ht-chartTitle'>最近几天读入</span>
          <span className='ht-chartHint' aria-live='polite'>{hint}</span>
        </div>
      </div>
      <div className='ht-chartFrame'>
        <div
          className='ht-bars'
          role='group'
          tabIndex={0}
          aria-label={`近 7 天读入：${summary}`}
          onKeyDown={onKey}
        >
          {days.map(day => (
            <div
              key={day.day}
              className='ht-barCell'
              data-today={day.day === props.today}
              onMouseEnter={() => { setHover(day.day) }}
              onMouseLeave={() => { setHover(undefined) }}
              aria-hidden='true'
            >
              <span style={{ height: day.readChars === 0 ? 0 : `${Math.max((day.readChars / max) * 100, 2)}%` }} />
            </div>
          ))}
        </div>
        {max === 0 ? <div className='ht-chartEmpty'>暂无数据</div> : null}
      </div>
      <div className='ht-barLabels'>
        {days.map(day => <span key={day.day}>{day.day === props.today ? '今天' : shortDay(day.day)}</span>)}
      </div>
    </div>
  )
}

/**
 * 图表视图：今日曲线与最近几天柱状图。
 * @param props - 完整汇总。
 */
export function Charts(props: { readonly slots: readonly SlotStats[]; readonly days: readonly DatedStats[]; readonly today: string }) {
  return (
    <div>
      <SlotChart slots={props.slots} today={props.today} />
      <DayChart days={props.days} today={props.today} />
    </div>
  )
}