/** Workspace 归档 hook：通过存储快照调用 adapter 原生 archive/unarchive。 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionActivity } from '@deepseek-ai/dsh-workspace'
import type { AdapterRegistry } from './adapter-registry.ts'
import type { LiveAgentPublisher } from './live-agent-publisher.ts'
import type { HubRelations } from './relations.ts'
import { sessionRuntimeOfRecord } from './session-runtime.ts'

export interface ArchiveHooksDeps {
  readonly ctx: Context
  readonly adapters: AdapterRegistry
  readonly publisher: LiveAgentPublisher
  readonly relations: HubRelations
}

export function registerArchiveHooks(deps: ArchiveHooksDeps): void {
  const { ctx, publisher } = deps
  ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
    const agent = publisher.hubAgent(sessionId)
    const activities = agent === undefined ? [] : await agent.harnessActivity()
    const rest = await next()
    if (activities.length === 0) return rest
    const own: SessionActivity = {
      kind: 'harness',
      items: activities.map((activity) => ({
        id: activity.id,
        ...(activity.label === undefined ? {} : { label: activity.label }),
      })),
    }
    return [own, ...rest]
  })
  ctx.on('workspace/session-stop', async ({ sessionId }) => {
    await publisher.hubAgent(sessionId)?.stopForArchive()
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
  const record = deps.relations.sessionRecord(String(sessionId))
  if (record === undefined) return
  const runtime = sessionRuntimeOfRecord(record)
  if (runtime.kind !== 'adapter') return
  const persistence = deps.relations.resumeHandleOf(String(sessionId))
  if (persistence === undefined) return
  const entry = deps.adapters.entry(runtime.adapterId)
  if (entry === undefined) {
    if (hook === 'unarchive') {
      throw new Error(
        'cannot unarchive: harness adapter ' +
          JSON.stringify(runtime.adapterId) +
          ' is not registered',
      )
    }
    deps.ctx.logger.warn(
      'agentHub: skipping native archive for ' + String(sessionId) + ': adapter is not registered',
    )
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
