import { describe, expect, it } from 'vitest'
import {
  BLOCK_SELECTOR,
  blockUnits,
  countsAsReading,
  countsSubtree,
  messageKeyOf,
  ratioOf,
  rowIdentity,
  visibleHuksOf,
  visibleTextOf,
  type SampledElement,
} from '../src/client/measure.ts'

interface FakeOptions {
  tag?: string
  text?: string
  attrs?: Record<string, string>
  children?: SampledElement[]
  hiddenByCss?: boolean
  parent?: SampledElement | null
  closestMatch?: Record<string, SampledElement | null>
}

function fake(options: FakeOptions = {}): SampledElement & { children?: SampledElement[] } {
  const attrs = options.attrs ?? {}
  const range = { top: 0, bottom: 0, left: 0, right: 0, height: 0, width: 0 }
  const element: SampledElement = {
    nodeType: 1,
    tagName: (options.tag ?? 'p').toUpperCase(),
    textContent:
      options.text ??
      [options.children?.map((child) => child.textContent ?? '').join('') ?? ''].join(''),
    childNodes: [
      ...(options.text === undefined ? [] : [{ nodeType: 3, textContent: options.text }]),
      ...(options.children ?? []),
    ],
    parentElement: options.parent ?? null,
    getAttribute: (name) => attrs[name] ?? null,
    hasAttribute: (name) => name in attrs,
    getBoundingClientRect: () => range,
    closest: (selector) => options.closestMatch?.[selector] ?? null,
    querySelector: () => null,
    querySelectorAll: () => [],
  }
  if (options.hiddenByCss !== undefined) {
    return { ...element, checkVisibility: () => !options.hiddenByCss }
  }
  return element
}

describe('visibleTextOf / visibleHuksOf', () => {
  it('joins visible text across inline elements before counting huk', () => {
    const strong = fake({ tag: 'strong', text: 'lo' })
    const paragraph = fake({
      children: [fake({ tag: 'em', text: 'hel' }), strong],
    })
    // visibleTextOf 递归读取子节点；这里用带 text 的文本节点验证拼接后仍是一个英文词。
    expect(
      visibleTextOf(
        fake({ children: [fake({ tag: 'em', text: 'hel' }), fake({ tag: 'strong', text: 'lo' })] }),
      ),
    ).toBe('hello')
    expect(
      visibleHuksOf(
        fake({ children: [fake({ tag: 'em', text: 'hel' }), fake({ tag: 'strong', text: 'lo' })] }),
      ),
    ).toBe(1)
    expect(visibleHuksOf(paragraph)).toBe(1)
  })

  it('skips hidden, aria-hidden, formula, table, sealed details and css-hidden children', () => {
    const katex = fake({ tag: 'span', attrs: { class: 'katex' } })
    const details = fake({ tag: 'details' })
    const table = fake({ tag: 'table' })
    const parent = fake({
      children: [
        fake({ text: '保留 ' }),
        fake({ text: '隐藏 ', attrs: { hidden: '' } }),
        fake({ text: '读屏 ', attrs: { 'aria-hidden': 'true' } }),
        fake({ text: '公式', closestMatch: { '.katex': katex } }),
        fake({ text: '折叠', closestMatch: { 'details:not([open])': details } }),
        fake({ text: '表格', closestMatch: { table } }),
        fake({ text: '透明', hiddenByCss: true }),
        fake({ tag: 'summary', text: '摘要', closestMatch: { 'details:not([open])': details } }),
      ],
    })
    expect(visibleTextOf(parent)).toBe('保留 摘要')
    expect(visibleHuksOf(parent)).toBe(4)
  })

  it('keeps subtree filter decisions explicit', () => {
    expect(
      countsSubtree({
        ariaHidden: false,
        formula: false,
        hidden: false,
        closedDetails: false,
        table: false,
        cssHidden: false,
      }),
    ).toBe(true)
    expect(
      countsSubtree({
        ariaHidden: true,
        formula: false,
        hidden: false,
        closedDetails: false,
        table: false,
        cssHidden: false,
      }),
    ).toBe(false)
  })
})

describe('blockUnits', () => {
  it('keeps only outermost blocks and falls back to the row', () => {
    const parent = fake({ tag: 'li' })
    const child = fake({ tag: 'li', parent })
    const fallback = fake({ tag: 'div' })
    const units = blockUnits([parent, child], fallback)
    expect(units).toEqual([parent])
    expect(blockUnits([], fallback)).toEqual([fallback])
    expect(BLOCK_SELECTOR).toContain('pre')
  })
})

describe('rowIdentity and countsAsReading', () => {
  it('prefers the flow key and distinguishes reasoning rows', () => {
    const element = {
      getAttribute: (name: string) =>
        name === 'data-chat-flow-key'
          ? 'flow'
          : name === 'data-chat-flow-kind'
            ? 'assistant-step'
            : null,
    }
    expect(rowIdentity(element)).toEqual({ key: 'flow', kind: 'assistant-step', groupPart: null })
    expect(countsAsReading({ kind: 'assistant-step', groupPart: 'reasoning' })).toBe(false)
    expect(countsAsReading({ kind: 'assistant-step', groupPart: null })).toBe(true)
    expect(countsAsReading({ kind: 'tool', groupPart: null })).toBe(false)
  })
})

describe('pure helpers', () => {
  it('computes span length and stable message keys', () => {
    expect(ratioOf({ start: 0.2, end: 0.7 })).toBeCloseTo(0.5)
    expect(ratioOf({ start: 0.5, end: 0.2 })).toBe(0)
    const first = messageKeyOf(['hello', 'world'])
    expect(first).toBe(messageKeyOf(['hello', 'world']))
    expect(first).not.toBe(messageKeyOf(['hello', 'World']))
  })
})
