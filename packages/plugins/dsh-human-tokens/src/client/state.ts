/**
 * 界面状态：Host 返回的最新汇总，加上面板的开关与连接情况。
 *
 * 所有读数都来自 Host，浏览器只做展示。这样多窗口、多标签页看到的是同一份数据。
 *
 * @module client/state
 */

import type { DayStats, StatsResponse } from '../host/stats.ts'
import { dayKeyOf } from './time.ts'

/** 空的一天，Host 还没返回数据时使用。 */
const EMPTY_DAY: DayStats = {
  readChars: 0, completedChars: 0, missChars: 0, typedChars: 0,
  visibleMs: 0, activeTypingMs: 0, messages: 0, revisits: 0, switches: 0,
}

/** 空汇总。 */
export const EMPTY_STATS: StatsResponse = {
  day: dayKeyOf(new Date()),
  today: EMPTY_DAY,
  total: EMPTY_DAY,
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
  getSnapshot(): HumanTokensState
  subscribe(listener: () => void): () => void
  /** 用 Host 返回的汇总替换当前读数。 */
  setStats(stats: StatsResponse): void
  setConnected(connected: boolean): void
  /** 切换明细面板。 */
  toggle(open?: boolean): void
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
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setStats: stats => { publish({ ...snapshot, stats, connected: true }) },
    setConnected: connected => {
      if (snapshot.connected === connected) return
      publish({ ...snapshot, connected })
    },
    toggle: open => { publish({ ...snapshot, open: open ?? !snapshot.open }) },
  }
}

/**
 * 重读率：回读量除以读完量。分母为零时没有意义，返回 undefined。
 * @param stats - 一天或累计的读数。
 * @returns 0 以上的比率，或 undefined。
 */
export function reviewRateOf(stats: DayStats): number | undefined {
  if (stats.completedChars <= 0) return undefined
  return stats.missChars / stats.completedChars
}

/**
 * 读完率：读完量除以读入量。用来判断读速常数是不是定得合适。
 * @param stats - 一天或累计的读数。
 * @returns 0 到 1 之间的比率，或 undefined。
 */
export function completionRateOf(stats: DayStats): number | undefined {
  if (stats.readChars <= 0) return undefined
  return Math.min(1, stats.completedChars / stats.readChars)
}

/**
 * 实测读速：读入字符数除以阅读时长，字符每秒。
 * 它不参与任何计算，只用来和代码里的常数对照。
 * @param stats - 一天或累计的读数。
 * @returns 每秒字符数，或 undefined。
 */
export function measuredSpeedOf(stats: DayStats): number | undefined {
  if (stats.visibleMs <= 0) return undefined
  return stats.readChars / (stats.visibleMs / 1000)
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
