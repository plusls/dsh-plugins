/** Agent Hub 公开服务契约：只暴露外部 adapter 插件与宿主集成需要的稳定入口。 */

import type {
  AgentHubLike,
  HarnessAdapter,
  HarnessCatalogInfo,
  HarnessSharedSkill,
  HarnessStatus,
} from '../shared/contract.ts'
import type {
  HubAgentSummary,
  HubDescribeCatalogPayload,
  HubLiveAgentSummary,
  HubStartAgentPayload,
  HubTargetLocation,
} from '../shared/schema/hub.ts'
import type { SessionRuntime, SessionRuntimeTarget } from '../shared/schema/session-runtime.ts'

export type {
  HubAgentSummary,
  HubLiveAgentSummary,
  HubTargetLocation,
  SessionRuntime,
  SessionRuntimeTarget,
}

/** 公共入口与内部服务共享的调用上下文：调用方 Session 与取消信号。 */
export interface ServiceCallOptions {
  readonly callerSessionId?: string | undefined
  readonly signal?: AbortSignal | undefined
}

export type DescribeCatalogOptions = HubDescribeCatalogPayload & ServiceCallOptions

export type DshStartHubAgentOptions = Extract<HubStartAgentPayload, { runtime: { kind: 'dsh' } }> &
  ServiceCallOptions
export type AdapterStartHubAgentOptions = Extract<
  HubStartAgentPayload,
  { runtime: { kind: 'adapter' } }
> &
  ServiceCallOptions
export type StartHubAgentOptions = DshStartHubAgentOptions | AdapterStartHubAgentOptions

export interface AgentHubService extends AgentHubLike {
  /** 注册一个外部 harness adapter，返回的清理函数会同时释放其名下 live Agent。 */
  registerAdapter: (adapter: HarnessAdapter) => Promise<() => Promise<void>>
  listAdapters: () => readonly HarnessAdapter[]
  adapterStatus: (id: string) => Promise<HarnessStatus>
  sharedSkill: () => HarnessSharedSkill
  describeCatalog: (options: DescribeCatalogOptions) => Promise<HarnessCatalogInfo>
  startAgent: (options: StartHubAgentOptions) => Promise<HubAgentSummary>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    agentHub: AgentHubService
  }
}
