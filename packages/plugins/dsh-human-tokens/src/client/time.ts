/**
 * 本地日期与 5 分钟桶，上报、汇总查询与图表共用同一套口径。
 * Host 按调用方给的 day 查询，浏览器用自己的时钟算 day 与 slot，两边因此不会跨时区错位。
 *
 * @module client/time
 */

/**
 * 本地日期键。
 * @param date - 本地时间。
 * @returns YYYY-MM-DD。
 */
export function dayKeyOf(date: Date): string {
  const month = `${date.getMonth() + 1}`.padStart(2, '0')
  const day = `${date.getDate()}`.padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/**
 * 把时刻归属到当天的 5 分钟桶。
 * @param date - 本地时间。
 * @returns 0 到 287。
 */
export function slotOf(date: Date): number {
  return Math.floor((date.getHours() * 60 + date.getMinutes()) / 5)
}
