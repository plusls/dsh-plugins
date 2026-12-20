import { brandString } from '@deepseek-ai/dsh-brand'
import type { GenerateOptions, ReasoningEffortId } from '@deepseek-ai/dsh-llm'

/** 审查请求的最大输出 token 数：32k。 */
const REVIEW_MAX_TOKENS = 32 * 1024

/** 配置里三项的原始文本，任一项都可能为空。 */
export interface ReviewerRouteConfig {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort: string
}

/** 解析后的审查路由。 */
export interface ReviewerRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/**
 * 把配置文本解析成审查路由。三项全空表示未启用，返回 undefined。
 * 只配置了一部分时抛错：静默回退到主模型会让用户以为审查已经在用另一个模型。
 * @param config - 用户填写的三项文本。
 * @returns 要改写成的路由，或未启用时的 undefined。
 * @throws {Error} 当 provider 与 model 没有同时配置时。
 */
export function resolveReviewerRoute(config: ReviewerRouteConfig): ReviewerRoute | undefined {
  const provider = config.provider.trim()
  const model = config.model.trim()
  const reasoningEffort = config.reasoningEffort.trim()
  if (provider === '' && model === '' && reasoningEffort === '') return undefined
  if (provider === '' || model === '') {
    throw new Error('dsh-auto-review-model: provider and model must be configured together')
  }
  return {
    provider,
    model,
    ...(reasoningEffort === '' ? {} : { reasoningEffort }),
  }
}

/**
 * 复制一份审查请求，替换路由字段并把 maxTokens 固定为 32k。原请求由 Auto review
 * 深度冻结，不能就地改写；嵌套字段沿用原引用，因此只冻结新对象的顶层就与原请求的
 * 冻结程度一致。
 * @param options - Auto review 发出的原请求。
 * @param route - 要改写成的 provider、model 与可选推理强度。
 * @returns 可以重新交给 ctx.llm.stream 的新请求。
 */
export function rewriteReviewRequest(
  options: GenerateOptions,
  route: ReviewerRoute,
): GenerateOptions {
  const rewritten: GenerateOptions = {
    ...options,
    provider: route.provider,
    model: route.model,
    maxTokens: REVIEW_MAX_TOKENS,
    // 配置里是普通字符串；具体模型是否支持该强度由 LLM 服务在 adapter 边界校验。
    ...(route.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: brandString<ReasoningEffortId>(route.reasoningEffort) }),
  }
  return Object.isFrozen(options) ? Object.freeze(rewritten) : rewritten
}
