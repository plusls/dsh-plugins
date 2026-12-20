import { HIDDEN_BUNDLES } from '@deepseek-ai/dsh-official-bundles'
import type { BundleMeta, ManagementError, RemoteBundle } from './context.ts'

/** 界面展示的隐藏组合包。 */
export interface HiddenBundle {
  readonly name: string
  readonly version: string | undefined
  readonly meta: BundleMeta | undefined
  readonly description: string | undefined
  readonly enabled: boolean
  readonly readOnlyReason: string | undefined
  readonly error: ManagementError | undefined
}

/**
 * 从 Host 的完整清单里取出本标签页展示的隐藏组合包：
 * 声明 listedByDefault: false 的组合包，以及 HIDDEN_BUNDLES 中 optional 的组合包。
 * Host 会在平台不支持时把 listedByDefault 强制写成 false，因此对前一类排除这个错误；
 * HIDDEN_BUNDLES 里的核心 app bundle 不是 optional，不会进入列表。
 * @param bundles - pluginManager.listBundles 返回的完整清单。
 * @returns 要展示的组合包，按包名排序。
 */
export function hiddenBundles(bundles: readonly RemoteBundle[]): HiddenBundle[] {
  return bundles
    .filter(
      (bundle) =>
        (bundle.optional && HIDDEN_BUNDLES.has(bundle.name)) ||
        (bundle.listedByDefault === false && bundle.error?.code !== 'unsupported-platform'),
    )
    .map((bundle) => ({
      name: bundle.name,
      version: bundle.version,
      meta: bundle.meta,
      description: bundle.description,
      enabled: bundle.enabled,
      readOnlyReason: bundle.readOnlyReason,
      error: bundle.error,
    }))
    .toSorted((a, b) => a.name.localeCompare(b.name))
}

/**
 * 开关是否可操作：清单未成功读取、忙碌、Host 拒绝更改或关闭状态下已有错误时锁定；开启状态的故障项仍允许关闭。
 * @param bundle - 要切换的组合包。
 * @param busy - 这个组合包是否正在应用更改。
 * @param listReady - 当前清单是否来自一次成功读取。
 * @returns 是否允许切换。
 */
export function canToggle(bundle: HiddenBundle, busy: boolean, listReady: boolean): boolean {
  if (!listReady || busy || bundle.readOnlyReason !== undefined) return false
  return bundle.enabled || bundle.error === undefined
}
