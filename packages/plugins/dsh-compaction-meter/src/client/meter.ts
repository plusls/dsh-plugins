import * as z from 'zod/mini'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ModelSelection } from '@deepseek-ai/dsh-agent/types'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

// faceOf 以字符串索引投影，返回值没有类型。只解析本插件要读取的字段。
const selectionSchema = z.optional(
  z.object({
    // next 为 null 表示还没有记录模型选择。
    next: z.optional(z.nullable(z.object({ provider: z.string(), model: z.string() }))),
    // modelDirectories 在新会话中用 current 提供目录默认模型。
    current: z.optional(z.nullable(z.object({ provider: z.string(), model: z.string() }))),
  }),
)
const presetSchema = z.optional(z.nullable(z.string()))
const pressureSchema = z.looseObject({ contextWindow: z.number() })

export type MeterSession = ObservableSnapshot<Pick<SessionSnapshot, 'running' | 'openState'>>

interface Inputs {
  pressure: ObservableSnapshot<unknown>
  selection: ObservableSnapshot<unknown>
  preset: ObservableSnapshot<unknown>
  refresh: ObservableSnapshot<unknown>
  session: MeterSession
}

export type ReadThreshold = (route: ModelSelection, signal: AbortSignal) => Promise<number | null>

/** 每个输入框只在有读者时订阅，分屏显示同一会话时共用读数。 */
export function createMeter(
  { pressure, selection, preset, refresh, session }: Inputs,
  read: ReadThreshold,
) {
  const listeners = new Set<() => void>()
  // 尚未拿到有效阈值时，直接返回原生快照。
  let threshold: number | null = null
  let replacement: z.infer<typeof pressureSchema> | null = null
  // 请求完成或取消后不再持有控制器。
  let request: AbortController | undefined
  // 会话尚未打开或还没有记录模型选择时没有可查询的目标。
  let route: ModelSelection | null = null
  // null 表示会话没有 preset，undefined 表示投影尚未提供有效值。
  let presetId: string | null | undefined
  let refreshSnapshot = refresh.getSnapshot()
  let retryOnStart = false
  let detach: Array<() => void> = []

  function publish() {
    replacement = null
    if (threshold !== null) {
      const parsed = pressureSchema.safeParse(pressure.getSnapshot())
      if (parsed.success) replacement = { ...parsed.data, contextWindow: threshold }
    }
    for (const notify of listeners) notify()
  }

  function updateRoute() {
    const state = session.getSnapshot()
    const model = selectionSchema.safeParse(selection.getSnapshot())
    const parsedPreset = presetSchema.safeParse(preset.getSnapshot())
    const next =
      state.openState === 'open' && model.success && model.data
        ? (model.data.next ?? model.data.current ?? null)
        : null
    const nextPreset = parsedPreset.success ? parsedPreset.data : undefined
    const refreshChanged = refreshSnapshot !== refresh.getSnapshot()
    // 只读历史最初可能没有 Agent，待它恢复运行再获取所属 preset 的策略。
    const resumed = retryOnStart && state.running && threshold === null
    if (
      !resumed &&
      !refreshChanged &&
      route?.provider === next?.provider &&
      route?.model === next?.model &&
      presetId === nextPreset
    )
      return
    refreshSnapshot = refresh.getSnapshot()
    retryOnStart = !state.running
    route = next
    presetId = nextPreset
    request?.abort()
    request = undefined
    threshold = null
    publish()
    if (!next) return
    const controller = new AbortController()
    request = controller
    void read(next, controller.signal).then(
      (value) => {
        if (controller.signal.aborted) return
        request = undefined
        threshold = value
        publish()
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        request = undefined
        console.warn('compaction-meter: 阈值读取失败，保留模型窗口', error)
      },
    )
  }

  return {
    getSnapshot: () => replacement ?? pressure.getSnapshot(),
    active: () => replacement !== null,
    subscribe(notify: () => void) {
      listeners.add(notify)
      if (listeners.size === 1) {
        detach = [
          pressure.subscribe(publish),
          selection.subscribe(updateRoute),
          preset.subscribe(updateRoute),
          refresh.subscribe(updateRoute),
          session.subscribe(updateRoute),
        ]
        updateRoute()
      }
      return () => {
        listeners.delete(notify)
        if (listeners.size !== 0) return
        for (const dispose of detach) dispose()
        request?.abort()
        request = undefined
        route = null
        presetId = undefined
        refreshSnapshot = refresh.getSnapshot()
        threshold = null
        retryOnStart = false
        replacement = null
      }
    },
  }
}
