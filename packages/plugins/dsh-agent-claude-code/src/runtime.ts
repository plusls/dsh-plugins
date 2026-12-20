/** 官方 Claude Agent SDK 的窄包装，测试可替换整个运行时。 */

import {
  getSessionMessages as officialGetSessionMessages,
  listSessions as officialListSessions,
  query as officialQuery,
  type PermissionMode,
  type Query,
} from '@anthropic-ai/claude-agent-sdk'

export type ClaudeFlagSettings = Parameters<Query['applyFlagSettings']>[0]

export interface ClaudeQuery extends AsyncIterable<unknown> {
  initializationResult: () => Promise<unknown>
  setModel: (model?: string) => Promise<void>
  setPermissionMode: (mode: PermissionMode) => Promise<unknown>
  applyFlagSettings: (settings: ClaudeFlagSettings) => Promise<void>
  interrupt: () => Promise<unknown>
  close: () => void
}

export interface ClaudeSessionSummary {
  readonly sessionId: string
  readonly summary?: string
  readonly customTitle?: string
  readonly cwd?: string
  readonly firstPrompt?: string
  readonly lastModified: number
}

export interface ClaudeHistoryEntry {
  readonly type: 'user' | 'assistant' | 'system'
  readonly message?: unknown
}

export interface ClaudeRuntime {
  query: (params: Parameters<typeof officialQuery>[0]) => ClaudeQuery
  listSessions: (
    options?: Parameters<typeof officialListSessions>[0],
  ) => Promise<readonly ClaudeSessionSummary[]>
  getSessionMessages: (
    sessionId: string,
    options?: Parameters<typeof officialGetSessionMessages>[1],
  ) => Promise<readonly ClaudeHistoryEntry[]>
}

export function createClaudeRuntime(): ClaudeRuntime {
  return {
    query: (params) => officialQuery(params),
    async listSessions(options) {
      const rows = await officialListSessions(options)
      return rows.map((row) => ({
        sessionId: row.sessionId,
        ...(row.summary === undefined ? {} : { summary: row.summary }),
        ...(row.customTitle === undefined ? {} : { customTitle: row.customTitle }),
        ...(row.cwd === undefined ? {} : { cwd: row.cwd }),
        ...(row.firstPrompt === undefined ? {} : { firstPrompt: row.firstPrompt }),
        lastModified: row.lastModified,
      }))
    },
    async getSessionMessages(sessionId, options) {
      const rows = await officialGetSessionMessages(sessionId, options)
      return rows.map((row) => ({
        type: row.type,
        ...(row.message === undefined ? {} : { message: row.message }),
      }))
    },
  }
}
