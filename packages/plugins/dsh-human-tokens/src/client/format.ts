/** 把字符数压成便于扫读的短形式。 */
export function compact(count: number): string {
  if (count < 1000) return String(Math.round(count))
  if (count < 1_000_000) return `${(count / 1000).toFixed(1)}k`
  return `${(count / 1_000_000).toFixed(1)}m`
}

/** 把毫秒时长压成分钟或小时。 */
export function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`
}

/**
 * 比率显示。没有意义的值显示破折号。
 * @param rate - 0 以上的比率，或 undefined。
 * @returns 百分比文本。
 */
export function percent(rate: number | undefined): string {
  return rate === undefined ? '—' : `${(rate * 100).toFixed(1)}%`
}

/**
 * 读速显示。
 * @param speed - 每秒字符数，或 undefined。
 * @returns 带单位的文本。
 */
export function speedText(value: number | undefined): string {
  return value === undefined ? '—' : `${value.toFixed(1)} 字/秒`
}