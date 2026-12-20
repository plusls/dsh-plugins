/** Mermaid 运行时懒加载、串行渲染和 SVG 清理。 */

import { mermaidConfig, themeFor, type MermaidThemeName } from './theme.ts'

export interface RenderedDiagram {
  readonly svg: string
  readonly width: number
  readonly height: number
}

interface MermaidRuntime {
  initialize: (config: Record<string, unknown>) => void
  render: (id: string, source: string) => Promise<{ svg: string }>
}

export interface MermaidRenderer {
  getCached: (theme: MermaidThemeName, code: string) => RenderedDiagram | undefined
  render: (theme: MermaidThemeName, code: string, runtimeUrl: string) => Promise<RenderedDiagram>
}

function isRuntime(value: unknown): value is MermaidRuntime {
  if (typeof value !== 'object' || value === null) return false
  return (
    typeof Reflect.get(value, 'initialize') === 'function' &&
    typeof Reflect.get(value, 'render') === 'function'
  )
}

function loadedRuntime(): MermaidRuntime | null {
  const candidate = Reflect.get(globalThis, 'mermaid')
  return isRuntime(candidate) ? candidate : null
}

let pendingRuntime: Promise<MermaidRuntime> | undefined

/** 第一次需要图表时再注入脚本；加载失败会清掉 pending，下次还能重试。 */
export function loadRuntime(url: string): Promise<MermaidRuntime> {
  const loaded = loadedRuntime()
  if (loaded !== null) return Promise.resolve(loaded)
  if (pendingRuntime !== undefined) return pendingRuntime
  pendingRuntime = new Promise<MermaidRuntime>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = url
    script.async = true
    script.dataset.mermaidPretty = ''
    script.addEventListener(
      'load',
      () => {
        const runtime = loadedRuntime()
        if (runtime === null) {
          script.remove()
          pendingRuntime = undefined
          reject(new Error('Mermaid runtime loaded without a global object'))
          return
        }
        resolve(runtime)
      },
      { once: true },
    )
    script.addEventListener(
      'error',
      () => {
        script.remove()
        pendingRuntime = undefined
        reject(new Error('Failed to load Mermaid runtime'))
      },
      { once: true },
    )
    document.head.append(script)
  })
  return pendingRuntime
}

const DISALLOWED_ELEMENTS = new Set(['script', 'foreignobject', 'iframe', 'object', 'embed'])
const EXECUTABLE_SCHEMES = new Set(['javascript:', 'vbscript:', 'data:'])

function isExecutableUrl(value: string): boolean {
  if (!value.includes(':')) return false
  try {
    return EXECUTABLE_SCHEMES.has(new URL(value, 'https://diagram.invalid/').protocol)
  } catch {
    return false
  }
}

/** 清理 Mermaid 输出的 SVG，并把根尺寸固定成 viewBox 尺寸，方便内联缩放和栅格化。 */
export function prepareSvg(svg: string): RenderedDiagram {
  const template = document.createElement('template')
  template.innerHTML = svg
  const root = template.content
  for (const element of Array.from(root.querySelectorAll('*'))) {
    if (DISALLOWED_ELEMENTS.has(element.tagName.toLowerCase())) {
      element.remove()
      continue
    }
    for (const attribute of Array.from(element.attributes)) {
      if (/^on/i.test(attribute.name) || isExecutableUrl(attribute.value))
        element.removeAttribute(attribute.name)
    }
  }
  const svgElement = root.querySelector('svg')
  if (!(svgElement instanceof SVGSVGElement)) throw new Error('Mermaid produced no SVG element')

  let width = 0
  let height = 0
  const viewBox = svgElement.getAttribute('viewBox')
  if (viewBox !== null) {
    const parts = viewBox
      .trim()
      .split(/[\s,]+/)
      .map(Number)
    if (parts.length === 4 && parts.every(Number.isFinite)) {
      width = parts[2] ?? 0
      height = parts[3] ?? 0
    }
  }
  if (!(width > 0 && height > 0)) {
    width = Number(svgElement.getAttribute('width'))
    height = Number(svgElement.getAttribute('height'))
  }
  if (!(width > 0 && height > 0)) throw new Error('Mermaid SVG has no usable size')

  svgElement.setAttribute('width', String(width))
  svgElement.setAttribute('height', String(height))
  svgElement.removeAttribute('style')
  return { svg: new XMLSerializer().serializeToString(svgElement), width, height }
}

const CACHE_LIMIT = 32

function cacheKey(theme: MermaidThemeName, code: string): string {
  return `${theme}\u0000${code}`
}

/** 渲染器实例按主题和源码缓存结果，并串行化 Mermaid 全局初始化与 render。 */
export function createMermaidRenderer(): MermaidRenderer {
  const cache = new Map<string, RenderedDiagram>()
  let initialized: { runtime: MermaidRuntime; theme: MermaidThemeName } | undefined
  let queue: Promise<void> = Promise.resolve()
  let seq = 0
  const remember = (key: string, diagram: RenderedDiagram): void => {
    if (cache.has(key)) cache.delete(key)
    cache.set(key, diagram)
    for (const oldest of cache.keys()) {
      if (cache.size <= CACHE_LIMIT) break
      cache.delete(oldest)
    }
  }
  const getCached = (theme: MermaidThemeName, code: string): RenderedDiagram | undefined =>
    cache.get(cacheKey(theme, code))
  const render = (
    theme: MermaidThemeName,
    code: string,
    runtimeUrl: string,
  ): Promise<RenderedDiagram> => {
    const key = cacheKey(theme, code)
    const cached = cache.get(key)
    if (cached !== undefined) return Promise.resolve(cached)
    const task = queue.then(async (): Promise<RenderedDiagram> => {
      const hit = cache.get(key)
      if (hit !== undefined) return hit
      const runtime = await loadRuntime(runtimeUrl)
      if (initialized?.runtime !== runtime || initialized.theme !== theme) {
        runtime.initialize(mermaidConfig(themeFor(theme === 'dark')))
        initialized = { runtime, theme }
      }
      const { svg } = await runtime.render(`dsh-mermaid-pretty-${++seq}`, code)
      const diagram = prepareSvg(svg)
      remember(key, diagram)
      return diagram
    })
    queue = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }
  return { getCached, render }
}
