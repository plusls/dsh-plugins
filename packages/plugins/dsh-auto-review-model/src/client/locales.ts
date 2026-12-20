/** 浏览器端表单使用的文案键。 */
export interface ModelFormLocaleKey {
  title: string
  introduction: string
  provider: string
  model: string
  effort: string
  effortDefault: string
  choose: string
  save: string
  saving: string
  saved: string
  failed: string
  loading: string
  unavailable: string
  unavailableCatalog: string
  unsupportedCatalog: string
  retry: string
  clear: string
  incomplete: string
  routeGone: string
  hint: string
}

export const zh: ModelFormLocaleKey = {
  title: '审查模型',
  introduction: 'Auto review 的审查请求改用下面的模型。三项都留空时保持现有行为。',
  provider: 'Provider',
  model: 'Model',
  effort: '推理强度',
  effortDefault: '沿用模型默认值',
  choose: '请选择',
  save: '保存',
  saving: '正在保存',
  saved: '已保存',
  failed: '保存失败',
  loading: '正在读取可用模型',
  unavailable: '当前页面读不到插件配置',
  unavailableCatalog: '读不到可用模型列表',
  unsupportedCatalog: '当前 DSH 版本没有提供模型目录，请改用配置里的 provider 和 model 字段',
  retry: '重试',
  clear: '清空',
  incomplete: 'Provider 和 Model 需要同时选择',
  routeGone: '已保存的模型当前不在列表里，请重新选择或清空后再保存',
  hint: '审查请求会把会话历史发送到所选 provider；判断错误可能导致误放行或误拒绝操作。',
}

export const en: ModelFormLocaleKey = {
  title: 'Review model',
  introduction:
    'Auto review sends its review requests to this model. Leave every field empty to keep the current behaviour.',
  provider: 'Provider',
  model: 'Model',
  effort: 'Reasoning effort',
  effortDefault: 'Use the model default',
  choose: 'Select',
  save: 'Save',
  saving: 'Saving',
  saved: 'Saved',
  failed: 'Save failed',
  loading: 'Loading available models',
  unavailable: 'This page cannot read the plugin configuration',
  unavailableCatalog: 'Cannot read the available models',
  unsupportedCatalog:
    'This DSH version exposes no model catalog; set the provider and model fields in the configuration instead',
  retry: 'Retry',
  clear: 'Clear',
  incomplete: 'Provider and Model must be selected together',
  routeGone: 'The saved model is not currently listed; select it again or clear it before saving',
  hint: 'Review requests send session history to the selected provider; a wrong classification can allow or deny an action incorrectly.',
}
