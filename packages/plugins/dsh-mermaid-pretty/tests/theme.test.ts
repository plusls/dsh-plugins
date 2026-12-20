import { describe, expect, it } from 'vitest'
import { DARK_THEME, LIGHT_THEME, mermaidConfig, themeFor } from '../src/client/theme.ts'

describe('Mermaid 主题配置', () => {
  it('按 DSH 明暗选择对应主题', () => {
    expect(themeFor(false)).toBe(LIGHT_THEME)
    expect(themeFor(true)).toBe(DARK_THEME)
    expect(LIGHT_THEME.background).not.toBe(DARK_THEME.background)
  })

  it('固定 base/classic/SVG 文本且保留默认 ELK 布局', () => {
    const config = mermaidConfig(LIGHT_THEME)
    expect(config.theme).toBe('base')
    expect(config.look).toBe('classic')
    expect(config.htmlLabels).toBe(false)
    expect(config.themeCSS).toBe(LIGHT_THEME.css)
    expect(config.themeVariables).toEqual(LIGHT_THEME.variables)
    expect(config.layout).toBeUndefined()
    expect(config.secure).toEqual(['htmlLabels'])
    expect(config.flowchart).toEqual({
      htmlLabels: false,
      minNodeWidth: 0,
      wrappingWidth: 1000,
      inheritDir: true,
    })
  })
})
