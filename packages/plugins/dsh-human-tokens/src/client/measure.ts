/**
 * 阅读模型：把每个 Markdown 段落看成一个只记录覆盖范围和停留的块。
 *
 * 这个模块只做纯计算和 DOM 可见文字读取，不碰网络，因此核心行为都能用单测固定。
 *
 * @module client/measure
 */

import { countHuks } from '../huks.ts'

/** 段落累计可见不足这个时长就不算进入阅读，用来过滤快速滑过。 */
export const DWELL_MS = 500

/** 一轮里露出不足这个高度的段落不参与阅读。 */
export const MIN_VISIBLE_PX = 24

/** 没有操作超过这个时长就暂停阅读计时。 */
export const IDLE_MS = 60_000

/** 输入结束后再暂停这么久的阅读时间，避免连续打字之间的短暂停顿反复计时。 */
export const EDIT_GRACE_MS = 1000

/** 纵向区间，按段落自身高度归一化到 0..1。 */
export interface Interval {
  readonly start: number
  readonly end: number
}

/** 区间长度，空区间为 0。 */
export function ratioOf(span: Interval): number {
  return Math.max(0, span.end - span.start)
}

/** 一个段落的本地访问状态。 */
export interface VisitState {
  /** 本地映射键：sessionId、message 与 blockIndex 的组合。 */
  readonly key: string
  /** 这一次连续可见观测的标识，不表示首读或重读。 */
  readonly runId: string
  readonly message: string
  readonly blockIndex: number
  readonly sessionId: string
  readonly huks: number
  /** 达到停留门槛后累计的最靠上位置。 */
  readonly minTop: number
  /** 达到停留门槛后累计的最靠下位置。 */
  readonly maxBottom: number
  /** 本次片段在活跃且露出足够时的可见时长。 */
  readonly dwellMs: number
  /** 是否已经达到停留门槛。 */
  readonly qualified: boolean
  /** 上一次因活跃且露出达标而计入的采样时刻；不可用时为 null。 */
  readonly lastActiveAt: number | null
  readonly visible: boolean
  /** 最近一次出现在视口的时间；不再可见时用作丢弃判据。 */
  readonly lastSeen: number
}

/** 一个段落的一轮采样读数。 */
export interface BlockSample {
  readonly message: string
  readonly blockIndex: number
  readonly sessionId: string
  readonly huks: number
  /** 这一轮露出的纵向范围；完全不可见时传 { start: 0, end: 0 }。 */
  readonly span: Interval
  readonly visiblePx: number
}

/**
 * 由消息各段正文计算纯内容身份，同一段回复无论在哪个会话、fork 还是 turn:step 出现都得到同一个身份。
 * @param texts - 消息内各统计块的原始文本，顺序固定。
 * @returns 内容身份字符串。
 */
export function messageKeyOf(texts: readonly string[]): string {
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
  return `${length}:${first.toString(16)}:${second.toString(16)}:${texts.length}`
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
 * 表格不计：宽表会横向溢出，看不见的单元格也会被算进来。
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
 * @param facts - 子元素的情况。
 * @returns 是否计入。
 */
export function countsSubtree(facts: SubtreeFacts): boolean {
  if (facts.hidden || facts.closedDetails || facts.cssHidden) return false
  if (facts.formula || facts.ariaHidden || facts.table) return false
  return true
}

function cssHidden(element: SampledElement): boolean {
  if (element.checkVisibility === undefined) return false
  return !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
}

/**
 * 读一个子元素里的可见文字。隐藏分支、公式、表格、CSS 隐藏元素都不计。
 * @param element - 待读取的元素。
 * @returns 可见文字；跨内联标签拼接后再统计 huk。
 */
export function visibleTextOf(element: SampledElement): string {
  let text = ''
  for (const node of element.childNodes) {
    if (node.nodeType === TEXT_NODE) {
      text += node.textContent ?? ''
      continue
    }
    if (!isElementNode(node)) continue
    const tag = node.tagName.toLowerCase()
    const facts: SubtreeFacts = {
      ariaHidden: node.getAttribute('aria-hidden') === 'true',
      formula: node.closest('.katex') !== null,
      hidden: node.hasAttribute('hidden'),
      closedDetails: tag !== 'summary' && node.closest('details:not([open])') !== null,
      table: node.closest('table') !== null,
      cssHidden: cssHidden(node),
    }
    if (!countsSubtree(facts)) continue
    text += visibleTextOf(node)
  }
  return text
}

/**
 * 读一个段落里的可见 huk 数。
 * @param element - 待统计的元素。
 * @returns huk 数。
 */
export function visibleHuksOf(element: SampledElement): number {
  return countHuks(visibleTextOf(element))
}

/** 一行的身份。 */
export interface RowFacts {
  readonly kind: string
  /** 一个 assistant step 会渲染成推理和正文两行，靠这个字段区分。 */
  readonly groupPart: string | null
}

/**
 * 只把 assistant 的正文算进阅读统计。
 * 推理内容不算：它是模型的草稿，不是给人读的回答，而且默认折叠。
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
