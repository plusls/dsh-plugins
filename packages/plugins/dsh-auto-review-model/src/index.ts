/**
 * 让 Auto review 的审查请求改用单独配置的模型。Auto review 为每次受审查的
 * 工具调用发出一个带 `purpose: 'auto-review'` 的完整请求；本插件在公开的
 * `llm/stream` waterfall 上改写它的 provider、model 与可选推理强度，并把最大
 * 输出 token 设为 32k，其余字段原样保留。不配置时监听器不改变任何请求。
 *
 * @module @plusls/dsh-auto-review-model
 */

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    /** Auto review 的逐工具审查请求。 */
    'auto-review': true
  }
}

import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { Config, type PluginConfig } from './config.ts'
import { resolveReviewerRoute, rewriteReviewRequest } from './review-route.ts'

export { Config }

/** Loader 诊断里使用的 Cordis 插件名。 */
export const name = 'dsh-auto-review-model'
/** 改写发生在 LLM 服务上。 */
export const inject = ['llm']

/** Auto review 声明的请求用途。 */
const AUTO_REVIEW_PURPOSE = 'auto-review'

/**
 * 安装改写审查请求的 `llm/stream` 监听器。
 * 监听器用 prepend 注册，先于已注册的普通监听器改写请求。注意 cordis 的 prepend 是 unshift：
 * 之后再注册的 prepend 监听器会排在本插件前面，先看到原请求，重入时再看到克隆请求一次。
 * @param ctx - Host 上下文。
 * @param config - 可原地更新的三项路由配置。
 */
export function apply(ctx: Context, config: PluginConfig): void {
  // 弱引用记录本插件自己放出去的克隆请求，避免重新进入 waterfall 时无限递归。
  const rewrittenRequests = new WeakSet<GenerateOptions>()
  ctx.on(
    'llm/stream',
    (options, next) => {
      if (options.purpose !== AUTO_REVIEW_PURPOSE) return next()
      if (rewrittenRequests.has(options)) return next()
      const route = resolveReviewerRoute({
        provider: config.provider.get(),
        model: config.model.get(),
        reasoningEffort: config.reasoningEffort.get(),
      })
      if (route === undefined) return next()
      const rewritten = rewriteReviewRequest(options, route)
      rewrittenRequests.add(rewritten)
      return ctx.llm.stream(rewritten)
    },
    { prepend: true },
  )
}
