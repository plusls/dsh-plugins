/** 浏览器端按结构声明的服务与远端记录；运行时对象由 DSH 模块加载器提供，避免把 DSH Client 包列为依赖。 */

/** 与 @deepseek-ai/dsh-package-manifest 的 LocalizedText 相同：字面文本或按语言索引的翻译。 */
export type LocalizedText = string | { readonly en: string; readonly [locale: string]: string }

/** Host 读取并校验后的组合包展示信息。 */
export interface BundleMeta {
  readonly title?: LocalizedText
  readonly description?: LocalizedText
  readonly icon?: string
  readonly error?: string
}

/** 管理错误中列出的不兼容插件。 */
export interface IncompatiblePlugin {
  readonly name: string
  readonly version: string
}

/** Host 返回的管理错误；这里只保留界面展示需要的字段。 */
export interface ManagementError {
  readonly code: string
  readonly diagnostic?: string
  readonly incompatible?: readonly IncompatiblePlugin[]
  readonly platforms?: readonly string[]
}

/** pluginManager.listBundles 中界面会用到的记录。 */
export interface RemoteBundle {
  readonly name: string
  readonly official: boolean
  readonly availability: 'installation' | 'profile' | 'missing'
  readonly version?: string
  readonly meta?: BundleMeta
  readonly description?: string
  readonly listedByDefault?: boolean
  readonly enabled: boolean
  readonly installed: boolean
  readonly optional: boolean
  readonly removable: boolean
  readonly readOnlyReason?: string
  readonly error?: ManagementError
}

/** setBundleEnabled 的结果。 */
export interface RemoteChangeResult {
  readonly application: 'applied' | 'restart-required' | 'overridden' | 'failed' | 'cancelled'
  readonly restartReason?: string
  readonly error?: ManagementError
}

/** Remote 调用的答案包装。 */
export type RemoteAnswer<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

/** 浏览器端实际用到的服务。 */
export interface ClientServices {
  readonly slots: {
    inject: (name: string, factory: () => () => void) => () => void
    register: (options: Record<string, unknown>, component: unknown) => () => void
  }
  readonly locale: {
    register: (
      ns: string,
      dictionaries: Readonly<Record<string, Readonly<Record<string, string>>>>,
    ) => () => void
    bind: (ns: string) => (key: string, params?: Readonly<Record<string, string>>) => string
    resolveText: (text: LocalizedText) => string
  }
  readonly remote: {
    readonly pluginManager: {
      // Host 把 options 声明为可选，但 Client Remote 网关按参数个数校验，必须传一个对象。
      listBundles: (
        options: Readonly<Record<string, never>>,
      ) => Promise<RemoteAnswer<readonly RemoteBundle[]>>
      setBundleEnabled: (
        name: string,
        enabled: boolean,
      ) => Promise<RemoteAnswer<RemoteChangeResult>>
    }
    $on: (event: string, listener: () => void) => () => void
  }
}
