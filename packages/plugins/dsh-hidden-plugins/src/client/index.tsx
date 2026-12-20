/**
 * hidden-plugins 的浏览器半：在插件页新增“隐藏插件”标签页，直接读取 Host 的完整组合包清单并切换层选择。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ClientServices } from './context.ts'
import { HiddenPluginsController } from './controller.ts'
import { HiddenTab, type HiddenPluginsFace } from './HiddenTab.tsx'
import { en, zh, type HiddenLocaleKey } from './locales.ts'

/** 浏览器插件依赖的服务。 */
export const inject = ['slots', 'locale', 'remote', 'remote.pluginManager']
/** 界面文案命名空间。 */
const NS = 'dsh-hidden-plugins'

/** 插件用到的浏览器服务由 DSH 的浏览器插件提供，本包按最小面自己声明。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly slots: ClientServices['slots']
    readonly locale: ClientServices['locale']
    readonly remote: ClientServices['remote']
  }
  interface Events {
    'connection/reset': () => void
  }
}

/**
 * 注册“隐藏插件”标签页，并在 Host 插件集合变化或连接重建后刷新。
 * @param ctx - 浏览器插件上下文。
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'hidden-plugins: dictionaries')
  const controller = new HiddenPluginsController(ctx)
  ctx.effect(
    () => () => {
      controller.dispose()
    },
    'hidden-plugins: controller',
  )
  ctx.effect(() => {
    const disposers = [
      ctx.remote.$on('plugin-manager/changed', () => {
        controller.changed()
      }),
      ctx.on('connection/reset', () => {
        controller.changed()
      }),
    ]
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'hidden-plugins: host changes')
  const translate = ctx.locale.bind(NS)
  const face: HiddenPluginsFace = {
    store: controller.store,
    ensure: () => {
      controller.ensure()
    },
    retry: () => {
      controller.retry()
    },
    setEnabled: (bundleName, enabled) => {
      controller.setEnabled(bundleName, enabled)
    },
    t: (key: HiddenLocaleKey, params) => translate(key, params),
    resolveText: (text) => ctx.locale.resolveText(text),
  }
  ctx.slots.inject('plugins.tab', () =>
    ctx.slots.register(
      {
        name: 'plugins.tab',
        id: 'hidden-plugins',
        label: () => translate('tab'),
        locale: NS,
        inject: () => face,
      },
      HiddenTab,
    ),
  )
}
