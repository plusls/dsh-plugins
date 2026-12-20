/**
 * 界面状态：Host 返回的最新汇总，加上面板的开关与连接情况。
 *
 * 所有读数都来自 Host，浏览器只做展示。这样多窗口、多标签页看到的是同一份数据。
 *
 * @module client/state
 */

import { READ_SPEED } from './measure.ts'
import type { DayStats, StatsResponse } from '../host/stats.ts'
import { dayKeyOf } from './time.ts'

/** 空的一天，Host 还没返回数据时使用。 */
const EMPTY_DAY: DayStats = {
  readChars: 0,
  completedChars: 0,
  rereadChars: 0,
  typedChars: 0,
  activeReadMs: 0,
  activeRereadMs: 0,
  activeTypingMs: 0,
  messages: 0,
  revisits: 0,
  switches: 0,
}

/** 空汇总。 */
export const EMPTY_STATS: StatsResponse = {
  day: dayKeyOf(new Date()),
  today: EMPTY_DAY,
  total: EMPTY_DAY,
  producedChars: 0,
  days: [],
  slots: [],
  sessions: [],
  projects: [],
}

/** 界面读到的完整状态。 */
export interface HumanTokensState {
  readonly stats: StatsResponse
  readonly open: boolean
  /** Host 是否可达。false 时读数可能已经落后。 */
  readonly connected: boolean
}

/** 界面状态的容器。 */
export interface HumanTokensStore {
  getSnapshot: () => HumanTokensState
  subscribe: (listener: () => void) => () => void
  /** 用 Host 返回的汇总替换当前读数。 */
  setStats: (stats: StatsResponse) => void
  setConnected: (connected: boolean) => void
  /** 切换明细面板。 */
  toggle: (open?: boolean) => void
}

/**
 * 建立界面状态容器。
 * @returns 可订阅的容器。
 */
export function createHumanTokensStore(): HumanTokensStore {
  let snapshot: HumanTokensState = { stats: EMPTY_STATS, open: false, connected: true }
  const listeners = new Set<() => void>()

  const publish = (next: HumanTokensState): void => {
    snapshot = next
    for (const listener of listeners) listener()
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setStats: (stats) => {
      publish({ ...snapshot, stats, connected: true })
    },
    setConnected: (connected) => {
      if (snapshot.connected === connected) return
      publish({ ...snapshot, connected })
    },
    toggle: (open) => {
      publish({ ...snapshot, open: open ?? !snapshot.open })
    },
  }
}

/**
 * 回读占比：回读量除以读完量。分母为零时没有意义，返回 undefined。
 * @param stats - 一天或累计的读数。
 * @returns 0 以上的比率，或 undefined。
 */
export function rereadRateOf(stats: DayStats): number | undefined {
  if (stats.completedChars <= 0) return undefined
  return Math.min(1, stats.rereadChars / stats.completedChars)
}

/**
 * 读完率：读完量除以读入量。读完按整段字符数计入，比例上限 100%，只适合看趋势。
 * @param stats - 一天或累计的读数。
 * @returns 0 到 1 之间的比率，或 undefined。
 */
export function completionRateOf(stats: DayStats): number | undefined {
  if (stats.readChars <= 0) return undefined
  return Math.min(1, stats.completedChars / stats.readChars)
}

/**
 * 读速：读入字符数除以首次阅读时间，huk 每秒。这是有效推进速度，上限是 READ_SPEED（取整和跨日批次会带来小幅越界，这里封顶），
 * 视口里读满或不够门槛的段落越多读数越低，不代表真实阅读速度。
 * @param stats - 一天或累计的读数。
 * @returns 每秒字符数，或没有首次阅读时间时的 undefined。
 */
export function readSpeedOf(stats: DayStats): number | undefined {
  if (stats.activeReadMs <= 0) return undefined
  return Math.min(READ_SPEED, stats.readChars / (stats.activeReadMs / 1000))
}

/**
 * 回读速度：回读字符数除以回读时间，huk 每秒，同样封顶在 READ_SPEED。
 * @param stats - 一天或累计的读数。
 * @returns 每秒字符数，或没有回读时间时的 undefined。
 */
export function rereadSpeedOf(stats: DayStats): number | undefined {
  if (stats.activeRereadMs <= 0) return undefined
  return Math.min(READ_SPEED, stats.rereadChars / (stats.activeRereadMs / 1000))
}

/**
 * 输入速度：人类输入字符数除以活跃输入时间，字符每秒。
 * @param stats - 一天或累计的读数。
 * @returns 每秒字符数，或没有活跃输入时的 undefined。
 */
export function typingSpeedOf(stats: DayStats): number | undefined {
  if (stats.activeTypingMs <= 0) return undefined
  return stats.typedChars / (stats.activeTypingMs / 1000)
}

/**
 * 已读占比：累计读入除以 AI 产出。
 * @param stats - 累计读数。
 * @param producedChars - 见过的 AI 产出字符数。
 * @returns 0 到 1 之间的比率，或没有产出时的 undefined。
 */
export function readShareOf(stats: DayStats, producedChars: number): number | undefined {
  if (producedChars <= 0) return undefined
  return Math.min(1, stats.readChars / producedChars)
}

/**
 * 阅读时间：首次阅读时间与回读时间之和。
 * @param stats - 一天或累计的读数。
 * @returns 毫秒。
 */
export function readingTimeOf(stats: DayStats): number {
  return stats.activeReadMs + stats.activeRereadMs
}
