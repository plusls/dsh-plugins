/** 配置页使用的 DSH Client 配置表单结构契约，对应 @deepseek-ai/dsh-client-ui-settings/client 的 ConfigForm。 */

export interface ConfigFormSnapshot<T> {
  readonly status: 'loading' | 'ready' | 'unavailable'
  readonly value: T | undefined
  readonly revision: number | undefined
  readonly writable: boolean
}

export interface ConfigPathOp {
  readonly op: 'set' | 'unset'
  readonly path: readonly string[]
  /** 配置值的自由 payload，由 Host 配置 schema 校验，客户端原样传递。 */
  readonly value?: unknown
}

export interface ConfigForm<T> {
  getSnapshot: () => ConfigFormSnapshot<T>
  subscribe: (listener: () => void) => () => void
  mutate: (ops: readonly ConfigPathOp[], expectedRevision?: number) => Promise<boolean>
}
