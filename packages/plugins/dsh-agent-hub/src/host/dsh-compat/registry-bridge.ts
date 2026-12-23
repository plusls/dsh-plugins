/** AgentRegistry 公共方法路由：唯一受迫包装层，把 Hub Session 从原生工厂分流。 */

import type { Context } from '@deepseek-ai/cordis'
import type { AgentHandle, AgentRegistry, ResumeAgentOptions } from '@deepseek-ai/dsh-agent'
import type { SessionData } from '@deepseek-ai/dsh-session-data'
import { isEarlyStageHubAdapterSessionId } from '../session-identity.ts'
import { methodOf, replaceInstanceMethod } from '../../shared/prototype-method.ts'

export interface RegistryRouter {
  resume: (options: ResumeAgentOptions) => Promise<AgentHandle>
  createFromData: (data: SessionData) => Promise<AgentHandle>
  isAdapterSession: (sessionId: string) => boolean
}

function isCreate(value: unknown): value is AgentRegistry['create'] {
  return typeof value === 'function'
}

function isResume(value: unknown): value is AgentRegistry['resume'] {
  return typeof value === 'function'
}

function isCreateFromData(value: unknown): value is AgentRegistry['createFromData'] {
  return typeof value === 'function'
}

/**
 * AgentFactory 槽被 dsh-agent-loop 独占且没有组合点，Hub 只能在这一处按
 * Session record 路由 create/resume/createFromData；其余创建入口不受影响。
 */
export function installRegistryBridge(ctx: Context, router: RegistryRouter): () => void {
  const registry = ctx.agents
  const originalCreate = methodOf(registry, 'create')
  const originalResume = methodOf(registry, 'resume')
  const originalCreateFromData = methodOf(registry, 'createFromData')
  if (!isCreate(originalCreate)) throw new Error('agents.create is not a method')
  if (!isResume(originalResume)) throw new Error('agents.resume is not a method')
  if (!isCreateFromData(originalCreateFromData))
    throw new Error('agents.createFromData is not a method')
  const create: typeof registry.create = async function (this: AgentRegistry, options) {
    if (
      options?.sessionId !== undefined &&
      isEarlyStageHubAdapterSessionId(String(options.sessionId))
    ) {
      throw new Error(
        'Agent Hub Sessions must be started through the agent hub service, not agents.create()',
      )
    }
    return await originalCreate.call(this, options)
  }
  const resume: typeof registry.resume = async function (this: AgentRegistry, options) {
    if (!router.isAdapterSession(String(options.resumeSessionId))) {
      return await originalResume.call(this, options)
    }
    return await router.resume(options)
  }
  const createFromData: typeof registry.createFromData = async function (
    this: AgentRegistry,
    data,
    options,
  ) {
    const parentSession = data.header.parentSession
    const adapterSideChild =
      data.header.origin === 'side' &&
      parentSession !== undefined &&
      router.isAdapterSession(String(parentSession))
    if (router.isAdapterSession(String(data.header.id)) || adapterSideChild) {
      return await router.createFromData(data)
    }
    return await originalCreateFromData.call(this, data, options)
  }
  const restoreCreate = replaceInstanceMethod(registry, 'create', create)
  const restoreResume = replaceInstanceMethod(registry, 'resume', resume)
  const restoreCreateFromData = replaceInstanceMethod(registry, 'createFromData', createFromData)
  return () => {
    restoreCreate()
    restoreResume()
    restoreCreateFromData()
  }
}
