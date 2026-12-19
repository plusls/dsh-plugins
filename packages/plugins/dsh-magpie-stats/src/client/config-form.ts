/** 配置页使用的客户端配置表单最小接口。 */

export interface ConfigFormSnapshot<T> {
  readonly status: 'loading' | 'ready' | 'unavailable'
  readonly value: T | undefined
  readonly revision: number | undefined
  readonly writable: boolean
}

export interface ConfigPathOp {
  readonly op: 'set' | 'unset'
  readonly path: readonly string[]
  readonly value?: unknown
}

export interface ConfigForm<T> {
  getSnapshot: () => ConfigFormSnapshot<T>
  subscribe: (listener: () => void) => () => void
  mutate: (ops: readonly ConfigPathOp[], expectedRevision?: number) => Promise<boolean>
}
