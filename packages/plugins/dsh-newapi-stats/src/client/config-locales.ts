/** 配置页文案。 */

export interface ConfigLocaleMessages {
  summaryTitle: string
  title: string
  intro: string
  baseUrl: string
  basePlaceholder: string
  pat: string
  patPlaceholder: string
  patSaved: string
  patSavedMasked: string
  patNotSaved: string
  patChecking: string
  patLoadFailed: string
  patReadOnly: string
  patHint: string
  invalidBase: string
  needPat: string
  save: string
  saving: string
  saved: string
  failed: string
  checkPermissions: string
  checkingPermissions: string
  permissionPassed: string
  permissionFailed: string
  permissionProfileRead: string
  permissionUsageRead: string
  permissionChannelRead: string
  checkFailedPermissions: string
  unavailable: string
  loadingConfig: string
}

export type ConfigLocaleKey = keyof ConfigLocaleMessages

export const zh: ConfigLocaleMessages = {
  summaryTitle: 'New API 统计配置',
  title: 'New API 统计配置',
  intro:
    '插件只读 New API 的站点状态、账户信息与用户用量接口。站点地址保存在插件配置里，访问令牌只在提交时经过浏览器，由 Host 校验后存入 DSH 凭证服务，不写进配置文件。',
  baseUrl: '站点地址',
  basePlaceholder: 'https://newapi.example.com',
  pat: '访问令牌',
  patPlaceholder: '粘贴 New API 访问令牌',
  patSaved: '访问令牌已保存',
  patSavedMasked: '访问令牌已保存（{masked}）',
  patNotSaved: '访问令牌未保存',
  patChecking: '正在读取访问令牌状态',
  patLoadFailed: '读取访问令牌状态失败',
  patReadOnly: '当前 profile 的凭证服务不可写，无法修改访问令牌。',
  patHint:
    '在 New API 控制台的个人设置里新建访问令牌，选择 profile:read 与 usage:read 权限。需要查看所有渠道的订阅余量时，给管理员账号的访问令牌额外勾选 channel:read。保存时会先校验权限，再写入 DSH 凭证服务。',
  invalidBase: '站点地址必须是 http 或 https 地址，且不能包含用户信息、查询参数或片段。',
  needPat: '填写访问令牌后才能保存',
  save: '保存',
  saving: '正在保存',
  saved: '已保存',
  failed: '保存失败',
  checkPermissions: '验证权限',
  checkingPermissions: '验证中',
  permissionPassed: '通过',
  permissionFailed: '未通过',
  permissionProfileRead: '个人资料 → 查看（profile:read）',
  permissionUsageRead: '用量 → 查看（usage:read）',
  permissionChannelRead: '渠道 → 查看（channel:read）',
  checkFailedPermissions: '权限验证请求失败',
  unavailable: '当前 profile 读不到插件配置',
  loadingConfig: '正在读取插件配置',
}

export const en: ConfigLocaleMessages = {
  summaryTitle: 'New API stats settings',
  title: 'New API stats settings',
  intro:
    'The plugin only reads the New API status, account and user usage endpoints. The site address is kept in plugin configuration; the access token only passes through the browser on submit, is verified by the Host, and is stored in DSH credentials rather than written to configuration.',
  baseUrl: 'Site address',
  basePlaceholder: 'https://newapi.example.com',
  pat: 'Access token',
  patPlaceholder: 'Paste New API access token',
  patSaved: 'Access token saved',
  patSavedMasked: 'Access token saved ({masked})',
  patNotSaved: 'Access token not saved',
  patChecking: 'Reading access token status',
  patLoadFailed: 'Failed to read access token status',
  patReadOnly:
    'The credential service in this profile is read-only; the access token cannot be changed.',
  patHint:
    'Create an access token in the New API console under personal settings and grant profile:read and usage:read. To view subscription quotas for all channels, also grant channel:read to an administrator account token. Saving verifies permissions first, then stores the token in DSH credentials.',
  invalidBase:
    'The site address must be an http or https address without user info, query parameters, or a fragment.',
  needPat: 'Enter an access token before saving',
  save: 'Save',
  saving: 'Saving',
  saved: 'Saved',
  failed: 'Save failed',
  checkPermissions: 'Verify permissions',
  checkingPermissions: 'Checking',
  permissionPassed: 'Passed',
  permissionFailed: 'Failed',
  permissionProfileRead: 'Profile → View (profile:read)',
  permissionUsageRead: 'Usage → View (usage:read)',
  permissionChannelRead: 'Channels → View (channel:read)',
  checkFailedPermissions: 'Permission check request failed',
  unavailable: 'This profile cannot read the plugin configuration',
  loadingConfig: 'Reading plugin configuration',
}
