/** Session Controller prompt 桥：草稿会话在首条消息提交前按运行时路由。 */

import type { Context } from '@deepseek-ai/cordis'
import type { DraftPromptRequest, PromptableSessionController } from '../ambient.ts'
import { methodOf, replaceInstanceMethod } from '../../shared/prototype-method.ts'

export interface DraftPromptRouter {
  /** 返回 accepted 表示拦截成功；返回 undefined 表示交给原生 Session prompt。 */
  intercept: (
    request: DraftPromptRequest,
    signal: AbortSignal,
    principal: unknown,
  ) => Promise<{ readonly accepted: true } | undefined>
}

type PromptMethod = NonNullable<PromptableSessionController['prompt']>

function isPromptMethod(value: unknown): value is PromptMethod {
  return typeof value === 'function'
}

/** 读取 Gateway 调用携带的非 owner 身份；owner 与进程内调用返回 undefined。 */
function principalOfInvocation(controller: unknown): unknown {
  if (typeof controller !== 'object' || controller === null) return undefined
  const ctx: unknown = Reflect.get(controller, 'ctx')
  if (typeof ctx !== 'object' || ctx === null) return undefined
  const invocation: unknown = Reflect.get(ctx, 'invocation')
  if (typeof invocation !== 'object' || invocation === null) return undefined
  const peer: unknown = Reflect.get(invocation, 'peer')
  if (typeof peer !== 'object' || peer === null) return undefined
  const principal: unknown = Reflect.get(peer, 'principal')
  if (typeof principal !== 'object' || principal === null) return undefined
  return Reflect.get(principal, 'kind') === 'owner' ? undefined : principal
}

/** 用请求的 sessionId 决定是否由 Hub 接管；未命中草稿时调用原生 prompt。 */
export function installSessionPromptBridge(ctx: Context, router: DraftPromptRouter): () => void {
  const controller: unknown = ctx.get('sessionController')
  if (typeof controller !== 'object' || controller === null) return () => {}
  const originalPrompt = methodOf(controller, 'prompt')
  if (!isPromptMethod(originalPrompt)) return () => {}
  // 保留调用方的 this，Gateway 会用它携带请求级 invocation（principal 等来源信息）。
  const prompt = async function (
    this: unknown,
    request: DraftPromptRequest,
    signal: AbortSignal,
  ): Promise<{ readonly accepted: true }> {
    const intercepted = await router.intercept(request, signal, principalOfInvocation(this))
    if (intercepted !== undefined) return intercepted
    return await originalPrompt.call(this, request, signal)
  }
  return replaceInstanceMethod(controller, 'prompt', prompt)
}
