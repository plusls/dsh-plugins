/** Workspace 归档 hook：通过存储快照调用 adapter 原生 archive/unarchive。 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionActivity } from '@deepseek-ai/dsh-workspace'
import { HUB_SESSION_PREFIX } from '../shared/contract.ts'
import type { AdapterRegistry } from './adapter-registry.ts'
import type { SessionLifecycle } from './session-lifecycle.ts'
import { readStoredSession } from './session-snapshot.ts'
import { persistenceOf, sessionRecordOf } from './records.ts'

export interface ArchiveHooksDeps {
  readonly ctx: Context
  readonly adapters: AdapterRegistry
  readonly lifecycle: SessionLifecycle
}

export function registerArchiveHooks(deps: ArchiveHooksDeps): void {
  const { ctx, lifecycle } = deps
  ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
    const agent = lifecycle.hubAgent(sessionId)
    const activities = agent === undefined ? [] : await agent.harnessActivity()
    const rest = await next()
    if (activities.length === 0) return rest
    const own: SessionActivity = {
      kind: 'harness',
      items: activities.map(activity => ({
        id: activity.id,
        ...activity.label === undefined ? {} : { label: activity.label },
      })),
    }
    return [own, ...rest]
  })
  ctx.on('workspace/session-stop', async ({ sessionId }) => {
    await lifecycle.hubAgent(sessionId)?.stopForArchive()
  })
  ctx.on('workspace/session-archived', async ({ sessionId }) => {
    await runArchiveHook(deps, sessionId, 'archive')
  })
  ctx.on('workspace/session-unarchiving', async ({ sessionId }) => {
    await runArchiveHook(deps, sessionId, 'unarchive')
  })
}

async function runArchiveHook(
  deps: ArchiveHooksDeps,
  sessionId: SessionId,
  hook: 'archive' | 'unarchive',
): Promise<void> {
  if (!String(sessionId).startsWith(HUB_SESSION_PREFIX)) return
  const { events } = await readStoredSession(deps.ctx, sessionId)
  const record = sessionRecordOf(events)
  if (record === undefined) {
    if (hook === 'unarchive') throw new Error('session has no Agent Hub record: ' + String(sessionId))
    return
  }
  const persistence = persistenceOf(events)
  if (persistence === undefined) return
  const entry = deps.adapters.entry(record.adapterId)
  if (entry === undefined) {
    if (hook === 'unarchive') {
      throw new Error('cannot unarchive: harness adapter ' + JSON.stringify(record.adapterId) + ' is not registered')
    }
    deps.ctx.logger.warn('agentHub: skipping native archive for ' + String(sessionId) + ': adapter is not registered')
    return
  }
  if (!entry.info.capabilities.archive) return
  if (hook === 'archive') {
    if (entry.adapter.archive === undefined) throw new Error('adapter has no archive method')
    await entry.adapter.archive(persistence)
  } else {
    if (entry.adapter.unarchive === undefined) throw new Error('adapter has no unarchive method')
    await entry.adapter.unarchive(persistence)
  }
}
