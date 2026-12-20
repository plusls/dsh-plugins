/** Claude Code 设置页的双语字典。 */

export const zh = {
  title: 'Claude Code',
  description: '管理 Claude Code adapter 实例。每个实例都会注册为独立的 Hub adapter。',
  instances: '实例',
  addInstance: '添加实例',
  edit: '编辑',
  delete: '删除',
  save: '保存',
  cancel: '取消',
  confirmDelete: '确认删除',
  deleteWarning: '删除后正在运行的该实例会话会被释放，已有会话需要重新添加相同 id 的实例才能恢复。',
  restartWarning:
    '修改显示名，或修改 configDir 与 CLAUDE_CONFIG_DIR 改变会话列表能力，会重新注册该实例 adapter，Hub 会释放该实例正在运行的会话。确认后再次保存。',
  confirmSave: '确认保存',
  editInstanceTitle: '编辑实例',
  addInstanceTitle: '添加实例',
  empty: '还没有配置 Claude Code 实例。',
  emptyHint: '添加实例后，它才会出现在 Hub 的运行时选择器中。',
  loading: '正在加载配置…',
  unavailable: '当前部署没有提供 Claude Code 配置。',
  readOnly: '当前配置不可写入。',
  id: '实例 id',
  idHint: '小写字母开头，只包含小写字母、数字和连字符；创建后不可修改。',
  idInvalid: '实例 id 必须以小写字母开头，只包含小写字母、数字和连字符。',
  idDuplicate: '该实例 id 已存在。',
  displayName: '显示名',
  executable: '可执行文件',
  executableHint: '留空表示自动发现本机 Claude Code。',
  configDir: '配置目录',
  configDirHint: '留空表示使用 Claude Code 默认配置目录。',
  env: '环境变量',
  envHint:
    'JSON 对象，键为变量名、值为字符串；留空或 {} 表示不覆盖。认证和密钥类变量请通过宿主环境或 Claude 设置提供。',
  defaultModel: '默认模型',
  defaultModelHint:
    '新会话默认使用的具体模型。添加实例时会按当前连接参数查询 Claude Code 模型列表；目录外模型可手动输入。',
  defaultModelNotSet: '未选择具体模型',
  defaultModelRequired: '默认模型不能为空，且必须填写具体模型 id。',
  defaultModelInvalid: '默认模型不能填写 Claude Code 的 default 别名，请选择具体模型。',
  defaultMode: '默认权限模式',
  defaultReasoningEffort: '默认模型的思考强度',
  defaultReasoningEffortHint:
    '默认模型支持思考强度时必须选择一档；Claude Code 内部的默认档位读不到，请手动确认。',
  customModelEffortHint:
    '目录外模型无法查询支持的档位，请先从标准档位中选一个作为默认；实际运行不支持时会明确报错。',
  effortOverrides: '各模型默认思考强度',
  effortOverridesHint:
    '没有单独覆盖的模型沿用默认模型选定的档位；目标模型不支持该档位时，取该模型支持的第一档。',
  overrideModel: '覆盖模型',
  overrideEffort: '默认思考强度',
  addOverride: '添加覆盖',
  removeOverride: '移除',
  selectModel: '选择模型',
  selectEffort: '选择档位',
  queryModels: '查询模型列表',
  queryingModels: '正在查询模型列表…',
  catalogReady: '已读取模型列表。',
  catalogFailed: '查询模型列表失败：',
  catalogParseFailed: '模型列表响应格式不正确。',
  effortRequired: '请为默认模型选择默认思考强度。',
  effortInvalid: '不支持的推理强度。',
  autoDiscovery: '自动发现',
  defaultConfigDir: 'Claude Code 默认',
  none: '无',
  displayNameRequired: '显示名不能为空。',
  configDirConflict: 'configDir 与环境变量 CLAUDE_CONFIG_DIR 不能同时配置。',
  envInvalid: '环境变量行必须写成 KEY=VALUE，且 KEY 只能包含字母、数字和下划线。',
  saveFailed: '保存失败，请重试。',
} as const

export type ClaudeCodeSettingsLocaleKey = keyof typeof zh

export const en: Record<ClaudeCodeSettingsLocaleKey, string> = {
  title: 'Claude Code',
  description:
    'Manage Claude Code adapter instances. Each instance registers as a separate Hub adapter.',
  instances: 'Instances',
  addInstance: 'Add instance',
  edit: 'Edit',
  delete: 'Delete',
  save: 'Save',
  cancel: 'Cancel',
  confirmDelete: 'Confirm delete',
  deleteWarning:
    'Deleting this instance releases its running sessions; existing sessions need an instance with the same id to resume.',
  restartWarning:
    'Changing the display name, or changing configDir or CLAUDE_CONFIG_DIR so native session discovery changes, re-registers this adapter and releases its running sessions in Hub. Save again to confirm.',
  confirmSave: 'Confirm save',
  editInstanceTitle: 'Edit instance',
  addInstanceTitle: 'Add instance',
  empty: 'No Claude Code instances configured.',
  emptyHint: 'Add an instance before it appears in the Hub runtime selector.',
  loading: 'Loading configuration…',
  unavailable: 'This deployment does not expose Claude Code configuration.',
  readOnly: 'This configuration is not writable.',
  id: 'Instance id',
  idHint:
    'Starts with a lowercase letter; only lowercase letters, digits, and hyphens. The id cannot change after creation.',
  idInvalid:
    'The instance id must start with a lowercase letter and contain only lowercase letters, digits, and hyphens.',
  idDuplicate: 'An instance with this id already exists.',
  displayName: 'Display name',
  executable: 'Executable',
  executableHint: 'Leave empty to discover the local Claude Code executable.',
  configDir: 'Config directory',
  configDirHint: 'Leave empty to use the Claude Code default config directory.',
  env: 'Environment',
  envHint:
    'A JSON object of variable names to string values; leave empty or {} for no overrides. Provide auth and secret variables through the host environment or Claude settings.',
  defaultModel: 'Default model',
  defaultModelHint:
    'The concrete model new sessions use by default. Adding an instance queries the Claude Code model list with the current connection settings; models outside the catalog can be entered manually.',
  defaultModelNotSet: 'No concrete model selected',
  defaultModelRequired: 'Enter a concrete default model id.',
  defaultModelInvalid:
    'The default model cannot be the Claude Code default alias; choose a concrete model.',
  defaultMode: 'Default permission mode',
  defaultReasoningEffort: 'Default model reasoning effort',
  defaultReasoningEffortHint:
    'Required when the default model supports reasoning efforts; Claude Code internal defaults cannot be read, so choose one explicitly.',
  customModelEffortHint:
    'A model outside the catalog has unknown supported efforts; choose a standard effort as its default. Unsupported choices fail explicitly at runtime.',
  effortOverrides: 'Per-model default reasoning effort',
  effortOverridesHint:
    'Models without an override inherit the default model effort; when unsupported, the model uses its first supported effort.',
  overrideModel: 'Override model',
  overrideEffort: 'Default reasoning effort',
  addOverride: 'Add override',
  removeOverride: 'Remove',
  selectModel: 'Select model',
  selectEffort: 'Select effort',
  queryModels: 'Query models',
  queryingModels: 'Querying model list…',
  catalogReady: 'Model list loaded.',
  catalogFailed: 'Failed to query model list: ',
  catalogParseFailed: 'The model list response has an invalid shape.',
  effortRequired: 'Choose a default reasoning effort for the default model.',
  effortInvalid: 'Unsupported reasoning effort.',
  autoDiscovery: 'Auto discovery',
  defaultConfigDir: 'Claude Code default',
  none: 'None',
  displayNameRequired: 'Display name is required.',
  configDirConflict: 'configDir and the CLAUDE_CONFIG_DIR environment variable cannot both be set.',
  envInvalid: 'Each environment line must be KEY=VALUE with an environment-variable name.',
  saveFailed: 'Save failed. Try again.',
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Claude Code adapter settings page copy. */
    claudeCodeSettings: ClaudeCodeSettingsLocaleKey
  }
}
