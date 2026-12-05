import type { CatalogGroup } from './model-options.ts'

// 浏览器端用到的服务只在这里按结构声明，避免把 DSH 的 Client 包列为依赖，
// 也避免依赖发布包里可能缺失的远端类型。运行时对象由模块加载器提供。

/** 一个配置命名空间的同步快照。 */
export interface ConfigFormSnapshot<T> {
  readonly status: 'loading' | 'ready' | 'unavailable'
  readonly value: T | undefined
  readonly revision: number | undefined
  readonly writable: boolean
}

/** 一次保存里的单条路径写入。 */
export type ConfigPathOp =
  | { readonly op: 'set'; readonly path: readonly string[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: readonly string[] }

/** 某个插件配置命名空间的表单句柄。 */
export interface ConfigForm<T> {
  getSnapshot(): ConfigFormSnapshot<T>
  subscribe(listener: () => void): () => void
  mutate(ops: readonly ConfigPathOp[], expectedRevision?: number): Promise<boolean>
}

/** 模型目录的远端结果。两代端点的返回形状相同。 */
export type CatalogResponse =
  | { readonly ok: true; readonly value: { readonly groups: readonly CatalogGroup[] } }
  | { readonly ok: false }

/**
 * 读一次模型目录。`models.catalog` 是较新端点；发布版 alpha.3 只有 `session.modelCatalog`。
 * 两者返回同一结构，按可用性取第一个。
 */
export function catalogCall(remote: ClientServices['remote']): (() => Promise<CatalogResponse>) | undefined {
  const models = remote.models
  if (models !== undefined && typeof models.catalog === 'function') return () => models.catalog()
  const session = remote.session
  if (session !== undefined && typeof session.modelCatalog === 'function') return () => session.modelCatalog()
  return undefined
}

/** 浏览器插件实际使用的服务。 */
export interface ClientServices {
  readonly slots: {
    inject(name: string, factory: () => () => void): () => void
    register(options: Record<string, unknown>, component: unknown): () => void
  }
  readonly locale: {
    bind(ns: string): (key: string) => string
    register(ns: string, locale: string, dict: Record<string, string>): () => void
  }
  readonly remote: {
    readonly models?: { catalog(): Promise<CatalogResponse> }
    readonly session?: { modelCatalog(): Promise<CatalogResponse> }
    $on(event: string, listener: () => void): () => void
  }
  readonly configForms: {
    get<T>(ns: string): ConfigForm<T>
    whileServed(ns: readonly string[], factory: () => () => void): () => void
  }
}