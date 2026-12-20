/** 浏览器侧草稿命令守卫：adapter 草稿不把斜杠命令直接执行在空白 DSH 占位上。 */

import type { Context } from '@deepseek-ai/cordis'
import { methodOf, replaceInstanceMethod } from '../../shared/prototype-method.ts'

type CommandUiMethod = (...args: unknown[]) => unknown

function isCommandUiMethod(value: unknown): value is CommandUiMethod {
  return typeof value === 'function'
}

function sessionIdOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const id = Reflect.get(value, 'sessionId')
  return typeof id === 'string' ? id : undefined
}

function pickSessionId(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  return sessionIdOf(Reflect.get(value, 'session'))
}

export function installConversationDraftCommandGuard(
  commandUi: unknown,
  isAdapterDraft: (sessionId: string) => boolean,
): () => void {
  if (typeof commandUi !== 'object' || commandUi === null) return () => {}
  const restores: (() => void)[] = []
  const guard = (
    name: string,
    blocked: unknown,
    sessionOf: (args: readonly unknown[]) => string | undefined,
  ): void => {
    const original = methodOf(commandUi, name)
    if (!isCommandUiMethod(original)) return
    const wrapper = function (this: unknown, ...args: unknown[]): unknown {
      const sessionId = sessionOf(args)
      if (sessionId !== undefined && isAdapterDraft(sessionId)) return blocked
      return original.apply(this, args)
    }
    restores.push(replaceInstanceMethod(commandUi, name, wrapper))
  }
  guard('candidates', Promise.resolve([]), args => sessionIdOf(args[0]))
  guard('dispatch', 'handled', args => pickSessionId(args[0]))
  guard('matchSpace', undefined, args => sessionIdOf(args[0]))
  guard('matchClaim', Promise.resolve(undefined), args => sessionIdOf(args[0]))
  guard('matchEnter', Promise.resolve(undefined), args => sessionIdOf(args[0]))
  return () => {
    for (const restore of restores.toReversed()) restore()
  }
}

export function installDraftCommandGuard(
  ctx: Context,
  isAdapterDraft: (sessionId: string) => boolean,
): () => void {
  return installConversationDraftCommandGuard(ctx.get('commandUi'), isAdapterDraft)
}
