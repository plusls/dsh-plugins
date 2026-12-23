/** Session Controller fork 桥：普通 Session 继承源 Checkout，Hub Session 路由到 adapter fork 与能力校验。 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionForkRequestLike, SessionForkValueLike } from '../ambient.ts'
import { methodOf, replaceInstanceMethod } from '../../shared/prototype-method.ts'

export interface SessionForkRouter {
  forkHubSession: (request: SessionForkRequestLike) => Promise<SessionForkValueLike>
  bindForkedSession: (sourceSessionId: string, childSessionId: string) => Promise<void>
  isAdapterSession: (sessionId: string) => boolean
}

interface ForkableController {
  fork?: unknown
  forkSession?: unknown
}

type SessionForkMethod = (request: SessionForkRequestLike) => Promise<SessionForkValueLike>
type SessionForkSessionMethod = (
  sessionId: SessionForkRequestLike['sessionId'],
  plan: unknown,
) => Promise<SessionForkValueLike>

function isSessionForkMethod(value: unknown): value is SessionForkMethod {
  return typeof value === 'function'
}

function isSessionForkSessionMethod(value: unknown): value is SessionForkSessionMethod {
  return typeof value === 'function'
}

export function installSessionForkBridge(ctx: Context, router: SessionForkRouter): () => void {
  const controller: unknown = ctx.get('sessionController')
  if (typeof controller !== 'object' || controller === null) return () => {}
  const originalFork = methodOf(controller, 'fork')
  const originalForkSession = methodOf(controller, 'forkSession')
  if (!isSessionForkMethod(originalFork) && !isSessionForkSessionMethod(originalForkSession)) {
    return () => {}
  }
  const target = controller as ForkableController
  const restores: (() => void)[] = []
  if (isSessionForkMethod(originalFork)) {
    const fork = async (request: SessionForkRequestLike): Promise<SessionForkValueLike> => {
      const sourceId = String(request.sessionId)
      if (router.isAdapterSession(sourceId)) return await router.forkHubSession(request)
      const value = await originalFork.call(controller, request)
      await router.bindForkedSession(sourceId, String(value.sessionId))
      return value
    }
    restores.push(replaceInstanceMethod(target, 'fork', fork))
  }
  if (isSessionForkSessionMethod(originalForkSession)) {
    const forkSession = async function (
      this: unknown,
      sessionId: SessionForkRequestLike['sessionId'],
      plan: unknown,
    ): Promise<SessionForkValueLike> {
      if (router.isAdapterSession(String(sessionId))) {
        throw new Error(
          'Agent Hub Sessions do not support host side conversations yet; fork them through hub_start_agent',
        )
      }
      return await originalForkSession.call(this, sessionId, plan)
    }
    restores.push(replaceInstanceMethod(target, 'forkSession', forkSession))
  }
  return () => {
    for (const restore of restores.toReversed()) restore()
  }
}
