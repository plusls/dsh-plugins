/**
 * 阅读模型：把每个段落看成一个进度条，按活跃时间推进，上限由累计可见覆盖决定。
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

/**
 * 进度推进速率，字符每秒（huk/秒）。
 *
 * 它同时决定两件事：所有可推进段落合计每秒最多推进 READ_SPEED 个字符，因此读入与读速都不可能超过它。
 * 读速 = 读入除以首读时间，上限就是这个常数；界面上的读速因此表示有效推进速度，不是真实阅读速度。
 */
export const READ_SPEED = 10

/** 段落累计可见不足这个时长就完全不推进，用来过滤快速滑过。 */
export const DROP_MS = 500

/** 段落离开视口超过这个时长就丢弃状态，下次出现按全新段落处理。 */
export const FORGET_AFTER_MS = 20_000

/** 一轮里露出不足这个高度的段落不推进。 */
export const MIN_VISIBLE_PX = 24

/** 一次采样里可计入阅读的空闲阈值，超过这个时长没有操作就认为不在阅读。 */
export const IDLE_MS = 60_000

/** 一个段落的本地进度。 */
export interface BlockProgress {
  readonly key: string
  /** 这一份本地状态实例的标识，状态重建后更换，用于待上报按状态区分。 */
  readonly stateId: string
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
    key: sample.key,
    stateId: '',
    message: sample.message,
    sessionId: sample.sessionId,
    chars: sample.chars,
    intervals: [],
    readChars: 0,
    visibleMs: 0,
    visible: sample.visible,
    lastSeen: now,
  }
}

/** 一次采样对段落状态的影响。 */
export interface AdvanceInput {
  /** 距上一轮采样的毫秒数。 */
  readonly elapsedMs: number
  /** 分摊到这一段的活跃毫秒数，来自所有可见段落的权重分摊。 */
  readonly attentionMs: number
  /** 这一轮是否算活跃（页面前台、有焦点、未空闲）。空闲时只更新可见性与时间戳。 */
  readonly active: boolean
}

/**
 * 用一次采样更新一个段落。
 *
 * 只有活跃采样才会累计覆盖区间、可见时长与进度；空闲采样只更新可见标记和最后出现时间，
 * 否则挂机会帮段落通过可见时长门槛。进度增量 = 读速 × 本段分到的活跃时间，裁剪到覆盖上限，
 * 所以全场总推进速度不会超过 {@link READ_SPEED}。
 * @param previous - 已有进度；首次见到时为 undefined。
 * @param sample - 这一轮的读数。
 * @param now - 采样时刻，毫秒。
 * @param input - 本轮经过时间、分摊的活跃时间与是否活跃。
 * @returns 更新后的进度。
 */
export function advanceBlock(
  previous: BlockProgress | undefined,
  sample: BlockSample,
  now: number,
  input: AdvanceInput,
): BlockProgress {
  const base = previous ?? emptyProgress(sample, now)
  const observation = {
    key: sample.key,
    message: sample.message,
    sessionId: base.sessionId,
    chars: sample.chars,
    visible: sample.visible,
    lastSeen: sample.visible ? now : base.lastSeen,
  }
  if (!input.active) {
    return { ...base, ...observation }
  }
  const intervals = sample.visible ? mergeIntervals(base.intervals, sample.span) : base.intervals
  const visibleMs = base.visibleMs + (sample.visible ? input.elapsedMs : 0)
  const cap = Math.min(1, intervalsLength(intervals)) * sample.chars
  const credited = input.attentionMs > 0 && canAdvance(base, sample)
  const step = credited ? (READ_SPEED * input.attentionMs) / 1000 : 0
  const readChars = Math.min(base.readChars + step, cap)
  return { ...base, ...observation, intervals, visibleMs, readChars }
}
/** 一个段落当前贡献的权重：可见字符数。 */
export function poolWeightOf(block: BlockSample): number {
  return block.chars * ratioOf(block.span)
}

/**
 * 把一轮墙钟时间按可见字符数分摊给所有可见段落。分摊总和等于本轮经过时间，
 * 所以多段同屏不会重复计算同一段墙钟。
 * @param block - 这一段的读数。
 * @param elapsedMs - 本轮经过时间。
 * @param totalWeight - 所有可见段落的权重之和。
 * @returns 分摊到这一段的毫秒数。
 */
export function attentionOf(block: BlockSample, elapsedMs: number, totalWeight: number): number {
  if (elapsedMs <= 0 || totalWeight <= 0) return 0
  return (elapsedMs * poolWeightOf(block)) / totalWeight
}

/**
 * 判断这一段这一轮是否还能推进。到顶的段落没有进度可涨，但仍占用活跃时间的分摊。
 * @param previous - 已有进度。
 * @param sample - 这一轮的读数。
 * @returns 是否可分到读速。
 */
export function canAdvance(previous: BlockProgress | undefined, sample: BlockSample): boolean {
  if (previous === undefined || !previous.visible || !sample.visible) return false
  if (sample.visiblePx < MIN_VISIBLE_PX) return false
  if (previous.visibleMs < DROP_MS) return false
  const cap =
    Math.min(1, intervalsLength(mergeIntervals(previous.intervals, sample.span))) * sample.chars
  return previous.readChars < cap
}

/**
 * 判断这一段此刻是否还有可推进的空间。只看可见覆盖与已有进度，不看过时长与露出高度门槛：
 * 新段落要先从这里获得计时，累计可见时长才可能越过推进门槛。
 * @param previous - 已有进度；首次见到时为 undefined。
 * @param sample - 这一轮的读数。
 * @returns 是否还能产生新的进度。
 */
export function hasProgressRoom(previous: BlockProgress | undefined, sample: BlockSample): boolean {
  if (!sample.visible) return false
  const intervals = mergeIntervals(previous?.intervals ?? [], sample.span)
  const cap = Math.min(1, intervalsLength(intervals)) * sample.chars
  return (previous?.readChars ?? 0) < cap
}

/**
 * 由节点标识和消息各段正文计算内容身份。turn:step 只在会话内稳定，跨 fork 与设备要考正文区分，
 * 正文相同的同一 turn:step 回复因此视为同一条内容。
 * @param nodeKey - DOM 上的节点标识，包含 kind 与 turn:step。
 * @param texts - 消息内各统计块的原始文本，顺序固定。
 * @returns 内容身份字符串。
 */
export function messageKeyOf(nodeKey: string, texts: readonly string[]): string {
  let first = 0x811c9dc5
  let second = 0x9e3779b9
  let length = 0
  for (const text of texts) {
    length += text.length + 1
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index)
      first = Math.imul(first ^ code, 0x01000193) >>> 0
      second = Math.imul(second ^ code, 0x85ebca6b) >>> 0
    }
    first = Math.imul(first ^ 0x1f, 0x01000193) >>> 0
  }
  return `${nodeKey}#${length}:${first.toString(16)}:${second.toString(16)}:${texts.length}`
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
  checkVisibility?: (options?: { checkOpacity?: boolean; checkVisibilityCSS?: boolean }) => boolean
  readonly tagName: string
  readonly childNodes: Iterable<SampledNode | SampledElement>
  readonly parentElement: SampledElement | null
  getAttribute: (name: string) => string | null
  hasAttribute: (name: string) => boolean
  getBoundingClientRect: () => {
    top: number
    bottom: number
    left: number
    right: number
    height: number
    width: number
  }
  closest: (selector: string) => SampledElement | null
  querySelector: (selector: string) => SampledElement | null
  querySelectorAll: (selector: string) => Iterable<SampledElement>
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
  const outermost = nodes.filter((node) => {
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
 * 表格不计：宽表会横向溢出，看不见的单元格也会被算进来；表格是扫读，按可见字符折算活跃时间会高估。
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
  getAttribute: (name: string) => string | null
}

/**
 * 一行的稳定标识、类型与分组。
 * 一个 assistant-step 渲染成两行，它们共享 node key，只有 flow key 区分，所以优先用 flow key。
 * @param element - 消息行元素。
 * @returns 标识信息；没有 key 时返回 undefined。
 */
export function rowIdentity(
  element: KeyedElement,
): { key: string; kind: string; groupPart: string | null } | undefined {
  const key =
    element.getAttribute('data-chat-flow-key') ?? element.getAttribute('data-chat-node-key')
  if (key === null || key === '') return undefined
  return {
    key,
    kind: element.getAttribute('data-chat-flow-kind') ?? '',
    groupPart: element.getAttribute('data-chat-group-part'),
  }
}
