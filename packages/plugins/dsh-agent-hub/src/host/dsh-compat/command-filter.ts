/** 宿主命令过滤：adapter 运行时只暴露 adapter 自己声明的命令与 skill。 */

import type { Context } from '@deepseek-ai/cordis'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { methodOf, replaceInstanceMethod } from '../../shared/prototype-method.ts'

type CommandMethod = (...args: unknown[]) => unknown

function isCommandMethod(value: unknown): value is CommandMethod {
  return typeof value === 'function'
}

function agentSessionId(agent: unknown): string | undefined {
  if (typeof agent !== 'object' || agent === null) return undefined
  const id: unknown = Reflect.get(agent, 'id')
  return typeof id === 'string' ? id : undefined
}

export interface AdapterCommandFilterOptions {
  readonly isAdapterRuntime: (sessionId: string) => boolean
  readonly ownsAdapterCommand: (sessionId: string, name: string) => boolean
}

/**
 * 包装 DSH commands 服务的查询与执行入口。
 * adapter 运行时会话只保留 adapter 自己注册的命令；草稿会话没有 adapter 命令，因此列表为空。
 */
export function installAdapterCommandFilter(
  commands: unknown,
  options: AdapterCommandFilterOptions,
): () => void {
  if (typeof commands !== 'object' || commands === null) return () => {}
  const restores: (() => void)[] = []
  const list = methodOf(commands, 'list')
  if (isCommandMethod(list)) {
    const wrapper = function (this: unknown, ...args: unknown[]): unknown {
      const result = list.apply(this, args)
      const sessionId = agentSessionId(args[0])
      if (
        !Array.isArray(result) ||
        sessionId === undefined ||
        !options.isAdapterRuntime(sessionId)
      ) {
        return result
      }
      return result.filter((descriptor: unknown) => {
        if (typeof descriptor !== 'object' || descriptor === null) return false
        const name: unknown = Reflect.get(descriptor, 'name')
        return typeof name === 'string' && options.ownsAdapterCommand(sessionId, name)
      })
    }
    restores.push(replaceInstanceMethod(commands, 'list', wrapper))
  }
  const execute = methodOf(commands, 'execute')
  if (isCommandMethod(execute)) {
    const wrapper = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
      const sessionId = agentSessionId(args[0])
      if (sessionId !== undefined && options.isAdapterRuntime(sessionId)) {
        const line = args[1]
        const parsed = typeof line === 'string' ? parseCommand(line) : undefined
        if (parsed === undefined || !options.ownsAdapterCommand(sessionId, parsed.name))
          return undefined
      }
      return await execute.apply(this, args)
    }
    restores.push(replaceInstanceMethod(commands, 'execute', wrapper))
  }
  const find = methodOf(commands, 'find')
  if (isCommandMethod(find)) {
    const wrapper = function (this: unknown, ...args: unknown[]): unknown {
      const sessionId = agentSessionId(args[0])
      const name = args[1]
      if (
        sessionId !== undefined &&
        options.isAdapterRuntime(sessionId) &&
        (typeof name !== 'string' || !options.ownsAdapterCommand(sessionId, name))
      ) {
        return undefined
      }
      return find.apply(this, args)
    }
    restores.push(replaceInstanceMethod(commands, 'find', wrapper))
  }
  return () => {
    for (const restore of restores.toReversed()) restore()
  }
}

export function installHostAdapterCommandFilter(
  ctx: Context,
  options: AdapterCommandFilterOptions,
): () => void {
  return installAdapterCommandFilter(ctx.get('commands'), options)
}
