import type { Volatile } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'

/** 用户配置的审查路由，三项都可以留空。 */
export interface Config {
  /** 审查请求改用的 provider；留空表示不接管。 */
  provider: string
  /** 审查请求改用的 model。 */
  model: string
  /** 审查请求使用的推理强度；留空则沿用该模型的默认值。 */
  reasoningEffort: string
}

/** Loader 注入的配置：每个字段都是可原地更新的引用。 */
export interface PluginConfig {
  provider: Volatile<Config['provider']>
  model: Volatile<Config['model']>
  reasoningEffort: Volatile<Config['reasoningEffort']>
}

// 三项都是 volatile：改完立即对下一次审查请求生效，插件不重启。
// 空字符串表示未配置；不用 required，以免缺少字段时配置校验失败。
export const Config: Schema<Partial<Config>, PluginConfig> = Schema.object({
  provider: Schema.string()
    .default('')
    .description('审查请求使用的 provider；留空表示不改路由。')
    .volatile(),
  model: Schema.string()
    .default('')
    .description('审查请求使用的 model。')
    .volatile(),
  reasoningEffort: Schema.string()
    .default('')
    .description('审查请求使用的推理强度；留空沿用模型默认值。')
    .volatile(),
})