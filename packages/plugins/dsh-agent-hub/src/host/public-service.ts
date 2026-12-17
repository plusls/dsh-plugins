/** Agent Hub 公开服务契约：只暴露外部 adapter 插件与宿主集成需要的稳定入口。 */

import type {
  AgentHubLike,
  HarnessAdapter,
  HarnessCatalogInfo,
  HarnessLaunchConfig,
  HarnessSharedSkill,
  HarnessStatus,
} from '../shared/contract.ts'

export interface HubAgentSummary {
  readonly sessionId: string
  readonly adapterId: string
  readonly checkoutId: string
  readonly status: 'idle' | 'running'
  readonly model?: string | undefined
  readonly cwd?: string | undefined
  readonly createdBy?: string | undefined
}

/** 公共入口与内部服务共享的调用上下文：调用方 Session 与取消信号。 */
export interface ServiceCallOptions {
  readonly callerSessionId?: string | undefined
  readonly signal?: AbortSignal | undefined
}

export interface DescribeCatalogOptions extends ServiceCallOptions {
  readonly adapterId: string
  readonly checkoutId?: string | undefined
  readonly cwd?: string | undefined
  readonly model?: string | undefined
  readonly reasoningEffort?: string | undefined
  readonly config: HarnessLaunchConfig
}

export interface StartHubAgentOptions extends ServiceCallOptions {
  readonly adapterId: string
  readonly message: string
  readonly title?: string | undefined
  readonly fork?: boolean | undefined
  readonly checkoutId?: string | undefined
  readonly cwd?: string | undefined
  readonly model?: string | undefined
  readonly reasoningEffort?: string | undefined
  readonly agentPreset?: string | undefined
  readonly createdBy?: string | undefined
  readonly config?: HarnessLaunchConfig | undefined
}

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
