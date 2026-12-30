import type { Context } from '@deepseek-ai/cordis'
import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { UiSession } from '@deepseek-ai/dsh-client-ui-session/client'
import type { KeyedHooksSources, Translate } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { path, thresholdSchema } from '../shared.ts'
import { createMeter, type MeterSession, type ReadThreshold } from './meter.ts'

interface BarProps {
  // 原生输入框未覆盖这两个标准属性，其他插件可能已经提供了自己的实现。
  t?: Translate
  keyedHooks?: KeyedHooksSources
  [key: string]: unknown
}

interface BarEntry {
  // 插槽允许不声明子插槽、文案或注入函数。只处理三者齐全的原生输入框。
  children?: Readonly<Record<string, unknown>>
  locale?: string
  inject?: (sessionId: SessionId | undefined) => BarProps
}

type BarSession = MeterSession & Pick<SessionFace, 'projections'>

interface ModelDirectoryState {
  // 没有目录默认模型时由 DSH 明确返回 null。
  current: { provider: string; model: string } | null
}

interface ModelDirectories {
  directoryFor: (id: SessionId) => { store: ObservableSnapshot<ModelDirectoryState> }
  catalogState: ObservableSnapshot<unknown>
}

type MeterClient = Pick<Context, 'effect'> & {
  locale: Pick<LocaleRuntime, 'bind' | 'register' | 'getSnapshot' | 'subscribe'>
  // 关闭会话时有可能已经释放绑定，仍由原生输入框处理。
  sessions: { binding: (id: SessionId) => { session: BarSession } | undefined }
  modelDirectories: ModelDirectories
  uiSession: Pick<UiSession, 'provide'>
  slots: {
    entries: (key: 'conversation.composer.bar') => readonly BarEntry[]
    inject: (key: typeof dock, install: () => () => void) => void
  }
}

export const inject = ['slots', 'uiSession', 'sessions', 'locale', 'modelDirectories']
const namespace = 'compaction-meter'
const dock = 'conversation.composer.dock'

function readThreshold(sessionId: SessionId): ReadThreshold {
  return async ({ provider, model }, signal) => {
    const params = new URLSearchParams({ sessionId, provider, model })
    // 相对路径兼容部署在子目录下的 Web 壳。
    const response = await fetch(path.slice(1) + '?' + params, { signal, cache: 'no-store' })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    return thresholdSchema.parse(await response.json())
  }
}

export function install(
  ctx: Pick<MeterClient, 'sessions' | 'uiSession' | 'locale' | 'modelDirectories'>,
  entry: BarEntry,
  read: (id: SessionId) => ReadThreshold,
) {
  // 只包装拥有 dock 的原生输入框，保留组件身份、子插槽授权和编辑器的 React 状态。
  const original = entry.inject
  if (!original || !entry.locale) return () => {}
  let active = true
  const translate = ctx.locale.bind(entry.locale)
  const progress = ctx.locale.bind(namespace)
  // 切换语言会重建注入属性，同一个会话沿用原来的订阅和读数。
  const meters = new WeakMap<BarSession, ReturnType<typeof createMeter>>()
  const injectBar = (sessionId: SessionId | undefined) => {
    const props = original(sessionId)
    if (!active) return props
    // 不抢占已有的投影覆盖，避免两个插件同时改写同一读数。
    if (sessionId === undefined || props.keyedHooks?.projection || props.useProjection) return props
    const binding = ctx.sessions.binding(sessionId)
    if (!binding) return props
    const session = binding.session
    const directory = ctx.modelDirectories.directoryFor(sessionId)
    let meter = meters.get(session)
    if (!meter) {
      const pressure = session.projections.faceOf('contextPressure')
      const selection = directory.store
      const preset = session.projections.faceOf('agentPreset')
      meter = createMeter(
        {
          pressure,
          selection,
          preset,
          refresh: ctx.modelDirectories.catalogState,
          session,
        },
        read(sessionId),
      )
      meters.set(session, meter)
    }
    const originalText = props.t ?? translate
    const t: Translate = (key, params) =>
      meter.active() && (key === 'context.aria' || key === 'context.used')
        ? progress(key, params)
        : originalText(key, params)
    return {
      ...props,
      t,
      // renderer 把 keyedHooks.projection 绑定成此组件的 useProjection。其他组件仍使用原始数据源。
      keyedHooks: {
        ...props.keyedHooks,
        projection: (key: string) =>
          key === 'contextPressure' ? meter : session.projections.faceOf(key),
      },
    }
  }
  entry.inject = injectBar
  // renderer 按会话绑定缓存 inject 结果。插件启停时刷新绑定，使已经打开的输入框同步切换。
  const refresh = () => ctx.uiSession.provide({ resolve: () => ({}) })
  let release: () => void
  try {
    release = refresh()
  } catch (error) {
    entry.inject = original
    throw error
  }
  // InputBar 依赖 t 的引用变化切换语言。只在切换语言时更新注入结果，忽略其他插件注册词典的通知。
  let language = ctx.locale.getSnapshot().active
  const unsubscribe = ctx.locale.subscribe(() => {
    const next = ctx.locale.getSnapshot().active
    if (next === language) return
    language = next
    release()
    release = refresh()
  })
  return () => {
    active = false
    unsubscribe()
    if (entry.inject === injectBar) entry.inject = original
    release()
  }
}

export function apply(ctx: MeterClient): void {
  ctx.effect(
    () =>
      ctx.locale.register(namespace, 'zh', {
        'context.aria': '校正上下文用量 {percent}',
        'context.used': '校正上下文用量',
      }),
    'compaction-meter: zh',
  )
  ctx.effect(
    () =>
      ctx.locale.register(namespace, 'en', {
        'context.aria': 'Corrected context usage {percent}',
        'context.used': 'Corrected context usage',
      }),
    'compaction-meter: en',
  )
  ctx.slots.inject(dock, () => {
    const bar = ctx.slots.entries('conversation.composer.bar').find((e) => e.children?.[dock])
    return bar ? install(ctx, bar, readThreshold) : () => {}
  })
}
