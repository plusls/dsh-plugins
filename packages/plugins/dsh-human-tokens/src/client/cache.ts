/**
 * 会话级段落缓存。
 *
 * 用 sessionStorage 而不是 localStorage：刷新同一个标签页时状态要接上，关掉标签页就应当忘记。
 * 这条规则和采样器「离开视口 20 秒丢弃」是同一个语义，只是粒度更粗。
 *
 * @module client/cache
 */

import type { BlockProgress } from './measure.ts'

const STORAGE_KEY = 'dsh-human-tokens.progress.v3'

function storage(): Storage | undefined {
  try {
    return globalThis.sessionStorage
  } catch {
    // 禁用存储的浏览器里读 sessionStorage 本身就会抛 SecurityError。
    return undefined
  }
}

/**
 * 读回上次的段落进度。数据损坏或格式不符时返回空数组，不抛错。
 * @returns 段落进度列表。
 */
export function loadProgress(): BlockProgress[] {
  try {
    const raw = storage()?.getItem(STORAGE_KEY)
    if (raw === null || raw === undefined) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isProgress)
  } catch {
    return []
  }
}

function fieldOf(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined
}

function isFiniteNumber(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value)
}

function isInterval(value: unknown): boolean {
  return isFiniteNumber(fieldOf(value, 'start')) && isFiniteNumber(fieldOf(value, 'end'))
}

function isProgress(value: unknown): value is BlockProgress {
  const intervals = fieldOf(value, 'intervals')
  return (
    typeof fieldOf(value, 'key') === 'string' &&
    typeof fieldOf(value, 'stateId') === 'string' &&
    typeof fieldOf(value, 'message') === 'string' &&
    typeof fieldOf(value, 'sessionId') === 'string' &&
    isFiniteNumber(fieldOf(value, 'chars')) &&
    isFiniteNumber(fieldOf(value, 'readChars')) &&
    isFiniteNumber(fieldOf(value, 'visibleMs')) &&
    isFiniteNumber(fieldOf(value, 'lastSeen')) &&
    Array.isArray(intervals) &&
    intervals.every(isInterval)
  )
}

/**
 * 保存当前段落进度。存储不可用或超额时静默跳过，功能降级但不影响统计。
 * @param rows - 段落进度列表。
 */
export function saveProgress(rows: readonly BlockProgress[]): void {
  try {
    storage()?.setItem(
      STORAGE_KEY,
      JSON.stringify(
        rows.map((row) => ({
          key: row.key,
          stateId: row.stateId,
          message: row.message,
          sessionId: row.sessionId,
          chars: row.chars,
          intervals: row.intervals,
          readChars: row.readChars,
          visibleMs: row.visibleMs,
          visible: false,
          lastSeen: row.lastSeen,
        })),
      ),
    )
  } catch {
    // 配额不足时保留内存状态即可，下次还会再写。
  }
}
