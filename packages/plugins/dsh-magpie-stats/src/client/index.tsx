/** Client 半：在会话输入框下方的统计栏注册 Magpie pill。 */

import type { Context } from '@deepseek-ai/cordis'
import { en as configEn, zh as configZh } from './config-locales.ts'
import { ConfigPage, type ConfigFace, type StoredConfig } from './ConfigPage.tsx'
import type { ConfigForm } from './config-form.ts'
import { MagpiePill } from './Pill.tsx'
import { store } from './store.ts'
import { STYLES } from './styles.ts'
import { uiEn, uiZh, type UiTranslate } from './ui-locales.ts'

/** 注册槽位和配置页需要的 Client 服务。 */
export const inject = ['slots', 'configForms', 'locale']

const PACKAGE_NAME = '@plusls/dsh-magpie-stats'
const NAMESPACE = 'magpie-stats'
const LOCALE_NS = 'dsh-magpie-stats'

interface SlotsFace {
  inject: (name: string, factory: () => () => void) => () => void
  register: (options: Record<string, unknown>, component: unknown) => () => void
}

interface ConfigFormsFace {
  get: <T>(ns: string) => ConfigForm<T>
  whileServed: (namespaces: readonly string[], factory: () => () => void) => () => void
}

interface LocaleFace {
  register: (ns: string, locale: string, dictionary: Record<string, string>) => () => void
  bind: (ns: string) => (key: string, params?: Record<string, unknown>) => string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly slots: SlotsFace
    readonly configForms: ConfigFormsFace
    readonly locale: LocaleFace
  }
}

export function apply(ctx: Context): void {
  // 样式按插件注入一次：composer dock 是会话级槽位，逐会话渲染会重复插入同样的 style。
  ctx.effect(() => {
    const element = globalThis.document.createElement('style')
    element.dataset.magpieStats = ''
    element.textContent = STYLES
    globalThis.document.head.append(element)
    return () => {
      element.remove()
    }
  }, 'magpie-stats: styles')
  ctx.effect(() => store.start(), 'magpie-stats: snapshot polling')
  ctx.effect(
    () =>
      ctx.slots.inject('conversation.composer.dock', () =>
        ctx.slots.register(
          {
            name: 'conversation.composer.dock',
            id: 'magpie-stats',
            order: 3,
            locale: LOCALE_NS,
            inject: () => ({ t }),
          },
          MagpiePill,
        ),
      ),
    'magpie-stats: composer pill',
  )
  const form = ctx.configForms.get<StoredConfig>(NAMESPACE)
  ctx.effect(
    () => ctx.locale.register(LOCALE_NS, 'zh', { ...configZh, ...uiZh }),
    'magpie-stats: zh dictionary',
  )
  ctx.effect(
    () => ctx.locale.register(LOCALE_NS, 'en', { ...configEn, ...uiEn }),
    'magpie-stats: en dictionary',
  )
  const translate = ctx.locale.bind(LOCALE_NS)
  const t: UiTranslate = (key, params) => translate(key, params)
  const face: ConfigFace = { form, t: (key) => translate(key) }
  ctx.effect(
    () =>
      ctx.configForms.whileServed([NAMESPACE], () =>
        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register(
            {
              name: 'plugins.bundle.config',
              key: PACKAGE_NAME,
              locale: LOCALE_NS,
              inject: () => face,
            },
            ConfigPage,
          ),
        ),
      ),
    'magpie-stats: configuration page',
  )
}
