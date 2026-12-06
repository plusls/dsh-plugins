/**
 * 阅读模型：把每个段落看成一个进度条，按停留时间推进，上限由累计可见覆盖决定。
 *
 * 这个模块只做纯计算，不碰 DOM，也不碰网络，因此全部行为都能用单测固定。
 *
 * @module client/measure
 */

/** 纵向区间，按段落自身高度归一化到 0..1。 */
export interface Interval {
  readonly start: number
  readonly end: number
}

/** 估算阅读速度，字符每秒。所有段落共享同一个速度，所以一屏多段时总速率不变。 */
export const READ_SPEED = 10

/** 段落累计可见不足这个时长就完全不推进，用来过滤快速滑过。 */
export const DROP_MS = 500

/** 段落离开视口超过这个时长就丢弃状态，下次出现按全新段落处理。 */
export const FORGET_AFTER_MS = 20_000

/** 一轮里露出不足这个高度的段落不推进。 */
export const MIN_VISIBLE_PX = 24

/** 一个段落的本地进度。 */
export interface BlockProgress {
  readonly key: string
  /** 所属消息。一条消息有多个段落，消息数按这个字段去重。 */
  readonly message: string
  /** 所属会话。 */
  readonly sessionId: string
  /** 段落当前的可见字符数。 */
  readonly chars: number
  /** 曾经露出的纵向区间并集。 */
  readonly intervals: readonly Interval[]
  /** 进度条，上限是 coverage × chars。 */
  readonly readChars: number
  /** 累计可见时长，毫秒。 */
  readonly visibleMs: number
  /**
   * 这一份段落状态的实例标识。状态被丢弃后重建会换一个新值，
   * Host 据此判断是同一轮阅读的延续还是新的一轮，不依赖时间间隔。
   */
  readonly roundId: string
  readonly visible: boolean
  /** 最近一次出现在视口的时间；不再可见时用作丢弃判据。 */
  readonly lastSeen: number
}

/** 一个段落的一次采样读数。 */
export interface BlockSample {
  readonly key: string
  readonly message: string
  /** 所属会话。会话标识允许含冒号，所以不能从 message 里拆。 */
  readonly sessionId: string
  readonly chars: number
  /** 这一轮露出的纵向范围；完全不可见时传 { start: 0, end: 0 }。 */
  readonly span: Interval
  /** 这一轮露出的高度，像素。 */
  readonly visiblePx: number
  readonly visible: boolean
}

/**
 * 合并一段新露出的区间。超出 0..1 的部分被裁掉，重叠部分合并。
 * @param list - 已有区间，需已排序且互不重叠。
 * @param next - 新露出的区间。
 * @returns 合并后的新区间列表，不修改入参。
 */
export function mergeIntervals(list: readonly Interval[], next: Interval): readonly Interval[] {
  const start = Math.max(0, next.start)
  const end = Math.min(1, next.end)
  if (end <= start) return list
  const ordered = [...list, { start, end }].toSorted((a, b) => a.start - b.start || a.end - b.end)
  const merged: Interval[] = []
  for (const item of ordered) {
    const last = merged[merged.length - 1]
    if (last !== undefined && item.start <= last.end) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, item.end) }
    } else {
      merged.push({ start: item.start, end: item.end })
    }
  }
  return merged
}

/** 区间并集的总长度。 */
export function intervalsLength(list: readonly Interval[]): number {
  let total = 0
  for (const item of list) total += item.end - item.start
  return total
}

/** 一段在视口里的可见比例。 */
export function ratioOf(span: Interval): number {
  return Math.max(0, span.end - span.start)
}

function emptyProgress(sample: BlockSample, now: number): BlockProgress {
  return {
    key: sample.key, message: sample.message, sessionId: sample.sessionId, chars: sample.chars, intervals: [],
    readChars: 0, visibleMs: 0, roundId: '', visible: sample.visible, lastSeen: now,
  }
}

/**
 * 用一次采样推进一个段落。
 *
 * 进度条上涨的量与这一段的可见字符数成正比，所有可推进段落共享同一个读速，因此总速率守恒。
 * 上限是「累计可见覆盖 × 字符数」，所以到顶之后继续停留不会产生任何增量。
 * 累计可见时长未到 {@link DROP_MS} 的段落不推进，这是过滤快速滑过的唯一机制。
 *
 * @param previous - 已有进度；首次见到时为 undefined。
 * @param sample - 这一轮的读数。
 * @param now - 采样时刻，毫秒。
 * @param elapsedMs - 距上一轮的毫秒数。
 * @param poolChars - 这一轮所有可推进段落的可见字符数之和。
 * @returns 推进后的进度。
 */
export function advanceBlock(
  previous: BlockProgress | undefined,
  sample: BlockSample,
  now: number,
  elapsedMs: number,
  poolChars: number,
): BlockProgress {
  const base = previous ?? emptyProgress(sample, now)
  const ratio = sample.visible ? ratioOf(sample.span) : 0
  const intervals = sample.visible ? mergeIntervals(base.intervals, sample.span) : base.intervals
  const cap = Math.min(1, intervalsLength(intervals)) * sample.chars
  const visibleMs = base.visibleMs + (sample.visible ? elapsedMs : 0)
  // 门槛用累计时长判断，且只在跳过门槛之后的轮次推进，快速滑过的段落因此始终为零。
  const credited = base.visible && sample.visible && sample.visiblePx >= MIN_VISIBLE_PX
    && base.visibleMs >= DROP_MS && elapsedMs > 0 && poolChars > 0
  const step = credited ? (elapsedMs / 1000) * READ_SPEED * (ratio * sample.chars) / poolChars : 0
  const readChars = Math.min(base.readChars + step, cap)
  return {
    key: sample.key,
    message: sample.message,
    sessionId: base.sessionId,
    chars: sample.chars,
    intervals,
    readChars,
    visibleMs,
    roundId: base.roundId,
    visible: sample.visible,
    lastSeen: sample.visible ? now : base.lastSeen,
  }
}

/** 一个段落当前贡献的读速权重：可见字符数。 */
export function poolWeightOf(block: BlockSample): number {
  return block.chars * ratioOf(block.span)
}

/**
 * 判断这一段这一轮是否还能推进。到顶的段落不再占预算，否则同屏的新段落只能分到一部分读速。
 * @param previous - 已有进度。
 * @param sample - 这一轮的读数。
 * @returns 是否可分到读速。
 */
export function canAdvance(previous: BlockProgress | undefined, sample: BlockSample): boolean {
  if (previous === undefined || !previous.visible || !sample.visible) return false
  if (sample.visiblePx < MIN_VISIBLE_PX) return false
  if (previous.visibleMs < DROP_MS) return false
  const cap = Math.min(1, intervalsLength(mergeIntervals(previous.intervals, sample.span))) * sample.chars
  return previous.readChars < cap
}

/**
 * 一段进度推进对应的注意力时间：按全场共享的读速折回去。
 *
 * 读速是所有可推进段落共享的，所以某一段涨了 delta 个字符，花在它上面并计入分摊的时间就是
 * delta ÷ READ_SPEED；段落到顶被截断时，只记它真实推进的那部分，不会把未用预算算进时间。
 * @param deltaChars - 这一轮实际增加的读入字符数。
 * @returns 毫秒数。
 */
export function attentionMsFromChars(deltaChars: number): number {
  if (!(deltaChars > 0)) return 0
  return deltaChars / READ_SPEED * 1000
}

/** 段落选择器：Markdown 的块级元素。表格留在里面按整张识别，但不计数。 */
export const BLOCK_SELECTOR = 'p, li, pre, blockquote, h1, h2, h3, h4, h5, h6, dt, dd, table'

/** 采样器读到的节点能力，只声明真正用到的成员。 */
export interface SampledNode {
  readonly nodeType: number
  readonly textContent: string | null
}

/** 采样器读到的元素能力。 */
export interface SampledElement extends SampledNode {
  /** 浏览器自带的可视性判断，测试替身可以省略。 */
  checkVisibility?(options?: { checkOpacity?: boolean; checkVisibilityCSS?: boolean }): boolean
  readonly tagName: string
  readonly childNodes: Iterable<SampledNode | SampledElement>
  readonly parentElement: SampledElement | null
  getAttribute(name: string): string | null
  hasAttribute(name: string): boolean
  getBoundingClientRect(): { top: number; bottom: number; left: number; right: number; height: number; width: number }
  closest(selector: string): SampledElement | null
  querySelector(selector: string): SampledElement | null
  querySelectorAll(selector: string): Iterable<SampledElement>
}

/** 元素节点的 nodeType。 */
export const ELEMENT_NODE = 1

/** 文本节点的 nodeType。 */
export const TEXT_NODE = 3

/**
 * 判断一个子节点是不是元素。
 * @param node - 子节点。
 * @returns 是元素时收窄类型。
 */
export function isElementNode(node: SampledNode | SampledElement): node is SampledElement {
  return node.nodeType === ELEMENT_NODE
}

/** blockUnits 需要的最小元素接口。 */
export interface BlockElement extends SampledElement {}

/**
 * 从候选块里取最外层的那些。
 *
 * 取最外层是因为紧凑列表把父项文字直接渲染在父 `li` 里（`<li>父项<ul><li>子项</li></ul></li>`），
 * 只保留最内层会让父项的文字没有归属。
 * @param nodes - 行内匹配到的块级元素。
 * @param fallback - 没有任何块时使用的兜底元素，通常是消息行本身。
 * @returns 统计单位列表。
 */
export function blockUnits<E extends BlockElement>(nodes: readonly E[], fallback: E): E[] {
  const known = new Set<BlockElement>(nodes)
  const outermost = nodes.filter(node => {
    let parent = node.parentElement
    while (parent !== null && parent !== fallback) {
      if (known.has(parent)) return false
      parent = parent.parentElement
    }
    return true
  })
  return outermost.length === 0 ? [fallback] : outermost
}

/** 一个候选统计单位的情况。 */
export interface BlockUnitFacts {
  /** 小写标签名。 */
  readonly tag: string
  /** 这个单位是否落在仍在生成的消息里。 */
  readonly streaming: boolean
}

/**
 * 判断一个段落是否计入阅读统计。
 *
 * 表格不计：宽表会横向溢出，看不见的单元格也会被算进来；表格是扫读，按读速折算停留时间会高估。
 * 流式消息不计：文本在变长，读数会随之跳。
 * 表格仍留在选择器里，这样匹配不到时不会退化成整行兜底，把表格文字又算一遍。
 * @param facts - 单位的情况。
 * @returns 是否计入。
 */
export function countsBlockUnit(facts: BlockUnitFacts): boolean {
  if (facts.streaming) return false
  return facts.tag !== 'table'
}

/** 一段文字里某个子元素的情况，用来决定它的文字是否计入。 */
export interface SubtreeFacts {
  /** 元素自身带 aria-hidden="true"。 */
  readonly ariaHidden: boolean
  /** 元素位于 KaTeX 公式内部。 */
  readonly formula: boolean
  /** 元素带 hidden 属性。 */
  readonly hidden: boolean
  /** 元素在未展开的 details 里，且自身不是 summary。 */
  readonly closedDetails: boolean
  /** 元素是表格或表格的一部分。 */
  readonly table: boolean
  /** 元素在 CSS 上不可见（display、visibility、opacity）。 */
  readonly cssHidden: boolean
}

/**
 * 判断一个子元素里的文字是否计入字符数。
 *
 * 隐藏分支、未展开的 details、装饰性 aria-hidden 都不计。
 * 公式整体不计：KaTeX 是双份渲染（可视层 + 给读屏用的 MathML 与 TeX 源码），按文字长度算既重复又和视觉量对不上。
 * @param facts - 子元素的情况。
 * @returns 是否计入。
 */
export function countsSubtree(facts: SubtreeFacts): boolean {
  if (facts.hidden || facts.closedDetails || facts.cssHidden) return false
  if (facts.formula || facts.ariaHidden || facts.table) return false
  return true
}

/** 一行的身份。 */
export interface RowFacts {
  readonly kind: string
  /** 一个 assistant step 会渲染成推理和正文两行，靠这个字段区分。 */
  readonly groupPart: string | null
}

/**
 * 只把 assistant 的正文算进阅读统计。
 *
 * 推理内容不算：它是模型的草稿，不是给人读的回答，而且默认折叠，展开收起会让字符数大幅跳动。
 * @param facts - 这一行的类型与分组。
 * @returns 是否计入。
 */
export function countsAsReading(facts: RowFacts): boolean {
  if (facts.kind !== 'assistant-step') return false
  return facts.groupPart !== 'reasoning'
}

/** 只读属性访问面的最小元素接口，测试可以用普通对象实现。 */
export interface KeyedElement {
  getAttribute(name: string): string | null
}

/**
 * 一行的稳定标识、类型与分组。
 * 一个 assistant-step 渲染成两行，它们共享 node key，只有 flow key 区分，所以优先用 flow key。
 * @param element - 消息行元素。
 * @returns 标识信息；没有 key 时返回 undefined。
 */
export function rowIdentity(element: KeyedElement): { key: string; kind: string; groupPart: string | null } | undefined {
  const key = element.getAttribute('data-chat-flow-key') ?? element.getAttribute('data-chat-node-key')
  if (key === null || key === '') return undefined
  return {
    key,
    kind: element.getAttribute('data-chat-flow-kind') ?? '',
    groupPart: element.getAttribute('data-chat-group-part'),
  }
}