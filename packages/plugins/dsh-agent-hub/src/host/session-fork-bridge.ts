/** Session Controller fork 桥：普通 Session 继承源 Checkout，Hub Session 路由到 adapter fork 与能力校验。 */

import type { Context } from '@deepseek-ai/cordis'
import { HUB_SESSION_PREFIX } from '../shared/contract.ts'
import type { SessionForkRequestLike, SessionForkValueLike } from './ambient.ts'

export interface SessionForkRouter {
  forkHubSession: (request: SessionForkRequestLike) => Promise<SessionForkValueLike>
  bindForkedSession: (sourceSessionId: string, childSessionId: string) => Promise<void>
}

interface ForkableController {
  fork?: unknown
}

type SessionForkMethod = (request: SessionForkRequestLike) => Promise<SessionForkValueLike>

function isSessionForkMethod(value: unknown): value is SessionForkMethod {
  return typeof value === 'function'
}

function forkMethodOf(controller: object): SessionForkMethod | undefined {
  let cursor: object | null = controller
  while (cursor !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(cursor, 'fork')
    if (descriptor !== undefined) return isSessionForkMethod(descriptor.value) ? descriptor.value : undefined
    cursor = Object.getPrototypeOf(cursor)
  }
  return undefined
}

export function installSessionForkBridge(ctx: Context, router: SessionForkRouter): () => void {
  const controller: unknown = ctx.get('sessionController')
  if (typeof controller !== 'object' || controller === null) return () => {}
  const originalFork = forkMethodOf(controller)
  if (originalFork === undefined) return () => {}
  const target = controller as ForkableController
  const fork = async (request: SessionForkRequestLike): Promise<SessionForkValueLike> => {
    const sourceId = String(request.sessionId)
    if (sourceId.startsWith(HUB_SESSION_PREFIX)) return await router.forkHubSession(request)
    const value = await originalFork.call(controller, request)
    await router.bindForkedSession(sourceId, String(value.sessionId))
    return value
  }
  target.fork = fork
  return () => {
    if (target.fork === fork) target.fork = originalFork
  }
}
