/**
 * 浏览器端：在插件详情页里为审查请求选择 provider、model 与推理强度。
 * 只注册 Plugins 页的 `plugins.bundle.config`，不拦截任何模型请求；改写发生在 Host 半。
 */

import type { Context } from '@deepseek-ai/cordis'
import { catalogCall, type ClientServices } from './context.ts'
import { en, zh, type ModelFormLocaleKey } from './locales.ts'
import {
  ModelForm,
  type CatalogSnapshot,
  type ModelFormFace,
  type StoredConfig,
} from './ModelForm.tsx'

export type { CatalogSnapshot, ModelFormFace, StoredConfig } from './ModelForm.tsx'
export type { ModelFormLocaleKey } from './locales.ts'

/** 插件在浏览器模块表里的注册 id，也是 bundle 配置 slot 的键。 */
const PACKAGE_NAME = '@plusls/dsh-auto-review-model'
/** 配置命名空间，等于 patch 里的行 id。 */
const NAMESPACE = 'dsh-auto-review-model'
/** 表单文案的命名空间。 */
const LOCALE_NS = 'dsh-auto-review-model'

/** 浏览器插件依赖的服务。 */
export const inject = ['slots', 'locale', 'remote', 'remote.models', 'configForms']

// 运行时这些服务由 DSH 的浏览器插件提供；本包按最小面自己声明，不把它们列为依赖。
declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly slots: ClientServices['slots']
    readonly locale: ClientServices['locale']
    readonly remote: ClientServices['remote']
    readonly configForms: ClientServices['configForms']
  }

  interface Events {
    /** 连接重建后模型目录需要重读。 */
    'connection/reset': () => void
  }
}

/**
 * 维护当前可路由的模型目录。目录随 adapter、凭据与端点变化，每次变化都重新读。
 * 每次读取带一个代次编号：先发后到的响应会被丢弃，避免用旧列表覆盖新列表。
 * @param services - 浏览器端服务。
 * @param ctx - 插件上下文，用来挂清理函数。
 * @returns 读取、订阅与重试目录的接口。
 */
function createCatalog(services: ClientServices, ctx: Context): ModelFormFace['catalog'] {
  let snapshot: CatalogSnapshot = { status: 'loading', groups: [] }
  let generation = 0
  const listeners = new Set<() => void>()
  const publish = (next: CatalogSnapshot): void => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  const call = catalogCall(services.remote)
  const load = async (): Promise<void> => {
    const current = ++generation
    if (call === undefined) {
      publish({ status: 'unsupported', groups: [] })
      return
    }
    publish({ status: 'loading', groups: snapshot.groups })
    try {
      const response = await call()
      if (current !== generation) return
      publish(
        response.ok
          ? { status: 'ready', groups: response.value.groups }
          : { status: 'error', groups: [] },
      )
    } catch {
      if (current !== generation) return
      publish({ status: 'error', groups: [] })
    }
  }
  void load()
  for (const event of ['llm/adapters-updated', 'llm/models-updated']) {
    ctx.effect(
      () =>
        services.remote.$on(event, () => {
          void load()
        }),
      `dsh-auto-review-model: ${event}`,
    )
  }
  ctx.effect(
    () =>
      ctx.on('connection/reset', () => {
        void load()
      }),
    'dsh-auto-review-model: connection reset',
  )
  ctx.effect(
    () => () => {
      listeners.clear()
    },
    'dsh-auto-review-model: catalog listeners',
  )
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    reload: () => {
      void load()
    },
  }
}

/**
 * 注册插件详情页的配置区，并登记表单文案。
 * @param ctx - 浏览器插件上下文。
 */
export function apply(ctx: Context): void {
  const services: ClientServices = {
    slots: ctx.slots,
    locale: ctx.locale,
    remote: ctx.remote,
    configForms: ctx.configForms,
  }
  ctx.effect(
    () => services.locale.register(LOCALE_NS, 'zh', { ...zh }),
    'dsh-auto-review-model: zh dictionary',
  )
  ctx.effect(
    () => services.locale.register(LOCALE_NS, 'en', { ...en }),
    'dsh-auto-review-model: en dictionary',
  )
  const translate = services.locale.bind(LOCALE_NS)
  const face: ModelFormFace = {
    form: services.configForms.get<StoredConfig>(NAMESPACE),
    catalog: createCatalog(services, ctx),
    t: (key: keyof ModelFormLocaleKey) => translate(key),
  }
  ctx.effect(
    () =>
      services.configForms.whileServed([NAMESPACE], () =>
        services.slots.inject('plugins.bundle.config', () =>
          services.slots.register(
            {
              name: 'plugins.bundle.config',
              key: PACKAGE_NAME,
              locale: LOCALE_NS,
              inject: () => face,
            },
            ModelForm,
          ),
        ),
      ),
    'dsh-auto-review-model: configuration page',
  )
}
