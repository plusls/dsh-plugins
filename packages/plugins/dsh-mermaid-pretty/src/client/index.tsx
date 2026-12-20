/** Mermaid 图表插件的浏览器入口：注册 fence 渲染层。 */

import type { Context } from '@deepseek-ai/cordis'
import { RUNTIME_REQUEST_PATH } from '../shared.ts'
import { createMermaidRenderer } from './mermaid.ts'
import { createMermaidFenceLayer } from './MermaidFenceLayer.tsx'
import { STYLES } from './styles.ts'
import { en, zh, LOCALE_NS, type Translate } from './locales.ts'

/** 需要插槽、本地化和主题服务（useTheme 标准 prop）。 */
export const inject = ['slots', 'locale', 'theme']

interface SlotsFace {
  inject: (name: string, factory: () => () => void) => () => void
  register: (options: Record<string, unknown>, component: unknown) => () => void
}

interface LocaleFace {
  register: (ns: string, locale: string, dictionary: Record<string, string>) => () => void
  bind: (ns: string) => (key: string) => string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly slots: SlotsFace
    readonly locale: LocaleFace
  }
}

/** 注册插件样式和 fence 层。 */
export function apply(ctx: Context): void {
  ctx.effect(() => {
    const element = document.createElement('style')
    element.dataset.mermaidPretty = ''
    element.textContent = STYLES
    document.head.append(element)
    return () => {
      element.remove()
    }
  }, 'mermaid-pretty: styles')

  ctx.effect(() => ctx.locale.register(LOCALE_NS, 'zh', { ...zh }), 'mermaid-pretty: zh dictionary')
  ctx.effect(() => ctx.locale.register(LOCALE_NS, 'en', { ...en }), 'mermaid-pretty: en dictionary')
  const bound = ctx.locale.bind(LOCALE_NS)
  const t: Translate = (key) => bound(key)

  const renderer = createMermaidRenderer()
  const runtimeUrl = new URL(RUNTIME_REQUEST_PATH, document.baseURI).href
  const MermaidFenceLayer = createMermaidFenceLayer({ renderer, runtimeUrl, t })
  ctx.effect(
    () =>
      ctx.slots.inject('conversation.chat.markdown.fence', () =>
        ctx.slots.register(
          {
            name: 'conversation.chat.markdown.fence',
            key: 'mermaid',
            id: 'mermaid-pretty',
          },
          MermaidFenceLayer,
        ),
      ),
    'mermaid-pretty: fence layer',
  )
}
