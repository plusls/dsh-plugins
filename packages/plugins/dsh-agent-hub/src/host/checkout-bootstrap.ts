/** 插件加载时扫描已存 Session：归档未提交的保留命名空间残留，并为可信原生主会话补建 Checkout。 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import { sessionWorktreeFacts } from './checkout-facts.ts'
import { workspaceDirectoryOf, type WorkspaceLike } from './ambient.ts'
import type { CheckoutRecord } from '../shared/schema/storage.ts'
import { sessionDirectoryFrom } from './session-directory.ts'
import { hasOpenForgeWorktreeRequest } from './records.ts'
import { isEarlyStageHubAdapterSessionId } from './session-identity.ts'
import {
  canonicalArchivedDirectory,
  canonicalExistingDirectory,
  pathWithinWorkspace,
} from './session-lifecycle-support.ts'
import type { RegisterCheckoutOptions } from './checkout-manager.ts'
import type { HubRelations } from './relations.ts'
import { readHubSession } from './session-read.ts'

export interface CheckoutBootstrapDeps {
  readonly ctx: Context
  readonly relations: HubRelations
  readonly createCheckout: (
    options: RegisterCheckoutOptions,
    firstSessionId: string,
  ) => Promise<CheckoutRecord>
}

/** 只在插件加载时扫描一次所有主 Session；只有已开始轮次的原生会话才补建 Checkout。 */
export async function runCheckoutBootstrap(deps: CheckoutBootstrapDeps): Promise<void> {
  let snapshots: readonly SessionPersistenceSnapshot[]
  try {
    snapshots = await deps.ctx.sessionPersistence.list()
  } catch (error: unknown) {
    deps.ctx.logger.warn(
      'agentHub: listing sessions for checkout bootstrap failed: ' +
        (error instanceof Error ? error.message : String(error)),
    )
    return
  }
  const headers = new Map<string, SessionHeader>()
  const eventCounts = new Map<string, number | undefined>()
  for (const snapshot of snapshots) {
    const id = String(snapshot.header.id)
    headers.set(id, snapshot.header)
    eventCounts.set(id, snapshot.eventCount)
  }
  for (const session of deps.ctx.sessions.list())
    headers.set(String(session.header.id), session.header)
  for (const [sessionId, header] of headers) {
    if (header.origin === 'subagent' || header.origin === 'side') continue
    // Checkout 归属绑定后即稳定：已绑定会话完全跳过，不检查目录、不回填 workspaceId。
    if (deps.relations.checkoutOfSession(sessionId) !== undefined) continue
    // 保留命名空间下没有成员记录的会话是未提交残留，直接按废壳归档，不尝试当作原生会话恢复。
    if (isEarlyStageHubAdapterSessionId(sessionId)) {
      const registry = deps.ctx.get('workspaceRegistry')
      if (registry === undefined || registry.archivedSessionIds.map(String).includes(sessionId))
        continue
      try {
        await registry.archiveSession(brandString<SessionId>(sessionId))
      } catch (error: unknown) {
        deps.ctx.logger.warn(
          'agentHub: failed to archive uncommitted hub session ' +
            sessionId +
            ': ' +
            (error instanceof Error ? error.message : String(error)),
        )
      }
      continue
    }
    // 无 live 会话的零事件原生空白会话没有可恢复事实，直接跳过磁盘读取。
    if (deps.ctx.sessions.get(header.id) === undefined && eventCounts.get(sessionId) === 0) continue
    let loaded: { readonly events: readonly SessionEvent[] }
    try {
      loaded = await readHubSession(deps.ctx, header.id)
    } catch (error: unknown) {
      deps.ctx.logger.warn(
        'agentHub: reading session metadata failed for ' +
          sessionId +
          ': ' +
          (error instanceof Error ? error.message : String(error)),
      )
      continue
    }
    if (!loaded.events.some((event) => event.type === 'turn/start')) continue
    if (hasOpenForgeWorktreeRequest(loaded.events)) {
      deps.ctx.logger.warn(
        'agentHub: skipping checkout bootstrap for session with pending Forge worktree request: ' +
          sessionId,
      )
      continue
    }
    const live = deps.ctx.sessions.get(header.id)
    const current =
      header.cwd === undefined || header.cwd.length === 0
        ? undefined
        : sessionDirectoryFrom(deps.ctx.get('workingDirectory'), header, loaded.events, live)
    if (current === undefined) continue
    const worktree = sessionWorktreeFacts(loaded.events)
    // 每次处理都读取当前 Workspace 注册表与归档状态，避免启动早期快照过期或为空。
    const registry = deps.ctx.get('workspaceRegistry')
    const archivedSessionIds = new Set((registry?.archivedSessionIds ?? []).map(String))
    const typedSessionId = brandString<SessionId>(sessionId)
    const registryWorkspaces: readonly {
      readonly workspace: WorkspaceLike
      readonly directory: string
    }[] =
      registry === undefined
        ? []
        : registry.list().map((workspace) => ({
            workspace,
            directory: workspaceDirectoryOf(registry, workspace),
          }))
    const member = registry?.resolveBySession(typedSessionId)
    const workspaceEntry =
      member === undefined
        ? undefined
        : registryWorkspaces.find((entry) => entry.workspace.id === member.id)
    let canonical: string
    let allowMissingDirectory = false
    try {
      canonical = await canonicalExistingDirectory(current)
    } catch (error: unknown) {
      if (!archivedSessionIds.has(sessionId)) {
        deps.ctx.logger.warn(
          'agentHub: cannot create checkout for session ' +
            sessionId +
            ': ' +
            (error instanceof Error ? error.message : String(error)),
        )
        continue
      }
      // 归档 worktree 后 DSH 会回收目录；已归档会话按最后目录补建正常归档后应有的 Checkout。
      try {
        canonical = await canonicalArchivedDirectory(current)
        allowMissingDirectory = true
      } catch (archivedError: unknown) {
        deps.ctx.logger.warn(
          'agentHub: cannot create checkout for session ' +
            sessionId +
            ': ' +
            (archivedError instanceof Error ? archivedError.message : String(archivedError)),
        )
        continue
      }
    }
    const worktreeCreated = worktree.created?.path === canonical ? worktree.created : undefined
    const owningEntry =
      workspaceEntry ??
      registryWorkspaces
        .filter((entry) => pathWithinWorkspace(entry.directory, canonical))
        .toSorted((left, right) => right.directory.length - left.directory.length)[0]
    const owningWorkspace = owningEntry?.workspace
    const kind: 'local' | 'worktree' =
      worktreeCreated !== undefined ||
      (owningEntry !== undefined && owningEntry.directory !== canonical)
        ? 'worktree'
        : 'local'
    // canonical 检查可能经历异步 I/O，创建前再读取一次归档状态。
    const archivedNow = new Set(
      (deps.ctx.get('workspaceRegistry')?.archivedSessionIds ?? []).map(String),
    ).has(sessionId)
    let checkout: CheckoutRecord
    try {
      checkout = await deps.createCheckout(
        {
          path: canonical,
          ...(owningWorkspace === undefined ? {} : { workspaceId: owningWorkspace.id }),
          ...(archivedNow ? { archived: true } : {}),
          ...(allowMissingDirectory ? { allowMissingDirectory: true } : {}),
          ...(kind === 'local' ? {} : { kind }),
        },
        sessionId,
      )
    } catch (error: unknown) {
      deps.ctx.logger.warn(
        'agentHub: failed to create checkout for session ' +
          sessionId +
          ': ' +
          (error instanceof Error ? error.message : String(error)),
      )
      continue
    }
    try {
      await deps.relations.bindSessionCheckout(sessionId, checkout.id, header.createdAt)
    } catch (error: unknown) {
      await deps.relations.deleteEmptyCheckout(checkout.id).catch(() => undefined)
      deps.ctx.logger.warn(
        'agentHub: failed to bind checkout for session ' +
          sessionId +
          ': ' +
          (error instanceof Error ? error.message : String(error)),
      )
    }
  }
}
