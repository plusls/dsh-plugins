/** Codex app-server JSON-RPC 协议中用到的窄类型定义。 */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

export interface CodexThread {
  readonly id: string
  readonly cwd?: string
  readonly name?: string | null
  readonly preview?: string
  readonly model?: string | null
  readonly reasoningEffort?: string | null
  readonly updatedAt?: number
  readonly createdAt?: number
  readonly ephemeral?: boolean
  readonly turns?: readonly CodexTurn[]
}

export interface CodexTurn {
  readonly id: string
  readonly status?: string
  readonly error?: CodexTurnError | null
  readonly items?: readonly CodexThreadItem[]
}

export interface CodexTurnError {
  readonly message?: string
  readonly codexErrorInfo?: unknown
}

export interface CodexUserInput {
  readonly type: string
  readonly text?: string
  readonly text_elements?: readonly unknown[]
  readonly url?: string
  readonly path?: string
  readonly detail?: string
}

export interface CodexThreadItem {
  readonly type: string
  readonly id: string
  readonly [key: string]: unknown
}

export interface CodexThreadStartResponse {
  readonly thread: CodexThread
  readonly model?: string
  readonly reasoningEffort?: string | null
  readonly cwd?: string
  readonly sandbox?: unknown
  readonly approvalPolicy?: unknown
}

export interface CodexThreadResumeResponse extends CodexThreadStartResponse {
  readonly collaborationMode?: unknown
}

export interface CodexThreadForkResponse extends CodexThreadStartResponse {}

export interface CodexThreadReadResponse {
  readonly thread: CodexThread
}

export interface CodexThreadListResponse {
  readonly data?: readonly CodexThread[]
  readonly nextCursor?: string | null
}

export interface CodexModelListResponse {
  readonly data?: readonly Record<string, unknown>[]
  readonly nextCursor?: string | null
}

export interface CodexConfigReadResponse {
  readonly config?: Record<string, unknown>
}

export interface CodexTurnStartResponse {
  readonly turn: CodexTurn
}

export interface CodexThreadStartParams {
  readonly cwd?: string
  readonly model?: string
  readonly approvalPolicy?: string
  readonly sandbox?: string
  readonly config?: Record<string, unknown>
  readonly ephemeral?: boolean
}

export interface CodexThreadSettingsUpdateParams {
  readonly threadId: string
  readonly model?: string | null
  readonly effort?: string | null
  readonly approvalPolicy?: unknown
  readonly sandboxPolicy?: unknown
  readonly collaborationMode?: unknown
}

export interface CodexTurnStartParams {
  readonly threadId: string
  readonly input: readonly CodexUserInput[]
  readonly model?: string | null
  readonly effort?: string | null
  readonly approvalPolicy?: unknown
  readonly sandboxPolicy?: unknown
  readonly collaborationMode?: unknown
}

export interface CodexTurnSteerParams {
  readonly threadId: string
  readonly input: readonly CodexUserInput[]
  readonly expectedTurnId: string
}

export interface CodexTurnCompletedNotification {
  readonly threadId: string
  readonly turn: CodexTurn
}

export interface CodexItemNotification {
  readonly threadId?: string
  readonly turnId?: string
  readonly item?: CodexThreadItem
}

export interface CodexDeltaNotification {
  readonly threadId?: string
  readonly turnId?: string
  readonly itemId?: string
  readonly delta?: string
  readonly summaryIndex?: number
  readonly contentIndex?: number
}

export interface CodexTokenUsageNotification {
  readonly threadId?: string
  readonly turnId?: string
  readonly tokenUsage?: {
    readonly last?: Record<string, unknown>
    readonly total?: Record<string, unknown>
  }
}

export interface CodexThreadSettingsUpdatedNotification {
  readonly threadId?: string
  readonly threadSettings?: {
    readonly cwd?: string
    readonly model?: string
    readonly effort?: string | null
  }
}

export interface CodexTurnStartResponseEnvelope {
  readonly turn?: CodexTurn
}
