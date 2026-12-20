/** ChatGPT 风格的 Mermaid 主题变量与样式，所有颜色按亮暗两套提供。 */

export type MermaidThemeName = 'light' | 'dark'

export interface MermaidTheme {
  readonly name: MermaidThemeName
  /** 复制图片时填充在图表背后的底色。 */
  readonly background: string
  readonly variables: Readonly<Record<string, string>>
  readonly css: string
}

const FONT_FAMILY =
  '-apple-system-body, ui-sans-serif, -apple-system, system-ui, "Segoe UI", Helvetica, "Apple Color Emoji", Arial, sans-serif, "Segoe UI Emoji", "Segoe UI Symbol"'

const LIGHT_CSS = `
.node text{font-size:14px;font-weight:600;letter-spacing:normal;fill:rgb(0, 79, 153);}
.edgeLabels text{font-size:13px;font-weight:600;letter-spacing:-0.08px;fill:rgb(0, 79, 153);}
.node tspan[font-weight="normal"],.edgeLabels tspan[font-weight="normal"]{font-weight:600;}
.edgeLabel .label rect{opacity:1;rx:13px;ry:13px;fill:rgb(245, 250, 255);stroke:rgb(206, 219, 229);stroke-width:1px;}
.node rect,.node circle,.node ellipse,.node polygon,.node path{fill:rgb(229, 243, 255);stroke:rgba(0, 0, 0, 0.1);stroke-width:1px;}
.node rect{rx:16px;ry:16px;}
.mermaid-decision .label-container{fill:rgb(245, 250, 255);stroke:rgb(206, 219, 229);stroke-dasharray:2,2;}
.edgePaths .flowchart-link{stroke:rgb(143, 143, 143);stroke-width:1px;stroke-linecap:round;stroke-linejoin:round;}
.marker{fill:rgb(143, 143, 143);stroke:rgb(143, 143, 143);}
`

const DARK_CSS = `
.node text{font-size:14px;font-weight:600;letter-spacing:normal;fill:rgb(153, 206, 255);}
.edgeLabels text{font-size:13px;font-weight:600;letter-spacing:-0.08px;fill:rgb(153, 206, 255);}
.node tspan[font-weight="normal"],.edgeLabels tspan[font-weight="normal"]{font-weight:600;}
.edgeLabel .label rect{opacity:1;rx:13px;ry:13px;fill:rgb(0, 14, 26);stroke:rgb(26, 62, 95);stroke-width:1px;}
.node rect,.node circle,.node ellipse,.node polygon,.node path{fill:rgb(0, 40, 77);stroke:rgba(255, 255, 255, 0.1);stroke-width:1px;}
.node rect{rx:16px;ry:16px;}
.mermaid-decision .label-container{fill:rgb(0, 14, 26);stroke:rgb(26, 62, 95);stroke-dasharray:2,2;}
.edgePaths .flowchart-link{stroke:rgb(175, 175, 175);stroke-width:1px;stroke-linecap:round;stroke-linejoin:round;}
.marker{fill:rgb(175, 175, 175);stroke:rgb(175, 175, 175);}
`

export const LIGHT_THEME: MermaidTheme = {
  name: 'light',
  background: '#ffffff',
  variables: {
    fontFamily: FONT_FAMILY,
    fontSize: '16px',
    primaryColor: '#DEEAFB',
    primaryBorderColor: '#539AF8',
    lineColor: '#8F8F8F',
    textColor: '#0D0D0D',
    clusterBkg: '#F3F3F3',
    clusterBorder: 'rgba(0, 0, 0, 0.1)',
    edgeLabelBackground: '#FCFCFC',
    background: '#FFFFFF',
  },
  css: LIGHT_CSS,
}

export const DARK_THEME: MermaidTheme = {
  name: 'dark',
  background: '#0d0d0d',
  variables: {
    fontFamily: FONT_FAMILY,
    fontSize: '16px',
    primaryColor: '#132136',
    primaryBorderColor: '#1F4E94',
    lineColor: '#AFAFAF',
    textColor: '#EDEDED',
    clusterBkg: '#303030',
    clusterBorder: 'rgba(255, 255, 255, 0.15)',
    edgeLabelBackground: '#0E0E0E',
    background: '#0D0D0D',
  },
  css: DARK_CSS,
}

/** 按当前明暗取主题。 */
export function themeFor(dark: boolean): MermaidTheme {
  return dark ? DARK_THEME : LIGHT_THEME
}

/** Mermaid 初始化参数：固定 base/classic/SVG 文本，不覆盖默认 ELK 布局。 */
export function mermaidConfig(theme: MermaidTheme): Record<string, unknown> {
  return {
    startOnLoad: false,
    theme: 'base',
    look: 'classic',
    htmlLabels: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    // 图内 init/frontmatter 配置不能把标签改回 foreignObject，否则清理后文字会丢失。
    secure: ['htmlLabels'],
    themeVariables: theme.variables,
    themeCSS: theme.css,
    flowchart: {
      htmlLabels: false,
      minNodeWidth: 0,
      wrappingWidth: 1000,
      // 让嵌套 subgraph 继承全局方向；否则无连线的组件框图会被排成超宽横条。
      inheritDir: true,
    },
  }
}
