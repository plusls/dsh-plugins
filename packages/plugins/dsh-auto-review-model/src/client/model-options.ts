/** 模型目录里的一项推理强度。 */
export interface CatalogEffort {
  readonly id: string
  readonly name: string
}

/** 模型目录里的一项模型。没有 reasoning 字段表示该模型不声明推理能力。 */
export interface CatalogModel {
  readonly id: string
  readonly name: string
  readonly reasoning?: {
    readonly efforts: readonly CatalogEffort[]
    readonly defaultEffort?: string
  }
}

/** 模型目录里的一个 provider 分组。 */
export interface CatalogGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly CatalogModel[]
}

/** 选择器里的一项模型路由。 */
export interface ModelOption {
  readonly provider: string
  readonly model: string
  readonly label: string
}

/** 选择器里的一项推理强度。 */
export interface EffortOption {
  readonly id: string
  readonly label: string
}

/**
 * 把 Host 的模型目录摊平成下拉选项，按 provider 顺序排列。
 * @param groups - 当前可路由的 provider 分组。
 * @returns 每项带 provider 和 model 的选项。
 */
export function modelOptions(groups: readonly CatalogGroup[]): ModelOption[] {
  return groups.flatMap((group) =>
    group.models.map((model) => ({
      provider: group.id,
      model: model.id,
      label: `${group.name} / ${model.name}`,
    })),
  )
}

/**
 * 某个模型支持的推理强度。模型没有声明推理能力时返回空数组，界面据此隐藏该项。
 * @param groups - 当前可路由的 provider 分组。
 * @param provider - 已选的 provider。
 * @param model - 已选的 model。
 * @returns 该模型支持的推理强度选项。
 */
export function effortOptions(
  groups: readonly CatalogGroup[],
  provider: string,
  model: string,
): EffortOption[] {
  const group = groups.find((candidate) => candidate.id === provider)
  const entry = group?.models.find((candidate) => candidate.id === model)
  return (entry?.reasoning?.efforts ?? []).map((effort) => ({ id: effort.id, label: effort.name }))
}

/**
 * 当前存的模型是否仍在目录里。目录随插件启用、凭据和端点变化，存过的路由可能暂时不可用。
 * @param groups - 当前可路由的 provider 分组。
 * @param provider - 已存的 provider。
 * @param model - 已存的 model。
 * @returns 该路由是否仍被目录列出。
 */
export function routeAvailable(
  groups: readonly CatalogGroup[],
  provider: string,
  model: string,
): boolean {
  if (provider === '' || model === '') return true
  return groups.some(
    (group) => group.id === provider && group.models.some((entry) => entry.id === model),
  )
}
