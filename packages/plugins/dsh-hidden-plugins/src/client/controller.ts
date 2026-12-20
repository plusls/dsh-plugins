import type { ClientServices, ManagementError } from './context.ts'
import { hiddenBundles, type HiddenBundle } from './view.ts'

/** 最近一次切换留下的提示。 */
export type HiddenNotice =
  | {
      readonly kind: 'failed'
      readonly name: string
      readonly error: ManagementError | undefined
      readonly reason: string | undefined
    }
  | { readonly kind: 'restart'; readonly name: string; readonly restartReason: string | undefined }
  | { readonly kind: 'overridden'; readonly name: string }

/** 标签页的状态。 */
export interface HiddenPluginsState {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly bundles: readonly HiddenBundle[]
  readonly loadError: string | undefined
  readonly busy: readonly string[]
  readonly notice: HiddenNotice | null
}

/** 标签页订阅的状态源。 */
export interface HiddenPluginsStore {
  readonly getSnapshot: () => HiddenPluginsState
  readonly subscribe: (listener: () => void) => () => void
}

/** 保留原始异常的文字，供界面说明传输失败。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 读取隐藏组合包并执行开关的控制器。 */
export class HiddenPluginsController {
  private state: HiddenPluginsState = {
    status: 'idle',
    bundles: [],
    loadError: undefined,
    busy: [],
    notice: null,
  }
  private readonly listeners = new Set<() => void>()
  private generation = 0
  private disposed = false
  readonly store: HiddenPluginsStore = {
    getSnapshot: () => this.state,
    subscribe: (listener) => {
      this.listeners.add(listener)
      return () => {
        this.listeners.delete(listener)
      }
    },
  }

  /**
   * @param services - 提供 pluginManager Remote 的服务集合。
   */
  constructor(private readonly services: Pick<ClientServices, 'remote'>) {}

  /** 第一次进入标签页时读取清单。 */
  ensure(): void {
    if (this.state.status === 'idle') void this.load()
  }

  /** 读取出错后重试。 */
  retry(): void {
    void this.load()
  }

  /** Host 报告插件集合变化或连接重建时刷新；从未打开过的标签页不读取。 */
  changed(): void {
    if (this.state.status !== 'idle') void this.load()
  }

  /**
   * 切换一个组合包的层选择。
   * @param name - 组合包名。
   * @param enabled - 要切换到的状态。
   */
  setEnabled(name: string, enabled: boolean): void {
    if (!this.state.busy.includes(name)) void this.change(name, enabled)
  }

  /** 停止发布并丢弃迟到的结果。 */
  dispose(): void {
    this.disposed = true
    this.listeners.clear()
  }

  private publish(next: HiddenPluginsState): void {
    if (this.disposed) return
    this.state = next
    this.listeners.forEach((listener) => {
      listener()
    })
  }

  private async load(): Promise<void> {
    const generation = ++this.generation
    if (this.state.status !== 'ready') this.publish({ ...this.state, status: 'loading' })
    try {
      const answer = await this.services.remote.pluginManager.listBundles({})
      if (this.disposed || generation !== this.generation) return
      if (!answer.ok) {
        this.publish({ ...this.state, status: 'error', loadError: answer.error.message })
        return
      }
      this.publish({
        ...this.state,
        status: 'ready',
        bundles: hiddenBundles(answer.value),
        loadError: undefined,
      })
    } catch (error) {
      if (this.disposed || generation !== this.generation) return
      this.publish({ ...this.state, status: 'error', loadError: messageOf(error) })
    }
  }

  private failure(name: string, error?: ManagementError, reason?: string): HiddenNotice {
    return { kind: 'failed', name, error, reason }
  }

  private async change(name: string, enabled: boolean): Promise<void> {
    this.publish({
      ...this.state,
      notice: null,
      busy: [...this.state.busy, name],
    })
    try {
      const answer = await this.services.remote.pluginManager.setBundleEnabled(name, enabled)
      if (this.disposed) return
      let notice: HiddenNotice | undefined
      if (!answer.ok) {
        notice = this.failure(name, undefined, answer.error.message)
      } else {
        const result = answer.value
        if (result.application === 'restart-required')
          notice = { kind: 'restart', name, restartReason: result.restartReason }
        else if (result.application === 'overridden') notice = { kind: 'overridden', name }
        else if (result.application === 'failed' || result.application === 'cancelled')
          notice = this.failure(name, result.error)
      }
      // 同时在切换多个组合包时，成功的结果不能清掉另一个请求刚发布的失败或重启提示。
      if (notice !== undefined) this.publish({ ...this.state, notice })
      await this.load()
    } catch (error) {
      if (!this.disposed)
        this.publish({ ...this.state, notice: this.failure(name, undefined, messageOf(error)) })
    } finally {
      if (!this.disposed) {
        this.publish({ ...this.state, busy: this.state.busy.filter((item) => item !== name) })
      }
    }
  }
}
