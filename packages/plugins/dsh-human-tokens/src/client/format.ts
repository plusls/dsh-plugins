/** 把字符数压成便于扫读的短形式。 */
export function compact(count: number): string {
  if (count < 1000) return String(Math.round(count))
  if (count < 1_000_000) return `${(count / 1000).toFixed(1)}k`
  return `${(count / 1_000_000).toFixed(1)}m`
}

/** 把毫秒时长压成秒、分钟或小时；不足一分钟用秒，避免活跃输入时间显示成 0m。 */
export function duration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s`
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`
}

/**
 * 取路径的最后一段，用来在窄面板里显示项目名。
 * @param path - 绝对路径。
 * @returns 最后一段；路径为空时返回空字符串。
 */
export function basenameOf(path: string): string {
  const parts = path.split(/[\\/]/).filter((part) => part.length > 0)
  return parts[parts.length - 1] ?? path
}

/**
 * 取路径的最后几段。不同父目录下同名的 checkout 只显示目录名会分不开。
 * @param path - 绝对路径。
 * @param count - 保留几段，默认两段。
 * @returns 用斜杠连起来的尾部片段。
 */
export function tailPathOf(path: string, count = 2): string {
  const parts = path.split(/[\\/]/).filter((part) => part.length > 0)
  return parts.length === 0 ? path : parts.slice(-count).join('/')
}

/** 会话标识的固定前缀，直接截断会让所有会话看起来一样。 */
const SESSION_PREFIX = 'session-'

/**
 * 缩短会话标识，面板里只显示随机段的前几位。
 * @param id - 会话标识。
 * @returns 短形式。
 */
export function shortId(id: string): string {
  const body = id.startsWith(SESSION_PREFIX) ? id.slice(SESSION_PREFIX.length) : id
  return body.length <= 8 ? body : body.slice(0, 8)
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
 * 输入速度显示。输入按字符计，与读入的 huk 分开标注。
 * @param value - 每秒输入的字符数，或 undefined。
 * @returns 带单位的文本。
 */
export function typingSpeedText(value: number | undefined): string {
  return value === undefined ? '—' : `${value.toFixed(1)} 字/秒`
}

/**
 * 读速显示。读入量的单位是 huk（human token），与 huken 的口径一致。
 * @param value - 每秒读入的 huk 数，或 undefined。
 * @returns 带单位的文本。
 */
export function speedText(value: number | undefined): string {
  return value === undefined ? '—' : `${value.toFixed(1)} huk/秒`
}
