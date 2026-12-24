/** Codex 设置页的双语字典。 */

export const zh = {
  title: 'Codex',
  description: '管理 Codex adapter 实例。每个实例都会注册为独立的 Hub adapter。',
  addInstance: '添加实例',
  edit: '编辑',
  delete: '删除',
  save: '保存',
  cancel: '取消',
  confirmDelete: '确认删除',
  deleteWarning: '删除后正在运行的该实例会话会被释放，已有会话需要重新添加相同 id 的实例才能恢复。',
  restartWarning:
    '修改显示名会重新注册该实例 adapter，Hub 会释放该实例正在运行的会话。确认后再次保存。',
  confirmSave: '确认保存',
  editInstanceTitle: '编辑实例',
  addInstanceTitle: '添加实例',
  empty: '还没有配置 Codex 实例。',
  emptyHint: '添加实例后，它才会出现在 Hub 的运行时选择器中。',
  loading: '正在加载配置…',
  unavailable: '当前部署没有提供 Codex 配置。',
  readOnly: '当前配置不可写入。',
  id: '实例 id',
  idHint: '小写字母开头，只包含小写字母、数字和连字符；创建后不可修改。',
  idInvalid: '实例 id 必须以小写字母开头，只包含小写字母、数字和连字符。',
  idDuplicate: '该实例 id 已存在。',
  displayName: '显示名',
  executable: '可执行文件',
  executableHint: '留空表示自动发现本机 Codex。',
  configDir: '配置目录',
  configDirHint: '留空表示使用 Codex 默认配置目录。',
  env: '环境变量',
  envHint:
    'JSON 对象，键为变量名、值为字符串；留空或 {} 表示不覆盖。已填写 configDir 时不要在环境变量里设置 CODEX_HOME；认证和密钥类变量请通过宿主环境或 Codex 设置提供。',
  defaultModel: '默认模型',
  defaultModelHint:
    '新会话默认使用的具体模型；留空表示按 Codex 配置解析。查询模型目录后可选择具体模型，目录外模型可手动输入。',
  defaultModelNotSet: '未选择具体模型',
  defaultMode: '默认权限模式',
  disableNativeSubagents: '屏蔽 Codex 原生 subagent',
  disableNativeSubagentsHint:
    '默认勾选：在会话配置中强制关闭 Codex 原生 multi-agent/subagent 工具。取消勾选则沿用 Codex 自身配置。',
  nativeSubagents: '原生 subagent',
  nativeSubagentsDisabled: '已屏蔽',
  nativeSubagentsCodexDefault: '沿用 Codex 配置',
  defaultReasoningEffort: '默认模型的思考强度',
  defaultReasoningEffortHint: '可留空沿用 Codex 模型默认档位；需要覆盖时选择一档。',
  customModelEffortHint:
    '目录外模型无法查询支持的档位，请先从标准档位中选一个作为默认；实际运行不支持时会明确报错。',
  effortOverrides: '各模型默认思考强度',
  effortOverridesHint:
    '没有单独覆盖的模型沿用默认模型选定的档位；目标模型不支持该档位时，取该模型支持的第一档。',
  addOverride: '添加覆盖',
  removeOverride: '移除',
  selectModel: '选择模型',
  selectEffort: '选择档位',
  queryModels: '查询模型列表',
  queryingModels: '正在查询模型列表…',
  catalogReady: '已读取模型列表。',
  catalogFailed: '查询模型列表失败：',
  catalogParseFailed: '模型列表响应格式不正确。',
  effortRequired: '目录外模型需要在标准档位中选择一个默认思考强度。',
  effortInvalid: '不支持的推理强度。',
  autoDiscovery: '自动发现',
  defaultConfigDir: 'Codex 默认',
  none: '无',
  displayNameRequired: '显示名不能为空。',
  configDirConflict: 'configDir 与环境变量 CODEX_HOME 不能同时配置。',
  envInvalid: '环境变量必须是 JSON 对象，键为合法变量名、值为字符串，且不能包含认证或密钥类变量。',
  saveFailed: '保存失败，请重试。',
} as const

export type CodexSettingsLocaleKey = keyof typeof zh

export const en: Record<CodexSettingsLocaleKey, string> = {
  title: 'Codex',
  description: 'Manage Codex adapter instances. Each instance registers as a separate Hub adapter.',
  addInstance: 'Add instance',
  edit: 'Edit',
  delete: 'Delete',
  save: 'Save',
  cancel: 'Cancel',
  confirmDelete: 'Confirm delete',
  deleteWarning:
    'Deleting this instance releases its running sessions; existing sessions need an instance with the same id to resume.',
  restartWarning:
    'Changing the display name re-registers this adapter and releases its running sessions in Hub. Save again to confirm.',
  confirmSave: 'Confirm save',
  editInstanceTitle: 'Edit instance',
  addInstanceTitle: 'Add instance',
  empty: 'No Codex instances configured.',
  emptyHint: 'Add an instance before it appears in the Hub runtime selector.',
  loading: 'Loading configuration…',
  unavailable: 'This deployment does not expose Codex configuration.',
  readOnly: 'This configuration is not writable.',
  id: 'Instance id',
  idHint:
    'Starts with a lowercase letter; only lowercase letters, digits, and hyphens. The id cannot change after creation.',
  idInvalid:
    'The instance id must start with a lowercase letter and contain only lowercase letters, digits, and hyphens.',
  idDuplicate: 'An instance with this id already exists.',
  displayName: 'Display name',
  executable: 'Executable',
  executableHint: 'Leave empty to discover the local Codex executable.',
  configDir: 'Config directory',
  configDirHint: 'Leave empty to use the Codex default config directory.',
  env: 'Environment',
  envHint:
    'A JSON object of variable names to string values; leave empty or {} for no overrides. When configDir is set, do not set CODEX_HOME in the environment. Provide auth and secret variables through the host environment or Codex settings.',
  defaultModel: 'Default model',
  defaultModelHint:
    'The concrete model new sessions use by default; leave empty to resolve from Codex config. Query the catalog to choose a model, or enter a model outside the catalog manually.',
  defaultModelNotSet: 'No concrete model selected',
  defaultMode: 'Default permission mode',
  disableNativeSubagents: 'Disable native Codex subagents',
  disableNativeSubagentsHint:
    'Checked by default: forces Codex native multi-agent/subagent tools off in the session config. Uncheck to follow the Codex configuration.',
  nativeSubagents: 'Native subagents',
  nativeSubagentsDisabled: 'Disabled',
  nativeSubagentsCodexDefault: 'Follow Codex config',
  defaultReasoningEffort: 'Default model reasoning effort',
  defaultReasoningEffortHint:
    'Leave empty to use the Codex model default effort; choose an effort to override it.',
  customModelEffortHint:
    'A model outside the catalog has unknown supported efforts; choose a standard effort as its default. Unsupported choices fail explicitly at runtime.',
  effortOverrides: 'Per-model default reasoning effort',
  effortOverridesHint:
    'Models without an override inherit the default model effort; when unsupported, the model uses its first supported effort.',
  addOverride: 'Add override',
  removeOverride: 'Remove',
  selectModel: 'Select model',
  selectEffort: 'Select effort',
  queryModels: 'Query models',
  queryingModels: 'Querying model list…',
  catalogReady: 'Model list loaded.',
  catalogFailed: 'Failed to query model list: ',
  catalogParseFailed: 'The model list response has an invalid shape.',
  effortRequired: 'Choose a standard default reasoning effort for a model outside the catalog.',
  effortInvalid: 'Unsupported reasoning effort.',
  autoDiscovery: 'Auto discovery',
  defaultConfigDir: 'Codex default',
  none: 'None',
  displayNameRequired: 'Display name is required.',
  configDirConflict: 'configDir and the CODEX_HOME environment variable cannot both be set.',
  envInvalid:
    'Environment variables must be a JSON object of valid variable names to string values without auth or secret variables.',
  saveFailed: 'Save failed. Try again.',
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Codex adapter settings page copy. */
    codexSettings: CodexSettingsLocaleKey
  }
}
