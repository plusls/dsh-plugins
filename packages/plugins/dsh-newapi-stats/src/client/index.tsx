/** Client 半：在会话输入框下方的统计栏注册 New API pill。 */

import type { Context } from '@deepseek-ai/cordis'
import type { ComponentType } from 'react'
import { en as configEn, zh as configZh } from './config-locales.ts'
import { ConfigPage, type ConfigFace, type StoredConfig } from './ConfigPage.tsx'
import type { ConfigForm } from './config-form.ts'
import { NewApiPill } from './Pill.tsx'
import { store } from './store.ts'
import { STYLES } from './styles.ts'
import { uiEn, uiZh, type UiTranslate } from './ui-locales.ts'

/** 注册槽位和配置页需要的 Client 服务。 */
export const inject = ['slots', 'configForms', 'locale']

const PACKAGE_NAME = '@plusls/dsh-newapi-stats'
const NAMESPACE = 'newapi-stats'
const LOCALE_NS = 'dsh-newapi-stats'

interface SlotsFace {
  inject: (name: string, factory: () => () => void) => () => void
  register: <P extends object>(
    options: Record<string, unknown>,
    component: ComponentType<P>,
  ) => () => void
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
    element.dataset.newapiStats = ''
    element.textContent = STYLES
    globalThis.document.head.append(element)
    return () => {
      element.remove()
    }
  }, 'newapi-stats: styles')
  ctx.effect(() => store.start(), 'newapi-stats: snapshot polling')
  ctx.effect(
    () =>
      ctx.slots.inject('conversation.composer.dock', () =>
        ctx.slots.register(
          {
            name: 'conversation.composer.dock',
            id: 'newapi-stats',
            order: 4,
            locale: LOCALE_NS,
            inject: () => ({ t }),
          },
          NewApiPill,
        ),
      ),
    'newapi-stats: composer pill',
  )
  const form = ctx.configForms.get<StoredConfig>(NAMESPACE)
  ctx.effect(
    () => ctx.locale.register(LOCALE_NS, 'zh', { ...configZh, ...uiZh }),
    'newapi-stats: zh dictionary',
  )
  ctx.effect(
    () => ctx.locale.register(LOCALE_NS, 'en', { ...configEn, ...uiEn }),
    'newapi-stats: en dictionary',
  )
  const translate = ctx.locale.bind(LOCALE_NS)
  const t: UiTranslate = (key, params) => translate(key, params)
  const face: ConfigFace = {
    form,
    t: (key, params) => translate(key, params),
  }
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
    'newapi-stats: configuration page',
  )
}
