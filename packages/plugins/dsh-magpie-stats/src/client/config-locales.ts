/** 配置页文案。 */

export interface ConfigLocaleMessages {
  summaryTitle: string
  title: string
  intro: string
  importTitle: string
  loadingProviders: string
  loadFailed: string
  retry: string
  noProviders: string
  chooseProvider: string
  importAndSave: string
  refreshList: string
  baseUrl: string
  apiKeyRef: string
  basePlaceholder: string
  keyPlaceholder: string
  hint: string
  invalidBase: string
  invalidKey: string
  save: string
  saving: string
  clear: string
  saved: string
  failed: string
  unavailable: string
  loadingConfig: string
}

export type ConfigLocaleKey = keyof ConfigLocaleMessages

export const zh: ConfigLocaleMessages = {
  summaryTitle: 'Magpie 统计配置',
  title: 'Magpie 统计配置',
  intro:
    '插件只读 Magpie 网关的额度和用量接口。地址与凭证引用显式保存；gateway key 本身仍由 DSH 凭证服务保管，不写进配置。',
  importTitle: '从模型 provider 导入',
  loadingProviders: '正在读取模型 provider 配置',
  loadFailed: '读取失败',
  retry: '重试',
  noProviders: 'DSH 当前模型 provider 配置里没有同时包含 baseURL 与 apiKeyEnv 的项',
  chooseProvider: '选择模型 provider',
  importAndSave: '导入并保存',
  refreshList: '刷新列表',
  baseUrl: 'baseUrl',
  apiKeyRef: 'apiKeyRef',
  basePlaceholder: 'Magpie 网关根地址',
  keyPlaceholder: '凭证引用名',
  hint: 'apiKeyRef 是 DSH 凭证引用的名字，不是 token 本身。地址只接受没有用户信息或查询参数的 http 或 https 地址。',
  invalidBase: 'baseUrl 必须是 http 或 https 地址，且不能包含用户信息、查询参数或片段。',
  invalidKey: 'apiKeyRef 必须是字母或下划线开头的引用名，只能包含字母、数字和下划线。',
  save: '保存',
  saving: '正在保存',
  clear: '清空',
  saved: '已保存',
  failed: '保存失败',
  unavailable: '当前 profile 读不到插件配置',
  loadingConfig: '正在读取插件配置',
}

export const en: ConfigLocaleMessages = {
  summaryTitle: 'Magpie stats settings',
  title: 'Magpie stats settings',
  intro:
    'The plugin only reads quota and usage from the Magpie gateway. The address and credential reference are saved explicitly; the gateway key itself stays in DSH credentials and is not written to configuration.',
  importTitle: 'Import from a model provider',
  loadingProviders: 'Reading model provider configuration',
  loadFailed: 'Failed to load',
  retry: 'Retry',
  noProviders: 'No DSH model provider configuration has both baseURL and apiKeyEnv',
  chooseProvider: 'Choose a model provider',
  importAndSave: 'Import and save',
  refreshList: 'Refresh list',
  baseUrl: 'baseUrl',
  apiKeyRef: 'apiKeyRef',
  basePlaceholder: 'Magpie gateway root address',
  keyPlaceholder: 'Credential reference name',
  hint: 'apiKeyRef names a DSH credential reference, not the token itself. Only http or https addresses without user info or query parameters are accepted.',
  invalidBase:
    'baseUrl must be an http or https address without user info, query parameters, or a fragment.',
  invalidKey:
    'apiKeyRef must start with a letter or underscore and contain only letters, digits, and underscores.',
  save: 'Save',
  saving: 'Saving',
  clear: 'Clear',
  saved: 'Saved',
  failed: 'Save failed',
  unavailable: 'This profile cannot read the plugin configuration',
  loadingConfig: 'Reading plugin configuration',
}
