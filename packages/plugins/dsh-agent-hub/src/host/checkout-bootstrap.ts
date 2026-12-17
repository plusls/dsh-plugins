/** 插件加载时扫描已存 Session 并为未绑定主会话恢复 Checkout 归属。 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import { sessionWorktreeFacts, type SessionWorktreeFacts } from './checkout-facts.ts'
import { HUB_SESSION_PREFIX } from '../shared/contract.ts'
import type { CheckoutRecord } from '../shared/schema/storage.ts'
import { sessionDirectoryFrom } from './session-directory.ts'
import {
  canonicalArchivedDirectory,
  canonicalExistingDirectory,
  pathWithinWorkspace,
} from './session-lifecycle-support.ts'
import type { RegisterCheckoutOptions } from './checkout-manager.ts'
import type { HubRelations } from './relations.ts'

export interface CheckoutBootstrapDeps {
  readonly ctx: Context
  readonly relations: HubRelations
  readonly createCheckout: (options: RegisterCheckoutOptions) => Promise<CheckoutRecord>
}

/**
 * 读取自动 Checkout 需要的 Session 事实：live 目录取 workingDirectory，
 * 冷目录取最后一条 workspace-root/change，并识别待创建 Checkout 记录。
 */
async function sessionFacts(ctx: Context, header: SessionHeader): Promise<{
  readonly cwd: string
  readonly started: boolean
  readonly worktree: SessionWorktreeFacts
} | undefined> {
  if (header.cwd === undefined || header.cwd.length === 0) return undefined
  const live = ctx.sessions.get(header.id)
  let events: readonly SessionEvent[]
  try {
    if (live === undefined) {
      const data = await ctx.sessionData.open(header.id, { mode: 'read' })
      events = await data.readEvents()
    } else {
      events = await live.readEvents()
    }
  } catch (error: unknown) {
    ctx.logger.warn('agentHub: reading session metadata failed for ' + String(header.id) + ': '
      + (error instanceof Error ? error.message : String(error)))
    return undefined
  }
  const cwd = sessionDirectoryFrom(ctx.get('workingDirectory'), header, events, live)
  if (cwd === undefined) return undefined
  return {
    cwd,
    started: events.some(event => event.type === 'turn/start'),
    worktree: sessionWorktreeFacts(events),
  }
}

/** 只在插件加载时扫描一次所有主 Session；没有 Checkout 关系的 Session 各建一个新 Checkout。 */
export async function runCheckoutBootstrap(deps: CheckoutBootstrapDeps): Promise<void> {
  let snapshots: readonly SessionPersistenceSnapshot[]
  try {
    snapshots = await deps.ctx.sessionPersistence.list()
  } catch (error: unknown) {
    deps.ctx.logger.warn('agentHub: listing sessions for checkout bootstrap failed: '
      + (error instanceof Error ? error.message : String(error)))
    return
  }
  const headers = new Map<string, SessionHeader>()
  const eventCounts = new Map<string, number | undefined>()
  for (const snapshot of snapshots) {
    const id = String(snapshot.header.id)
    headers.set(id, snapshot.header)
    eventCounts.set(id, snapshot.eventCount)
  }
  for (const session of deps.ctx.sessions.list()) headers.set(String(session.header.id), session.header)
  for (const [sessionId, header] of headers) {
    if (header.origin === 'subagent' || header.origin === 'side') continue
    // 非 hub- 且无 live 会话的零事件原生空白会话没有可恢复事实，直接跳过磁盘读取。
    if (!sessionId.startsWith(HUB_SESSION_PREFIX)
      && deps.ctx.sessions.get(header.id) === undefined
      && eventCounts.get(sessionId) === 0) continue
    // Checkout 归属绑定后即稳定：已绑定会话完全跳过，不检查目录、不回填 workspaceId。
    if (deps.relations.checkoutOfSession(sessionId) !== undefined) continue
    const typedSessionId = brandString<SessionId>(sessionId)
    const facts = await sessionFacts(deps.ctx, header)
    if (facts === undefined) continue
    const current = facts.cwd
    // 每次处理都读取当前 Workspace 注册表与归档状态，避免启动早期快照过期或为空。
    const registry = deps.ctx.get('workspaceRegistry')
    const archivedSessionIds = new Set((registry?.archivedSessionIds ?? []).map(String))
    // 待建外部会话的 SQLite 状态只在首轮入库，重启后未入库且未开始首轮的 hub-* 壳子直接归档。
    if (sessionId.startsWith(HUB_SESSION_PREFIX)
      && deps.relations.sessionRecord(sessionId) === undefined
      && !facts.started) {
      if (!archivedSessionIds.has(sessionId) && registry !== undefined) {
        try {
          await registry.archiveSession(typedSessionId)
        } catch (error: unknown) {
          deps.ctx.logger.warn('agentHub: failed to archive stale pending hub session ' + sessionId + ': '
            + (error instanceof Error ? error.message : String(error)))
        }
      }
      continue
    }
    // 未开始任何 turn 的空白主会话（无论是否归档）不创建空 Checkout。
    if (!facts.started) {
      continue
    }
    const workspace = registry?.list().find(candidate => candidate.sessionIds.includes(typedSessionId))
    let canonical: string
    let allowMissingDirectory = false
    try {
      canonical = await canonicalExistingDirectory(current)
    } catch (error: unknown) {
      if (!archivedSessionIds.has(sessionId)) {
        deps.ctx.logger.warn('agentHub: cannot create checkout for session ' + sessionId + ': '
          + (error instanceof Error ? error.message : String(error)))
        continue
      }
      // 归档 worktree 后 DSH 会回收目录；已归档会话按最后目录补建正常归档后应有的 Checkout。
      try {
        canonical = await canonicalArchivedDirectory(current)
        allowMissingDirectory = true
      } catch (archivedError: unknown) {
        deps.ctx.logger.warn('agentHub: cannot create checkout for session ' + sessionId + ': '
          + (archivedError instanceof Error ? archivedError.message : String(archivedError)))
        continue
      }
    }
    const worktreeCreated = facts.worktree.created?.path === canonical ? facts.worktree.created : undefined
    const owningWorkspace = workspace
      ?? registry?.list()
        .filter(candidate => pathWithinWorkspace(candidate.path, canonical))
        .toSorted((left, right) => right.path.length - left.path.length)[0]
    const kind: 'local' | 'worktree' = worktreeCreated !== undefined
      || (owningWorkspace !== undefined && owningWorkspace.path !== canonical)
      ? 'worktree'
      : 'local'
    // canonical 检查可能经历异步 I/O，创建前再读取一次归档状态。
    const archivedNow = new Set((deps.ctx.get('workspaceRegistry')?.archivedSessionIds ?? []).map(String)).has(sessionId)
    let checkout: CheckoutRecord
    try {
      checkout = await deps.createCheckout({
        path: canonical,
        ...owningWorkspace === undefined ? {} : { workspaceId: owningWorkspace.id },
        ...archivedNow ? { archived: true } : {},
        ...allowMissingDirectory ? { allowMissingDirectory: true } : {},
        ...kind === 'local' ? {} : { kind },
      })
    } catch (error: unknown) {
      deps.ctx.logger.warn('agentHub: failed to create checkout for session ' + sessionId + ': '
        + (error instanceof Error ? error.message : String(error)))
      continue
    }
    try {
      await deps.relations.bindSessionCheckout(sessionId, checkout.id, header.createdAt)
    } catch (error: unknown) {
      await deps.relations.removeCheckout(checkout.id).catch(() => undefined)
      deps.ctx.logger.warn('agentHub: failed to bind checkout for session ' + sessionId + ': '
        + (error instanceof Error ? error.message : String(error)))
    }
  }
}
