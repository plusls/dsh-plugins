/** Hub 使用的可选宿主服务结构类型与前向声明。 */

export interface RouteRegistration {
  readonly path: string
  readonly methods: readonly string[]
  readonly requestBody: 'buffered' | 'streaming'
  fetch: (request: Request) => Promise<Response>
}

export interface ConnectionServiceLike {
  readonly fetch: { register: (route: RouteRegistration) => () => void }
}

export interface PresetServiceLike {
  resolve: (id?: string) => Promise<{ id: string }>
  mount: (agentCtx: unknown, id: string) => Promise<unknown>
}

export interface WorkspaceLike {
  readonly id: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly string[]
  attachSession: (sessionId: import('@deepseek-ai/dsh-session').SessionId) => Promise<void>
}

export interface WorkspaceRegistryLike {
  readonly archivedSessionIds: readonly import('@deepseek-ai/dsh-session').SessionId[]
  archiveSession: (sessionId: import('@deepseek-ai/dsh-session').SessionId, options?: {
    readonly stopActivity?: boolean
  }) => Promise<void>
  unarchiveSession: (sessionId: import('@deepseek-ai/dsh-session').SessionId) => Promise<void>
  create: (path: string) => Promise<WorkspaceLike>
  list: () => readonly WorkspaceLike[]
  resolveByPath: (path: string) => Promise<WorkspaceLike | undefined>
}

declare module '@deepseek-ai/dsh-workspace' {
  interface SessionActivityKindMap {
    harness: 'harness'
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Web Host 的 connection 服务；Headless 组合没有这个属性。 */
    readonly connection: ConnectionServiceLike
    /** 可选：agent preset 注册表。 */
    readonly agentPresets: PresetServiceLike
  }
}
/** DSH Session Controller 的公开创建入口子集。 */
export interface SessionControllerLike {
  create: (request: {
    readonly sessionId?: import('@deepseek-ai/dsh-session').SessionId
    readonly cwd?: string
    readonly workspaceId?: string
    readonly agentPreset?: string
  }) => Promise<{ readonly sessionId: import('@deepseek-ai/dsh-session').SessionId }>
}

/** DSH Session Controller 的原生 fork 请求子集。 */
export interface SessionForkRequestLike {
  readonly sessionId: import('@deepseek-ai/dsh-session').SessionId
  readonly atSeq?: number
  readonly allowMigration?: boolean
  readonly origin?: 'side'
}

/** DSH Session Controller 的 fork 返回值子集。 */
export interface SessionForkValueLike {
  readonly sessionId: import('@deepseek-ai/dsh-session').SessionId
}

export function isSessionControllerLike(value: unknown): value is SessionControllerLike {
  return typeof value === 'object' && value !== null
    && 'create' in value && typeof value.create === 'function'
}
