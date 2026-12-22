import { describe, expect, it } from 'vitest'
import { countHuks } from '../src/huks.ts'

describe('countHuks', () => {
  it('returns zero for empty text and punctuation only', () => {
    expect(countHuks('')).toBe(0)
    expect(countHuks('  \n\t 。，！？--- ++ ===')).toBe(0)
  })

  it('counts every Chinese character as one huk and ignores punctuation', () => {
    expect(countHuks('你好世界')).toBe(4)
    expect(countHuks('你好，世界！')).toBe(4)
    expect(countHuks('第一行\n第二行')).toBe(6)
  })

  it('counts each English word once regardless of case and spacing', () => {
    expect(countHuks('hello world')).toBe(2)
    expect(countHuks('Hello,   WORLD!\nnext')).toBe(3)
  })

  it('keeps contractions and underscore identifiers as one word', () => {
    expect(countHuks("don't stop")).toBe(2)
    expect(countHuks('foo_bar baz')).toBe(2)
    expect(countHuks('fooBar')).toBe(1)
  })

  it('counts numbers as words and combines Chinese and English', () => {
    expect(countHuks('2026年')).toBe(2)
    expect(countHuks('读取 config 文件共 3 项')).toBe(8)
  })

  it('ignores code punctuation and markdown syntax', () => {
    expect(countHuks('const x = 1;')).toBe(3)
    expect(countHuks('# 标题\n- 列表项')).toBe(5)
    expect(countHuks('`foo` -> (bar)')).toBe(2)
  })

  it('counts supplementary Han characters as one code point each', () => {
    expect(countHuks('𠀀')).toBe(1)
  })
})
