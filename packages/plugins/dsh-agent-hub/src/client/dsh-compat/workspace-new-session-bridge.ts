/** 原生 Workspace 新建会话桥：把 DSH 原生新建入口接到 Hub Workspace 草稿，保持运行时选择可用。 */

import type { StartSessionOptions } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { methodOf, replaceInstanceMethod } from '../../shared/prototype-method.ts'
import { beginHubDraftSession } from '../api.ts'
import { rememberHubDraft } from '../hub-data.ts'

interface NewSessionRowLike {
  readonly retainedBy?: { readonly mainView?: number }
  readonly updatedAt?: number
  readonly blank?: boolean
  readonly cwd?: string
  readonly projectionValues?: { readonly agentPreset?: unknown }
}

interface SessionsSource {
  readonly list: {
    getSnapshot: () => {
      readonly byId: Readonly<Record<string, NewSessionRowLike | undefined>>
    }
  }
}

interface WorkspacesSource<WorkspaceKey extends string> {
  readonly list: {
    getSnapshot: () => {
      readonly items: readonly {
        readonly workspaceId: WorkspaceKey
        readonly path: string
        readonly sessionIds: readonly string[]
        readonly createdAt: string
      }[]
      readonly archivedSessionIds: readonly string[]
    }
  }
}

type StartSessionMethod<WorkspaceKey extends string> = (
  workspaceId?: WorkspaceKey,
  options?: StartSessionOptions,
) => void

interface WorkspaceNewSessionHost<WorkspaceKey extends string> {
  startSession: StartSessionMethod<WorkspaceKey>
}

export interface WorkspaceNewSessionHooks {
  readonly isAdapterDraft: (sessionId: string) => boolean
  readonly resetDraftRuntime: (sessionId: string) => Promise<unknown>
  readonly onError: (error: unknown) => void
}

function isStartSessionMethod<WorkspaceKey extends string>(
  value: unknown,
): value is StartSessionMethod<WorkspaceKey> {
  return typeof value === 'function'
}

/** 带初始内容、预设或显式草稿替换语义的新建交给原生实现；其余普通新建进入 Hub 草稿。 */
function isPlainNewSession(options: StartSessionOptions | undefined): boolean {
  if (options === undefined) return true
  return (
    options.agentPreset === undefined &&
    options.prompt === undefined &&
    options.whenDraftExists === undefined &&
    options.clearPreviousDraft !== true
  )
}

/** 复刻原生 startSession 的目标选择：显式 Workspace、当前主视图所属 Workspace、最近活跃 Workspace。 */
function resolveTargetWorkspaceId<WorkspaceKey extends string>(
  workspaceId: WorkspaceKey | undefined,
  sessions: SessionsSource,
  workspaces: WorkspacesSource<WorkspaceKey>,
): string | undefined {
  const snapshot = workspaces.list.getSnapshot()
  if (workspaceId !== undefined) {
    return snapshot.items.some((item) => item.workspaceId === workspaceId) ? workspaceId : undefined
  }
  const rows = new Map<string, NewSessionRowLike>()
  for (const [sessionId, row] of Object.entries(sessions.list.getSnapshot().byId)) {
    if (row !== undefined) rows.set(sessionId, row)
  }
  const currentId = [...rows.entries()].find(([, row]) => (row.retainedBy?.mainView ?? 0) > 0)?.[0]
  if (currentId !== undefined) {
    const owner = snapshot.items.find((item) => item.sessionIds.includes(currentId))
    if (owner !== undefined) return owner.workspaceId
  }
  let selected: string | undefined
  let selectedTime = Number.NEGATIVE_INFINITY
  for (const item of snapshot.items) {
    let latest = Number.NEGATIVE_INFINITY
    for (const sessionId of item.sessionIds) {
      const updatedAt = rows.get(sessionId)?.updatedAt
      if (updatedAt !== undefined) latest = Math.max(latest, updatedAt)
    }
    if (latest === Number.NEGATIVE_INFINITY) latest = Date.parse(item.createdAt)
    if (selected === undefined || latest > selectedTime) {
      selected = item.workspaceId
      selectedTime = latest
    }
  }
  return selected
}

/** 复刻原生 connectBlank 的空白会话复用条件，找出带初始内容的新建将复用的会话。 */
function nativeReusableBlankSession<WorkspaceKey extends string>(
  targetWorkspaceId: string,
  options: StartSessionOptions | undefined,
  sessions: SessionsSource,
  workspaces: WorkspacesSource<WorkspaceKey>,
): string | undefined {
  const snapshot = workspaces.list.getSnapshot()
  const workspace = snapshot.items.find((item) => item.workspaceId === targetWorkspaceId)
  if (workspace === undefined) return undefined
  const archived = new Set(snapshot.archivedSessionIds.map(String))
  const state = sessions.list.getSnapshot()
  const preset = options?.agentPreset
  return workspace.sessionIds.find((sessionId) => {
    if (archived.has(sessionId)) return false
    const summary = state.byId[sessionId]
    if (summary?.blank !== true || summary.cwd !== workspace.path) return false
    const listed = summary.projectionValues?.agentPreset
    return preset === undefined || typeof listed !== 'string' || listed === preset
  })
}

export function installWorkspaceNewSessionBridge<WorkspaceKey extends string>(
  uiWorkspace: WorkspaceNewSessionHost<WorkspaceKey>,
  sessions: SessionsSource,
  workspaces: WorkspacesSource<WorkspaceKey>,
  openSession: (sessionId: string) => void,
  hooks: WorkspaceNewSessionHooks,
): () => void {
  const original = methodOf(uiWorkspace, 'startSession')
  if (!isStartSessionMethod<WorkspaceKey>(original)) return () => {}
  const startSession: StartSessionMethod<WorkspaceKey> = (workspaceId, options) => {
    const target = resolveTargetWorkspaceId(workspaceId, sessions, workspaces)
    if (target === undefined) {
      original.call(uiWorkspace, workspaceId, options)
      return
    }
    if (!isPlainNewSession(options)) {
      const reusable = nativeReusableBlankSession(target, options, sessions, workspaces)
      if (reusable !== undefined && hooks.isAdapterDraft(reusable)) {
        void hooks.resetDraftRuntime(reusable).then(
          () => {
            original.call(uiWorkspace, workspaceId, options)
          },
          (caught: unknown) => {
            hooks.onError(caught)
          },
        )
        return
      }
      original.call(uiWorkspace, workspaceId, options)
      return
    }
    void beginHubDraftSession({ kind: 'workspace', workspaceId: target }).then(
      (created) => {
        try {
          rememberHubDraft({
            sessionId: created.sessionId,
            runtime: { kind: 'dsh' },
            owner: { kind: 'workspace', workspaceId: target },
            config: null,
          })
          openSession(created.sessionId)
        } catch (caught: unknown) {
          hooks.onError(caught)
        }
      },
      (caught: unknown) => {
        hooks.onError(caught)
      },
    )
  }
  return replaceInstanceMethod(uiWorkspace, 'startSession', startSession)
}
