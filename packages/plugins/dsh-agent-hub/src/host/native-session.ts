/** 绑定 Checkout 的原生 DSH 会话：事件读取、冷恢复与原生配置写入口。 */

import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection, type Agent, type AgentOptions, type AgentSetup, type ModelSelection } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'

/** DSH 权限预设服务中管理工具使用的部分。 */
export interface PermissionPresetServiceLike {
  current: (session: Session) => string
  resolve: (name: string) => unknown
  set: (session: Session, name: string) => void
}

interface SessionTitleServiceLike {
  rename: (session: Session, title: string) => unknown
}

/** 从原生会话日志读取最近一次模型选择；优先逻辑接近 DSH 的 modelSelection 投影。 */
export function nativeSelectionFromEvents(events: readonly SessionEvent[]): ModelSelection | undefined {
  let selection: ModelSelection | undefined
  for (const event of events) {
    if (event.type === 'model/selection') {
      selection = event.data
    } else if (event.type === 'request/header') {
      const { config, adapterDefaults } = event.data.header
      selection = {
        provider: config.provider,
        model: config.model,
        ...config.reasoningEffort === undefined || adapterDefaults?.reasoningEffort === true
          ? {} : { reasoningEffort: config.reasoningEffort },
      }
    }
  }
  return selection
}

/** 读取日志中最后一个权限预设事件；原生会话没有权限服务时的展示回退。 */
export function permissionPresetFromEvents(events: readonly SessionEvent[]): string | undefined {
  let preset: string | undefined
  for (const event of events) {
    if (event.type === 'permission/preset') preset = event.data.preset
  }
  return preset
}

function isPermissionPresetServiceLike(value: unknown): value is PermissionPresetServiceLike {
  return typeof value === 'object' && value !== null
    && 'current' in value && typeof value.current === 'function'
    && 'resolve' in value && typeof value.resolve === 'function'
    && 'set' in value && typeof value.set === 'function'
}

export function permissionPresetServiceOf(ctx: Context): PermissionPresetServiceLike | undefined {
  const value: unknown = ctx.get('permissionPresets')
  return isPermissionPresetServiceLike(value) ? value : undefined
}

function isSessionTitleServiceLike(value: unknown): value is SessionTitleServiceLike {
  return typeof value === 'object' && value !== null
    && 'rename' in value && typeof value.rename === 'function'
}

/** 原生会话当前权限预设名：live 会话交给权限服务推导，冷会话回退到日志中的预设事件。 */
export function nativePermissionMode(
  ctx: Context,
  liveSession: Session | undefined,
  events: readonly SessionEvent[],
): string | undefined {
  if (liveSession !== undefined) {
    const presets = permissionPresetServiceOf(ctx)
    if (presets !== undefined) return presets.current(liveSession)
  }
  return permissionPresetFromEvents(events)
}

interface AgentLookupLike {
  resolve: (sessionId: SessionId) => unknown
}

interface AgentDefaultModelLike {
  currentSelection: () => ModelSelection
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** 真实 DSH 宿主通过 typert agent lookup 暴露 SessionController 的唤醒与单飞去重。 */
function agentLookupOf(ctx: Context): AgentLookupLike | undefined {
  const typert: unknown = ctx.get('typert')
  if (!isRecord(typert) || !isRecord(typert['lookups'])) return undefined
  const lookups = typert['lookups']
  if (typeof lookups['get'] !== 'function') return undefined
  const lookup: unknown = lookups['get'].call(lookups, 'agent')
  return isAgentLookupLike(lookup) ? lookup : undefined
}

function isAgentLookupLike(value: unknown): value is AgentLookupLike {
  return isRecord(value) && typeof value['resolve'] === 'function'
}

function agentDefaultModelOf(ctx: Context): AgentDefaultModelLike | undefined {
  const value: unknown = ctx.get('agentDefaultModel')
  return isAgentDefaultModelLike(value) ? value : undefined
}

function isAgentDefaultModelLike(value: unknown): value is AgentDefaultModelLike {
  return isRecord(value) && typeof value['currentSelection'] === 'function'
}

function assertOrdinarySession(session: Session): void {
  if (session.header.origin === 'subagent') {
    throw new Error('session "' + String(session.header.id) + '" is owned by subagent routing')
  }
}

function expectAgent(value: unknown, sessionId: SessionId): Agent {
  if (!isAgent(value)) {
    throw new Error('agent lookup returned no agent for session ' + String(sessionId))
  }
  return value
}

function isAgent(value: unknown): value is Agent {
  return isRecord(value)
    && 'id' in value && 'session' in value
    && 'model' in value && 'inbox' in value && 'status' in value && 'ctx' in value
}

function savedPresetOf(header: SessionHeader, events: readonly SessionEvent[]): string | undefined {
  let preset = header.agentPreset
  for (const event of events) {
    if ((event.type as string) !== 'agent-preset/selected') continue
    const data: unknown = event.data
    if (isRecord(data) && typeof data['agentPreset'] === 'string') preset = data['agentPreset']
  }
  return preset
}

async function readSessionForResume(
  ctx: Context,
  sessionId: SessionId,
): Promise<{ readonly header: SessionHeader; readonly events: readonly SessionEvent[] }> {
  const live = ctx.sessions.get(sessionId)
  if (live !== undefined) return { header: live.header, events: live.snapshotEvents() }
  const data = await ctx.sessionData.open(sessionId, { mode: 'read' })
  return { header: data.header, events: await data.readEvents() }
}

/** 恢复原生会话时优先走 DSH typert agent lookup，无 SessionController 时对齐其预设与模型选择装配。 */
export async function resolveNativeAgent(
  ctx: Context,
  sessionId: SessionId,
  signal?: AbortSignal,
): Promise<{ readonly agent: Agent; readonly resumed: boolean }> {
  const existing = ctx.agents.get(sessionId)
  if (existing !== undefined) {
    assertOrdinarySession(existing.session)
    return { agent: existing, resumed: false }
  }
  signal?.throwIfAborted()
  const lookup = agentLookupOf(ctx)
  if (lookup !== undefined) {
    const resolved = await lookup.resolve(sessionId)
    signal?.throwIfAborted()
    const agent = expectAgent(resolved, sessionId)
    assertOrdinarySession(agent.session)
    return { agent, resumed: true }
  }
  const stored = await readSessionForResume(ctx, sessionId)
  if (stored.header.origin === 'subagent') {
    throw new Error('session "' + String(sessionId) + '" is owned by subagent routing')
  }
  const presets = ctx.get('agentPresets')
  let setup: AgentSetup
  if (presets === undefined) {
    setup = (agentCtx) => { installModelSelection(agentCtx) }
  } else {
    const resolvedId = (await presets.resolve(savedPresetOf(stored.header, stored.events))).id
    setup = async (agentCtx) => {
      installModelSelection(agentCtx)
      await presets.mount(agentCtx, resolvedId)
    }
  }
  const defaults = agentDefaultModelOf(ctx)
  const agentOptions: AgentOptions = defaults === undefined ? {} : {
    get provider() { return defaults.currentSelection().provider },
    get model() { return defaults.currentSelection().model },
    get reasoningEffort() { return defaults.currentSelection().reasoningEffort },
  }
  signal?.throwIfAborted()
  const handle = await ctx.agents.resume({
    resumeSessionId: sessionId,
    agentOptions,
    setup,
    ...signal === undefined ? {} : { signal },
  })
  assertOrdinarySession(handle.agent.session)
  return { agent: handle.agent, resumed: true }
}

/** 标题写入优先经过 DSH 标题服务；环境未挂载该服务时保持与 Hub 相同的用户标题事件。 */
export function applyNativeSessionTitle(ctx: Context, session: Session, title: string): void {
  const titles: unknown = ctx.get('sessionTitle')
  if (isSessionTitleServiceLike(titles)) {
    titles.rename(session, title)
    return
  }
  session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
}
