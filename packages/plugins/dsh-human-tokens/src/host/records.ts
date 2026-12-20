/**
 * 浏览器上报数据的校验。请求体是不可信输入，逐字段检查后才进入存储层。
 *
 * @module host/records
 */

/** 一个段落在这一批里的增量。 */
export interface IngestBlock {
  readonly key: string
  readonly message: string
  readonly chars: number
  /** 本段当前状态的累计进度绝对值，Host 取历史最大值。 */
  readonly progress: number
  readonly delta: number
  /** 这一批分摊到该段落的活跃毫秒数，Host 按完成状态决定记首次阅读还是回读。 */
  readonly activeMs: number
  /** 本状态第一次产生正进度，Host 用它判断重读事件。 */
  readonly firstProgress: boolean
  /** 所属会话标识。会话标识允许含冒号，所以不从 message 里拆。 */
  readonly sessionId: string
  /** 所属会话的工作目录；界面还没拿到时是空字符串。 */
  readonly project: string
}
/** 一条被观察到的已完成 AI 回复的产出字符数。 */
export interface IngestProduced {
  readonly message: string
  readonly chars: number
}

/** 一次上报。 */
export interface IngestBatch {
  readonly batchId: string
  readonly day: string
  readonly slot: number
  readonly blocks: readonly IngestBlock[]
  readonly produced: readonly IngestProduced[]
  readonly typedChars: number
  /** 出现正向输入增量的采样累计出来的活跃输入时间。 */
  readonly activeTypingMs: number
  readonly switches: number
}

/** 面板排行的统计窗口天数。 */
export const RANKING_DAYS = 14

/** 一天有多少个 5 分钟桶。 */
export const SLOTS_PER_DAY = 288

/** 单批最多带多少条消息产出记录，防止一次请求撑爆校验。 */
const MAX_PRODUCED = 2000

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    throw new Error(`${name} 必须是非空字符串`)
  }
  return value
}

/**
 * 读一个可以缺席的字符串。界面还没加载出会话目录时这里就是空的。
 * @param value - 原始值。
 * @param name - 字段名。
 * @returns 字符串，缺席时为 empty。
 */
function optionalString(value: unknown, name: string): string {
  if (value === undefined) return ''
  // 上限取 Linux 的 PATH_MAX：工作目录是合法路径，不能比它更短。
  if (typeof value !== 'string' || value.length > 4096)
    throw new Error(`${name} 必须是长度不超过 4096 的字符串`)
  return value
}

function requireInteger(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} 必须是 ${min} 到 ${max} 之间的整数`)
  }
  return value
}

/**
 * 读一个字符计数。进度条是浮点估算值，这里收下并取整，避免一个舍入误差让整批上报永久失败。
 * @param value - 原始值。
 * @param name - 字段名，用于错误信息。
 * @param min - 最小值。
 * @param max - 最大值。
 * @returns 取整后的数；低于最小值时按最小值处理。
 */
function requireCount(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value > max) {
    throw new Error(`${name} 必须是 ${min} 到 ${max} 之间的数`)
  }
  const rounded = Math.round(value)
  return rounded < min ? min : rounded
}

/**
 * 判断一个字符串是不是真实存在的日历日期。
 * @param text - 待检查的字符串。
 * @returns 是否合法。
 */
export function isRealDay(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (match === null) return false
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const date = new Date(year, month - 1, day)
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
}

function requireDay(value: unknown, name: string): string {
  const text = requireString(value, name)
  if (!isRealDay(text)) throw new Error(`${name} 必须是一个真实存在的 YYYY-MM-DD 日期`)
  return text
}

function requireBoolean(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${name} 必须是布尔值`)
  return value
}

function parseBlock(value: unknown): IngestBlock {
  const delta = requireCount(field(value, 'delta'), 'block.delta', 0, 10_000_000)
  const activeMs = requireCount(field(value, 'activeMs'), 'block.activeMs', 0, 86_400_000)
  // 既没有新字符也没有活跃时间的条目只是空记录。
  if (delta === 0 && activeMs === 0) throw new Error('block.delta 与 activeMs 不能同时为 0')
  return {
    key: requireString(field(value, 'key'), 'block.key'),
    message: requireString(field(value, 'message'), 'block.message'),
    chars: requireInteger(field(value, 'chars'), 'block.chars', 1, 10_000_000),
    progress: requireInteger(field(value, 'progress'), 'block.progress', 0, 10_000_000),
    delta,
    activeMs,
    firstProgress: requireBoolean(field(value, 'firstProgress'), 'block.firstProgress'),
    sessionId: optionalString(field(value, 'sessionId'), 'block.sessionId'),
    project: optionalString(field(value, 'project'), 'block.project'),
  }
}

function parseProduced(value: unknown): IngestProduced {
  return {
    message: requireString(field(value, 'message'), 'produced.message'),
    chars: requireInteger(field(value, 'chars'), 'produced.chars', 1, 10_000_000),
  }
}

/**
 * 校验一次上报。任何一处不合法都抛错，由路由转成 400。
 * @param body - 已解析的请求体。
 * @returns 校验通过的上报。
 */
export function parseIngest(body: unknown): IngestBatch {
  const blocks = field(body, 'blocks')
  if (!Array.isArray(blocks) || blocks.length > 5000) {
    throw new Error('blocks 必须是数组且不超过 5000 条')
  }
  const produced = field(body, 'produced')
  if (!Array.isArray(produced) || produced.length > MAX_PRODUCED) {
    throw new Error(`produced 必须是数组且不超过 ${MAX_PRODUCED} 条`)
  }
  const day = requireDay(field(body, 'day'), 'day')
  return {
    batchId: requireString(field(body, 'batchId'), 'batchId'),
    day,
    slot: requireInteger(field(body, 'slot'), 'slot', 0, SLOTS_PER_DAY - 1),
    blocks: blocks.map(parseBlock),
    produced: produced.map(parseProduced),
    typedChars: requireCount(field(body, 'typedChars'), 'typedChars', 0, 10_000_000),
    activeTypingMs: requireCount(field(body, 'activeTypingMs'), 'activeTypingMs', 0, 86_400_000),
    switches: requireInteger(field(body, 'switches'), 'switches', 0, 10_000),
  }
}

/**
 * 把毫秒时刻归属到当天的 5 分钟桶。
 * @param date - 本地时间。
 * @returns 0 到 287 之间。
 */
export function slotOf(date: Date): number {
  return Math.floor((date.getHours() * 60 + date.getMinutes()) / 5)
}

/**
 * 本地日期键。
 * @param date - 本地时间。
 * @returns `YYYY-MM-DD`。
 */
export function dayKeyOf(date: Date): string {
  const year = date.getFullYear()
  const month = `${date.getMonth() + 1}`.padStart(2, '0')
  const day = `${date.getDate()}`.padStart(2, '0')
  return `${year}-${month}-${day}`
}
/**
 * 在日期键上加减天数。
 * @param day - YYYY-MM-DD。
 * @param amount - 天数偏移。
 * @returns 新的日期键。
 */
export function shiftDayKey(day: string, amount: number): string {
  const [year, month, date] = day.split('-').map(Number)
  const value = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, (date ?? 1) + amount))
  return value.toISOString().slice(0, 10)
}
