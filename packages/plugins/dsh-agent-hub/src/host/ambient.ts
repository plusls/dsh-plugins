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
  readonly defaultEnvironmentId: import('@deepseek-ai/dsh-workspace').EnvironmentId
  readonly title: string
  readonly sessionIds: readonly string[]
  attachSession: (sessionId: import('@deepseek-ai/dsh-session').SessionId) => Promise<void>
  detachSession: (sessionId: import('@deepseek-ai/dsh-session').SessionId) => Promise<void>
}

export interface WorkspaceRegistryLike {
  readonly archivedSessionIds: readonly import('@deepseek-ai/dsh-session').SessionId[]
  archiveSession: (
    sessionId: import('@deepseek-ai/dsh-session').SessionId,
    options?: {
      readonly stopActivity?: boolean
    },
  ) => Promise<void>
  unarchiveSession: (sessionId: import('@deepseek-ai/dsh-session').SessionId) => Promise<void>
  archiveAllSessions?: (
    workspaceId: import('@deepseek-ai/dsh-workspace').WorkspaceId,
  ) => Promise<readonly import('@deepseek-ai/dsh-session').SessionId[] | undefined>
  create: (path: string) => Promise<WorkspaceLike>
  get?: (id: import('@deepseek-ai/dsh-workspace').WorkspaceId) => WorkspaceLike | undefined
  list: () => readonly WorkspaceLike[]
  resolveByPath: (path: string) => Promise<WorkspaceLike | undefined>
  resolveBySession: (
    sessionId: import('@deepseek-ai/dsh-session').SessionId,
  ) => WorkspaceLike | undefined
  readonly environments: {
    mainDirectory: (id: import('@deepseek-ai/dsh-workspace').EnvironmentId) => string
  }
}

export interface WorktreeCreationLike {
  readonly path: string
  readonly branch?: string
  readonly from?: string | null
  readonly baseCommit?: string
  readonly repositoryRoot?: string
}

export interface WorktreeFailureLike {
  readonly message: string
}

export interface WorktreeRequestStateLike {
  readonly from?: string | null
  readonly name?: string | null
}

export interface WorktreeSessionStateLike {
  readonly request?: WorktreeRequestStateLike | null
  readonly created?: WorktreeCreationLike | null
  readonly failure?: WorktreeFailureLike | null
}

export interface WorktreeServiceLike {
  readonly sessionState?: (
    session: import('@deepseek-ai/dsh-session').Session,
  ) => WorktreeSessionStateLike
  readonly request?: (
    session: import('@deepseek-ai/dsh-session').Session,
    from: string | null,
    name: string | null,
    signal: AbortSignal,
  ) => Promise<void>
}

/** 读取 Workspace 默认环境的主目录；DSH 0.4 起工作区目录挂在环境上，Workspace 本身不再持有 path。 */
export function workspaceDirectoryOf(
  registry: WorkspaceRegistryLike,
  workspace: WorkspaceLike,
): string {
  return registry.environments.mainDirectory(workspace.defaultEnvironmentId)
}

declare module '@deepseek-ai/dsh-workspace' {
  interface SessionActivityKindMap {
    harness: 'harness'
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    'worktree/session-changed': (session: import('@deepseek-ai/dsh-session').Session) => void
  }
  interface Context {
    /** Web Host 的 connection 服务；Headless 组合没有这个属性。 */
    readonly connection: ConnectionServiceLike
    /** 可选：agent preset 注册表。 */
    readonly agentPresets: PresetServiceLike
    /** 可选：DSH worktree 插件服务。 */
    readonly worktrees?: WorktreeServiceLike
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
}

/** DSH Session Controller 的 fork 返回值子集。 */
export interface SessionForkValueLike {
  readonly sessionId: import('@deepseek-ai/dsh-session').SessionId
}

export function isSessionControllerLike(value: unknown): value is SessionControllerLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'create' in value &&
    typeof value.create === 'function'
  )
}

/** DSH Session Controller 的 prompt 入口子集；Hub 用它拦截草稿会话的首条消息。 */
export type DraftPromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image'
      readonly mediaType: string
      readonly data: string
      readonly name?: string
    }
  | { readonly type: 'file'; readonly receiptId: string }

export interface DraftPromptRequest {
  readonly requestId: string
  readonly sessionId: import('@deepseek-ai/dsh-session').SessionId
  readonly mode: 'queue' | 'steer'
  readonly content: readonly DraftPromptContentPart[]
  readonly clientTimeZone?: string
}

export interface PromptableSessionController {
  prompt?: (
    request: DraftPromptRequest,
    signal: AbortSignal,
  ) => Promise<{ readonly accepted: true }>
}

export type StagedAttachmentLike =
  | {
      readonly type: 'file'
      readonly attachment: import('@deepseek-ai/dsh-attachment/types').FileAttachmentRef
    }
  | {
      readonly type: 'image'
      readonly attachment: import('@deepseek-ai/dsh-attachment/types').ImageAttachmentRef
      readonly encodedBytes: number
    }

export interface FileUploadsLike {
  resolve: (
    agent: { readonly session: unknown },
    receiptId: string,
  ) => StagedAttachmentLike | undefined
  bindPrompt: (
    agent: { readonly session: unknown },
    receiptIds: readonly string[],
    requestId: string,
  ) => { commit: () => void; [Symbol.dispose]: () => void }
  retirePrompt: (agent: { readonly session: unknown }, requestId: string) => void
}

export function isFileUploadsLike(value: unknown): value is FileUploadsLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'resolve' in value &&
    typeof value.resolve === 'function' &&
    'bindPrompt' in value &&
    typeof value.bindPrompt === 'function' &&
    'retirePrompt' in value &&
    typeof value.retirePrompt === 'function'
  )
}
