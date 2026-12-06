import type { BundleMeta, ManagementError, RemoteBundle } from './context.ts'

/** 界面展示的默认隐藏组合包。 */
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
 * 从 Host 的完整清单里取出默认隐藏的组合包。Host 除了读取 manifest 的 listedByDefault，
 * 还会在平台不支持时强制写 false，返回记录无法区分这两种来源，因此排除这类错误。
 * 核心内置包和仅 Desktop 的包没有这个标记，不在本标签页的范围内。
 * @param bundles - pluginManager.listBundles 返回的完整清单。
 * @returns Host 报告默认隐藏且不受平台限制的组合包，按包名排序。
 */
export function hiddenBundles(bundles: readonly RemoteBundle[]): HiddenBundle[] {
  return bundles
    .filter(bundle => bundle.listedByDefault === false && bundle.error?.code !== 'unsupported-platform')
    .map(bundle => ({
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
