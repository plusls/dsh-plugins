/**
 * 界面状态：Host 返回的最新汇总，加上面板的开关与连接情况。
 *
 * 所有读数都来自 Host，浏览器只做展示。
 *
 * @module client/state
 */

import { EMPTY_DAY, type DayStats, type StatsResponse } from '../stats-contract.ts'
import { dayKeyOf, timeZoneOf } from './time.ts'

/** 空汇总。 */
export const EMPTY_STATS: StatsResponse = {
  day: dayKeyOf(new Date()),
  timeZone: timeZoneOf(),
  today: EMPTY_DAY,
  total: EMPTY_DAY,
  producedHuks: 0,
  producedMessages: 0,
  producedComplete: true,
  days: [],
  slots: [],
  sessions: [],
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
  setStats: (stats: StatsResponse) => void
  setConnected: (connected: boolean) => void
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
 * 回读占比：回读量除以总阅读量（首次读入量加回读量），范围 0 到 1。
 * @param stats - 一天或累计的读数。
 * @returns 0 到 1 的比率，或 undefined。
 */
export function rereadRateOf(stats: DayStats): number | undefined {
  const total = stats.readHuks + stats.rereadHuks
  if (total <= 0) return undefined
  return stats.rereadHuks / total
}

/**
 * 首读速度：读入 huk 除以首次阅读时间，huk/s。
 * @param stats - 一天或累计的读数。
 * @returns 每秒读入的 huk 数，或没有首次阅读时间时的 undefined。
 */
export function readSpeedOf(stats: DayStats): number | undefined {
  if (stats.firstReadMs <= 0) return undefined
  return stats.readHuks / (stats.firstReadMs / 1000)
}

/**
 * 重读速度：回读 huk 除以重读时间，huk/s。
 * @param stats - 一天或累计的读数。
 * @returns 每秒回读的 huk 数，或没有重读时间时的 undefined。
 */
export function rereadSpeedOf(stats: DayStats): number | undefined {
  if (stats.rereadMs <= 0) return undefined
  return stats.rereadHuks / (stats.rereadMs / 1000)
}

/**
 * 输入速度：输入 huk 数除以活跃输入时间，huk/s。
 * @param stats - 一天或累计的读数。
 * @returns 每秒输入的 huk 数，或没有活跃输入时的 undefined。
 */
export function typingSpeedOf(stats: DayStats): number | undefined {
  if (stats.typingMs <= 0) return undefined
  return stats.typedHuks / (stats.typingMs / 1000)
}

/**
 * 阅读比例：读入 huk 除以看过的会话的 AI 产出 huk。
 * @param stats - 累计读数。
 * @param producedHuks - 看过的会话在 180 天内的产出 huk。
 * @returns 0 到 1 的比例，或没有产出时的 undefined。
 */
export function readShareOf(stats: DayStats, producedHuks: number): number | undefined {
  if (producedHuks <= 0) return undefined
  return Math.min(1, stats.readHuks / producedHuks)
}

/**
 * 阅读时间：首读时间与重读时间之和。
 * @param stats - 一天或累计的读数。
 * @returns 毫秒。
 */
export function readingTimeOf(stats: DayStats): number {
  return stats.firstReadMs + stats.rereadMs
}
