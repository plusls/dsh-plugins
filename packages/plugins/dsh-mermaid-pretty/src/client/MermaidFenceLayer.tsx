/** 注册到聊天 Markdown fence 插槽的 Mermaid 渲染层。 */

import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { MermaidRenderer, RenderedDiagram } from './mermaid.ts'
import type { MermaidThemeName } from './theme.ts'
import { themeFor } from './theme.ts'
import type { Translate } from './locales.ts'
import { DiagramCard } from './DiagramCard.tsx'

export interface FenceLayerDeps {
  readonly renderer: MermaidRenderer
  readonly runtimeUrl: string
  readonly t: Translate
}

export interface MermaidFenceProps {
  readonly code: string
  readonly streaming: boolean
  readonly children?: ReactNode
  readonly useTheme: <T>(
    selector: (snapshot: { readonly active: { readonly colorScheme: 'light' | 'dark' } }) => T,
  ) => T
}

interface RenderResult {
  readonly key: string
  readonly diagram?: RenderedDiagram
}

/** 创建 fence 层组件；渲染器在插件生命周期内复用，明暗主题走 DSH 的 useTheme 标准 prop。 */
export function createMermaidFenceLayer({ renderer, runtimeUrl, t }: FenceLayerDeps) {
  return function MermaidFenceLayer({
    code,
    streaming,
    children,
    useTheme,
  }: MermaidFenceProps): ReactNode {
    const dark = useTheme((snapshot) => snapshot.active.colorScheme === 'dark')
    const theme = themeFor(dark)
    const themeName: MermaidThemeName = theme.name
    const [showSource, setShowSource] = useState(false)
    const [result, setResult] = useState<RenderResult | undefined>(undefined)
    const targetKey = `${themeName}\u0000${code}`

    useEffect(() => {
      if (streaming || showSource || code.trim() === '') return () => {}
      const cached = renderer.getCached(themeName, code)
      if (cached !== undefined) {
        setResult({ key: targetKey, diagram: cached })
        return () => {}
      }
      let cancelled = false
      setResult((previous) => (previous?.key === targetKey ? previous : undefined))
      renderer.render(themeName, code, runtimeUrl).then(
        (diagram) => {
          if (!cancelled) setResult({ key: targetKey, diagram })
        },
        () => {
          if (!cancelled) setResult({ key: targetKey })
        },
      )
      return () => {
        cancelled = true
      }
    }, [streaming, showSource, code, themeName, targetKey, renderer, runtimeUrl])

    if (streaming) return children
    if (showSource) {
      return (
        <div className="dmp-source">
          <div className="dmp-sourceBar">
            <button
              type="button"
              className="dmp-linkButton"
              onClick={() => {
                setShowSource(false)
              }}
            >
              {t('showDiagram')}
            </button>
          </div>
          {children}
        </div>
      )
    }
    const diagram = result?.key === targetKey ? result.diagram : undefined
    if (diagram === undefined) return children
    return (
      <DiagramCard
        diagram={diagram}
        code={code}
        theme={theme}
        dark={dark}
        t={t}
        onShowSource={() => {
          setShowSource(true)
        }}
      />
    )
  }
}
