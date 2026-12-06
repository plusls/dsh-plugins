/** 默认隐藏标签页的界面文案。 */

/** 简体中文字典，同时是文案键的来源。 */
export const zh = {
  tab: '默认隐藏',
  heading: '默认隐藏的插件',
  intro: '这些插件默认不出现在“已安装”和“实验性插件”列表里。开启后会出现在“已安装”列表中，也可以在这里关闭。',
  loading: '正在读取插件…',
  loadFailed: '无法读取插件列表。',
  loadFailedReason: '无法读取插件列表：{reason}',
  retry: '重试',
  empty: '当前没有默认隐藏的插件。',
  toggle: '启用 {name}',
  applying: '正在应用 {name} 的更改',
  changeFailed: '无法更改 {name} 的状态',
  changeFailedReason: '无法更改 {name} 的状态：{reason}',
  restartNotice: '{name} 已保存，需要重启 DSH 后生效。',
  overriddenNotice: '{name} 已保存，但被更高优先级的配置覆盖，当前未生效。',
  managementRequired: '插件管理需要它，无法关闭',
  unaddressable: '这个插件无法通过插件页更改',
  unsupportedPlatform: '当前平台不支持这个插件',
  incompatible: '这个插件与当前 DSH 版本不兼容',
  problem: '这个插件当前不可用',
  problemDetail: '当前不可用：{reason}',
  metadataError: '包元信息错误：{error}',
}

/** 文案键。 */
export type HiddenLocaleKey = keyof typeof zh

/** English dictionary. */
export const en: Record<HiddenLocaleKey, string> = {
  tab: 'Hidden',
  heading: 'Default-hidden plugins',
  intro: 'These plugins are hidden from the Installed and Experimental plugins lists by default. Switching one on makes it appear under Installed; switch it off here as well.',
  loading: 'Loading plugins…',
  loadFailed: "Couldn't read the plugin list.",
  loadFailedReason: "Couldn't read the plugin list: {reason}",
  retry: 'Retry',
  empty: 'No plugins are hidden by default right now.',
  toggle: 'Enable {name}',
  applying: 'Applying changes to {name}',
  changeFailed: 'Could not change whether {name} is enabled',
  changeFailedReason: 'Could not change whether {name} is enabled: {reason}',
  restartNotice: '{name} is saved and takes effect after DSH restarts.',
  overriddenNotice: '{name} is saved but overridden by a higher-priority layer, so it is not active.',
  managementRequired: 'Plugin management requires this bundle, so it cannot be switched off',
  unaddressable: 'This bundle cannot be changed from the Plugins page',
  unsupportedPlatform: 'This platform does not support this bundle',
  incompatible: 'This bundle is not compatible with this DSH version',
  problem: 'This bundle is currently unavailable',
  problemDetail: 'Unavailable: {reason}',
  metadataError: 'Package metadata error: {error}',
}
