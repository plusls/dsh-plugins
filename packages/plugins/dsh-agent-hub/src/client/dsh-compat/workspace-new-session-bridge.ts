/** 原生 Workspace 新建会话桥：把 DSH 原生新建入口接到 Hub Workspace 草稿，保持运行时选择可用。 */

import type { StartSessionOptions } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { methodOf, replaceInstanceMethod } from '../../shared/prototype-method.ts'
import { beginHubDraftSession } from '../api.ts'
import { rememberHubDraft } from '../hub-data.ts'

interface NewSessionRowLike {
  readonly retainedBy?: { readonly mainView?: number }
  readonly updatedAt?: number
  readonly blank?: boolean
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

type OpenWorkspaceMethod<WorkspaceKey extends string> = (
  workspaceId: WorkspaceKey,
  beforeOpen?: (sessionId: SessionId) => void,
  options?: Pick<StartSessionOptions, 'agentPreset'>,
) => Promise<void>

interface WorkspaceNewSessionHost<WorkspaceKey extends string> {
  startSession: StartSessionMethod<WorkspaceKey>
  openWorkspace: OpenWorkspaceMethod<WorkspaceKey>
}

export interface WorkspaceNewSessionHooks {
  /** 原生新建或 Hero 切换 Workspace 复用空白壳后，按实际主视图会话 ID 认领已有 Hub 草稿。 */
  readonly claimNativeDraft: (sessionId: string, workspaceId: string) => Promise<void>
  readonly onError: (error: unknown) => void
}

function isStartSessionMethod<WorkspaceKey extends string>(
  value: unknown,
): value is StartSessionMethod<WorkspaceKey> {
  return typeof value === 'function'
}

function isOpenWorkspaceMethod<WorkspaceKey extends string>(
  value: unknown,
): value is OpenWorkspaceMethod<WorkspaceKey> {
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

/** 与 Hub 视图一致：优先返回主视图中的空白会话，否则返回任一主视图会话。 */
function mainViewSessionIdOf(sessions: SessionsSource): string | undefined {
  let fallback: string | undefined
  for (const [sessionId, row] of Object.entries(sessions.list.getSnapshot().byId)) {
    if ((row?.retainedBy?.mainView ?? 0) <= 0) continue
    if (row?.blank === true) return sessionId
    fallback ??= sessionId
  }
  return fallback
}

export function installWorkspaceNewSessionBridge<WorkspaceKey extends string>(
  uiWorkspace: WorkspaceNewSessionHost<WorkspaceKey>,
  sessions: SessionsSource,
  workspaces: WorkspacesSource<WorkspaceKey>,
  openSession: (sessionId: string) => void | Promise<void>,
  hooks: WorkspaceNewSessionHooks,
): () => void {
  const original = methodOf(uiWorkspace, 'startSession')
  if (!isStartSessionMethod<WorkspaceKey>(original)) return () => {}
  const originalOpenWorkspace = methodOf(uiWorkspace, 'openWorkspace')
  if (!isOpenWorkspaceMethod<WorkspaceKey>(originalOpenWorkspace)) return () => {}

  const openWorkspace: OpenWorkspaceMethod<WorkspaceKey> = async (
    workspaceId,
    beforeOpen,
    options,
  ) => {
    const beforeMain = mainViewSessionIdOf(sessions)
    await originalOpenWorkspace.call(uiWorkspace, workspaceId, beforeOpen, options)
    const afterMain = mainViewSessionIdOf(sessions)
    if (afterMain === undefined) return
    if (afterMain === beforeMain) {
      const summary = sessions.list.getSnapshot().byId[afterMain]
      if (summary?.blank !== true) return
      const workspace = workspaces.list
        .getSnapshot()
        .items.find((item) => item.workspaceId === workspaceId)
      if (workspace === undefined || !workspace.sessionIds.includes(afterMain)) return
    }
    try {
      await hooks.claimNativeDraft(afterMain, workspaceId)
    } catch (caught: unknown) {
      hooks.onError(caught)
    }
  }

  const startSession: StartSessionMethod<WorkspaceKey> = (workspaceId, options) => {
    const target = resolveTargetWorkspaceId(workspaceId, sessions, workspaces)
    if (target === undefined) {
      original.call(uiWorkspace, workspaceId, options)
      return
    }
    if (!isPlainNewSession(options)) {
      original.call(uiWorkspace, workspaceId, options)
      return
    }
    void beginHubDraftSession({ kind: 'workspace', workspaceId: target }).then(
      async (created) => {
        try {
          rememberHubDraft({
            sessionId: created.sessionId,
            runtime: { kind: 'dsh' },
            owner: { kind: 'workspace', workspaceId: target },
            config: null,
          })
          await openSession(created.sessionId)
        } catch (caught: unknown) {
          hooks.onError(caught)
        }
      },
      (caught: unknown) => {
        hooks.onError(caught)
      },
    )
  }
  const restoreOpen = replaceInstanceMethod(uiWorkspace, 'openWorkspace', openWorkspace)
  const restoreStart = replaceInstanceMethod(uiWorkspace, 'startSession', startSession)
  return () => {
    restoreStart()
    restoreOpen()
  }
}
