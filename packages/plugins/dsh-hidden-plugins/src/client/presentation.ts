import type { HiddenNotice } from './controller.ts'
import type { ManagementError } from './context.ts'
import type { HiddenLocaleKey } from './locales.ts'

/** 文案翻译函数。 */
export type HiddenTranslate = (
  key: HiddenLocaleKey,
  params?: Readonly<Record<string, string>>,
) => string

const ERROR_KEYS: Readonly<Record<string, HiddenLocaleKey>> = {
  'unknown-plugin': 'errorUnknownPlugin',
  'invalid-spec': 'errorInvalidSpec',
  'already-installed': 'errorAlreadyInstalled',
  'ambiguous-install': 'errorAmbiguousInstall',
  'not-bundle': 'errorNotBundle',
  'not-removable': 'errorNotRemovable',
  'stop-profile': 'errorStopProfile',
  'bundle-in-use': 'errorBundleInUse',
  'stale-approval': 'errorStaleApproval',
  'unexpected-package': 'errorUnexpectedPackage',
  'operation-error': 'errorOperationError',
}

const RESTART_KEYS: Readonly<Record<string, HiddenLocaleKey>> = {
  'no-hmr': 'restartReasonNoHmr',
  'package-moved': 'restartReasonPackageMoved',
  'host-module': 'restartReasonHostModule',
  'unmanaged-plugin': 'restartReasonUnmanagedPlugin',
  'module-comparison': 'restartReasonModuleComparison',
}

const PLATFORM_KEYS: Readonly<Record<string, HiddenLocaleKey>> = {
  darwin: 'platformDarwin',
  win32: 'platformWin32',
  linux: 'platformLinux',
  wsl: 'platformWsl',
}

/** 把 Host 的 Node 平台 id 转成人读的本地化列表。 */
function platformText(platforms: readonly string[], t: HiddenTranslate): string {
  return platforms
    .map((platform) => {
      const key = PLATFORM_KEYS[platform]
      return key === undefined ? platform : t(key)
    })
    .join(t('listSeparator'))
}

/** Host 的管理错误转成界面文案；已知 code 用专用句子，其余保留诊断或 code。 */
export function errorText(error: ManagementError, t: HiddenTranslate): string {
  switch (error.code) {
    case 'management-required':
      return t('managementRequired')
    case 'unaddressable':
      return t('unaddressable')
    case 'unsupported-platform': {
      const platforms = error.platforms ?? []
      return platforms.length === 0
        ? t('unsupportedPlatform')
        : t('unsupportedPlatformList', { platforms: platformText(platforms, t) })
    }
    case 'incompatible-version': {
      const incompatible = error.incompatible ?? []
      if (incompatible.length === 0) return t('incompatible')
      return t('incompatibleList', {
        plugins: incompatible
          .map((plugin) => `${plugin.name}@${plugin.version}`)
          .join(t('listSeparator')),
      })
    }
    default: {
      if (error.diagnostic !== undefined && error.diagnostic !== '')
        return t('problemDetail', { reason: error.diagnostic })
      const key = ERROR_KEYS[error.code]
      return key === undefined ? t('problemDetail', { reason: error.code }) : t(key)
    }
  }
}

/** Host 拒绝更改的原因转成界面文案。 */
export function readOnlyText(reason: string, t: HiddenTranslate): string {
  switch (reason) {
    case 'management-required':
      return t('managementRequired')
    case 'unaddressable':
      return t('unaddressable')
    default:
      return t('problemDetail', { reason })
  }
}

/** 最近一次切换的提示文字。 */
export function noticeText(notice: HiddenNotice, t: HiddenTranslate): string {
  switch (notice.kind) {
    case 'failed': {
      const reason = notice.error === undefined ? notice.reason : errorText(notice.error, t)
      return reason === undefined
        ? t('changeFailed', { name: notice.name })
        : t('changeFailedReason', { name: notice.name, reason })
    }
    case 'restart': {
      const key =
        notice.restartReason === undefined ? undefined : RESTART_KEYS[notice.restartReason]
      return key === undefined
        ? t('restartNotice', { name: notice.name })
        : t('restartNoticeReason', { name: notice.name, reason: t(key) })
    }
    case 'overridden':
      return t('overriddenNotice', { name: notice.name })
    default:
      throw new Error('unknown notice kind')
  }
}
