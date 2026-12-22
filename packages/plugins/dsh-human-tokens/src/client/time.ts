/**
 * 浏览器本地日期、5 分钟槽与时区名。
 * 数据上报到 Host 时带上观测时间与浏览器时区，由 Host 按 UTC 桶聚合。
 *
 * @module client/time
 */

/**
 * 取浏览器的 IANA 时区名，与 dayKeyOf、slotOf 使用的本地时区保持同一口径。
 * @returns 时区标识。
 */
export function timeZoneOf(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}

/**
 * 本地日期键。
 * @param date - 本地时间。
 * @returns YYYY-MM-DD。
 */
export function dayKeyOf(date: Date): string {
  const year = date.getFullYear()
  const month = `${date.getMonth() + 1}`.padStart(2, '0')
  const day = `${date.getDate()}`.padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * 本地 5 分钟桶序号。
 * @param date - 本地时间。
 * @returns 0 到 287。
 */
export function slotOf(date: Date): number {
  return Math.floor((date.getHours() * 60 + date.getMinutes()) / 5)
}
