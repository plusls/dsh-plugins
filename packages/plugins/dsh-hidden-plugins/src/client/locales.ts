/** 隐藏插件标签页的界面文案。 */

/** 简体中文字典，同时是文案键的来源。 */
export const zh = {
  tab: '隐藏插件',
  heading: '隐藏的插件',
  intro:
    '这里列出声明为默认隐藏的插件，以及 DSH 在 HIDDEN_BUNDLES 中隐藏的可选插件。默认隐藏的插件开启后会出现在“已安装”列表中；HIDDEN_BUNDLES 中的插件始终只在本标签页显示。',
  loading: '正在读取插件…',
  loadFailed: '无法读取插件列表。',
  loadFailedReason: '无法读取插件列表：{reason}',
  retry: '重试',
  empty: '当前没有隐藏的插件。',
  toggle: '启用 {name}',
  applying: '正在应用 {name} 的更改',
  changeFailed: '无法更改 {name} 的状态',
  changeFailedReason: '无法更改 {name} 的状态：{reason}',
  restartNotice: '{name} 已保存，需要重启 DSH 后生效。',
  restartNoticeReason: '{name} 已保存，需要重启 DSH 后生效。{reason}',
  overriddenNotice: '{name} 已保存，但被更高优先级的配置覆盖，当前未生效。',
  restartReasonNoHmr: '这个 profile 只在启动时应用更改。',
  restartReasonPackageMoved:
    '已安装的插件包解析到了另一个目录，或者更改替换了 DSH 安装自带的包。从其他位置安装前请先卸载。',
  restartReasonHostModule: '更改涉及 DSH 自身已加载的模块。',
  restartReasonUnmanagedPlugin: '更改涉及一个不受插件列表管理的插件。',
  restartReasonModuleComparison: 'DSH 无法将已加载的插件与磁盘上的文件进行比较。',
  managementRequired: '此组合包包含插件管理依赖，不能在当前 profile 中启停',
  unaddressable: '当前 profile 的 patch 无法唯一定位这一项',
  unsupportedPlatform: '此插件不支持当前操作系统',
  unsupportedPlatformList: '此插件仅支持 {platforms}',
  incompatible: '这个插件与当前 DSH 版本不兼容，运行它可能导致崩溃或数据丢失。',
  incompatibleList: '以下插件与当前 DSH 版本不兼容：{plugins}。运行它们可能导致崩溃或数据丢失。',
  problemDetail: '当前不可用：{reason}',
  metadataError: '包元信息错误：{error}',
  listSeparator: '、',
  platformDarwin: 'macOS',
  platformWin32: 'Windows',
  platformLinux: 'Linux',
  platformWsl: 'WSL',
  expandDescription: '展开说明',
  collapseDescription: '收起说明',
  errorUnknownPlugin: '找不到该插件',
  errorInvalidSpec: '请输入有效的包名或地址',
  errorAlreadyInstalled: '这个包已经安装；要安装其他版本，请先卸载它',
  errorAmbiguousInstall: '无法从依赖变更中确定安装了哪一个包',
  errorNotBundle: '这个包没有声明组合包，不能作为插件管理',
  errorNotRemovable: '这个包不属于当前 profile，或者是插件管理所需的组件',
  errorStopProfile: '这个 profile 没有启用 HMR，正在使用的包要停止后用 dsh plugin 卸载',
  errorBundleInUse: '其他配置仍在使用这个组合包的组件，请先停用它们',
  errorStaleApproval: '待允许的安装脚本列表已变化，请重新安装以刷新',
  errorUnexpectedPackage:
    '插件来源安装了与所请求不同的包或版本，已撤销这次安装。请向插件发布者或插件索引维护者报告此问题。',
  errorOperationError: 'Host 报告了一个错误',
}

/** 文案键。 */
export type HiddenLocaleKey = keyof typeof zh

/** English dictionary. */
export const en: Record<HiddenLocaleKey, string> = {
  tab: 'Hidden plugins',
  heading: 'Hidden plugins',
  intro:
    'This list holds plugins declared hidden by default and the optional plugins DSH hides in HIDDEN_BUNDLES. A default-hidden plugin appears under Installed once switched on; HIDDEN_BUNDLES plugins remain visible only on this tab.',
  loading: 'Loading plugins…',
  loadFailed: "Couldn't read the plugin list.",
  loadFailedReason: "Couldn't read the plugin list: {reason}",
  retry: 'Retry',
  empty: 'No hidden plugins right now.',
  toggle: 'Enable {name}',
  applying: 'Applying changes to {name}',
  changeFailed: 'Could not change whether {name} is enabled',
  changeFailedReason: 'Could not change whether {name} is enabled: {reason}',
  restartNotice: '{name} is saved and takes effect after DSH restarts.',
  restartNoticeReason: '{name} is saved and takes effect after DSH restarts. {reason}',
  overriddenNotice:
    '{name} is saved but overridden by a higher-priority layer, so it is not active.',
  restartReasonNoHmr: 'This profile applies changes only at startup.',
  restartReasonPackageMoved:
    'An installed package now resolves to another directory, or the change replaces a package the DSH installation provides. Uninstall a package before installing it from another location.',
  restartReasonHostModule: 'The change reaches modules DSH itself loaded.',
  restartReasonUnmanagedPlugin: 'The change reaches a plugin running outside the plugin list.',
  restartReasonModuleComparison: 'DSH could not compare the loaded plugins with their files.',
  managementRequired:
    'This bundle carries plugin-management dependencies and cannot be changed in this profile.',
  unaddressable: 'The profile patch cannot address this one uniquely.',
  unsupportedPlatform: 'This plugin does not support this operating system.',
  unsupportedPlatformList: 'This plugin only supports {platforms}.',
  incompatible:
    'This plugin is incompatible with the running DSH version; running it may cause crashes or data loss.',
  incompatibleList:
    'These plugins are incompatible with the running DSH version: {plugins}. Running them may cause crashes or data loss.',
  problemDetail: 'Unavailable: {reason}',
  metadataError: 'Package metadata error: {error}',
  listSeparator: ', ',
  platformDarwin: 'macOS',
  platformWin32: 'Windows',
  platformLinux: 'Linux',
  platformWsl: 'WSL',
  expandDescription: 'Show description',
  collapseDescription: 'Hide description',
  errorUnknownPlugin: 'No such plugin.',
  errorInvalidSpec: 'Enter a valid package name or address.',
  errorAlreadyInstalled:
    'This package is already installed; uninstall it before installing another version.',
  errorAmbiguousInstall: 'Which package was installed cannot be told from the dependency change.',
  errorNotBundle: 'This package declares no bundle, so it cannot be managed as a plugin.',
  errorNotRemovable: 'This package is not owned by the profile, or plugin management needs it.',
  errorStopProfile:
    'This profile runs without HMR; stop it and uninstall the package with dsh plugin.',
  errorBundleInUse:
    "Other configuration still uses this bundle's components; switch them off first.",
  errorStaleApproval: 'The pending script approvals changed; install again to refresh them.',
  errorUnexpectedPackage:
    "The plugin source installed another package or version than requested; the installation was undone. Report it to the plugin's publisher or the index maintainer.",
  errorOperationError: 'The Host reported an error.',
}
