/** 浏览器侧 adapter 命令守卫：草稿不执行斜杠命令，正式 adapter 会话隐藏 DSH 客户端命令贡献。 */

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

function liveOf(commandUi: object): object | undefined {
  const live: unknown = Reflect.get(commandUi, 'live')
  return typeof live === 'object' && live !== null ? live : undefined
}

/** DSH 自带的客户端命令贡献和装饰对 adapter 运行时不参与可用性判断。 */
function hideForAdapterSessions(
  entry: unknown,
  isAdapterRuntime: (sessionId: string) => boolean,
): unknown {
  if (typeof entry !== 'object' || entry === null) return entry
  const available: unknown = Reflect.get(entry, 'available')
  if (typeof available !== 'function') return entry
  return {
    ...entry,
    available: (session: unknown) => {
      const sessionId = sessionIdOf(session)
      if (sessionId !== undefined && isAdapterRuntime(sessionId)) return false
      return Reflect.apply(available, entry, [session])
    },
  }
}

export interface AdapterCommandGuardOptions {
  readonly isAdapterDraft: (sessionId: string) => boolean
  readonly isAdapterSession: (sessionId: string) => boolean
}

export function installAdapterCommandGuard(
  commandUi: unknown,
  options: AdapterCommandGuardOptions,
): () => void {
  if (typeof commandUi !== 'object' || commandUi === null) return () => {}
  const isAdapterRuntime = (sessionId: string): boolean =>
    options.isAdapterDraft(sessionId) || options.isAdapterSession(sessionId)
  const restores: (() => void)[] = []
  const wrapLiveMap = (map: unknown): void => {
    if (!(map instanceof Map)) return
    for (const [key, entry] of Array.from(map.entries())) {
      const wrapped = hideForAdapterSessions(entry, isAdapterRuntime)
      if (wrapped === entry) continue
      map.set(key, wrapped)
      restores.push(() => {
        if (map.get(key) === wrapped) map.set(key, entry)
      })
    }
  }
  const live = liveOf(commandUi)
  if (live !== undefined) {
    wrapLiveMap(Reflect.get(live, 'contributions'))
    wrapLiveMap(Reflect.get(live, 'decorations'))
  }
  const wrapRegistration = (name: 'register' | 'decorate'): void => {
    const original = methodOf(commandUi, name)
    if (!isCommandUiMethod(original)) return
    const map =
      live === undefined
        ? undefined
        : Reflect.get(live, name === 'register' ? 'contributions' : 'decorations')
    const wrapper = function (this: unknown, entry: unknown): unknown {
      const wrapped = hideForAdapterSessions(entry, isAdapterRuntime)
      const dispose = original.call(this, wrapped)
      if (map instanceof Map && typeof entry === 'object' && entry !== null) {
        const key: unknown = Reflect.get(entry, 'name')
        if (typeof key === 'string' && map.get(key) === wrapped) {
          restores.push(() => {
            if (map.get(key) === wrapped) map.set(key, entry)
          })
        }
      }
      return dispose
    }
    restores.push(replaceInstanceMethod(commandUi, name, wrapper))
  }
  wrapRegistration('register')
  wrapRegistration('decorate')
  const guardDraft = (
    name: string,
    blocked: unknown,
    sessionOf: (args: readonly unknown[]) => string | undefined,
  ): void => {
    const original = methodOf(commandUi, name)
    if (!isCommandUiMethod(original)) return
    const wrapper = function (this: unknown, ...args: unknown[]): unknown {
      const sessionId = sessionOf(args)
      if (sessionId !== undefined && options.isAdapterDraft(sessionId)) return blocked
      return original.apply(this, args)
    }
    restores.push(replaceInstanceMethod(commandUi, name, wrapper))
  }
  guardDraft('candidates', Promise.resolve([]), (args) => sessionIdOf(args[0]))
  guardDraft('dispatch', 'handled', (args) => pickSessionId(args[0]))
  guardDraft('matchSpace', undefined, (args) => sessionIdOf(args[0]))
  guardDraft('matchClaim', Promise.resolve(undefined), (args) => sessionIdOf(args[0]))
  guardDraft('matchEnter', Promise.resolve(undefined), (args) => sessionIdOf(args[0]))
  return () => {
    for (const restore of restores.toReversed()) restore()
  }
}
