/** 客户端会话目录等待、提交后导航判断与本地草稿记忆测试。 */

import { describe, expect, it } from 'vitest'
import type {
  SessionListState,
  SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  draftOfSession,
  forgetHubDraft,
  forgetUsedDrafts,
  rememberHubDraft,
} from '../src/client/hub-data.ts'
import {
  stillAwaitingCommittedSession,
  waitForSessionListed,
  type SessionCatalogSource,
} from '../src/client/session-catalog.ts'
import type { HubDraftSessionView } from '../src/shared/schema/hub.ts'

function createListSource() {
  const state: { byId: SessionListState['byId'] } = { byId: {} }
  const listeners = new Set<() => void>()
  const rows: Record<string, unknown> = state.byId
  const source: SessionCatalogSource = {
    list: {
      getSnapshot: () => state,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
  }
  return {
    source,
    add: (sessionId: string) => {
      rows[sessionId] = {}
      for (const listener of listeners) listener()
    },
    listenerCount: () => listeners.size,
  }
}

function listOf(
  entries: readonly (readonly [SessionId, SessionSummary['retainedBy']])[],
): Pick<SessionListState, 'byId'> {
  const byId: Record<SessionId, SessionSummary> = {}
  for (const [id, retainedBy] of entries) {
    byId[id] = {
      id,
      displayTitle: id,
      running: false,
      retainedBy,
      blank: false,
      updatedAt: 0,
    }
  }
  return { byId }
}

function pendingRefreshSource(fixture: ReturnType<typeof createListSource>): SessionCatalogSource {
  return {
    ...fixture.source,
    refresh: () => new Promise<void>(() => {}),
  }
}

describe('client session catalog wait', () => {
  it('resolves when the session is already listed or appears after refresh or push', async () => {
    const ready = createListSource()
    const readyId = brandString<SessionId>('session-ready')
    ready.add(readyId)
    await expect(waitForSessionListed(ready.source, readyId)).resolves.toBe(true)
    expect(ready.listenerCount()).toBe(0)

    const refreshed = createListSource()
    const refreshedId = brandString<SessionId>('session-refreshed')
    let refreshes = 0
    const source: SessionCatalogSource = {
      ...refreshed.source,
      refresh: async () => {
        refreshes += 1
        refreshed.add(refreshedId)
      },
    }
    await expect(waitForSessionListed(source, refreshedId)).resolves.toBe(true)
    expect(refreshes).toBe(1)
    expect(refreshed.listenerCount()).toBe(0)

    const pushed = createListSource()
    const pushedId = brandString<SessionId>('session-pushed')
    const waiting = waitForSessionListed(pushed.source, pushedId)
    expect(pushed.listenerCount()).toBe(1)
    pushed.add(pushedId)
    await expect(waiting).resolves.toBe(true)
    expect(pushed.listenerCount()).toBe(0)
  })

  it('does not let a pending refresh block list updates, leave, abort, or timeout', async () => {
    const pushed = createListSource()
    const pushedId = brandString<SessionId>('session-pushed-during-refresh')
    const waiting = waitForSessionListed(pendingRefreshSource(pushed), pushedId)
    pushed.add(pushedId)
    await expect(waiting).resolves.toBe(true)
    expect(pushed.listenerCount()).toBe(0)

    const left = createListSource()
    const leftId = brandString<SessionId>('session-left-during-refresh')
    let active = true
    const leftWait = waitForSessionListed(pendingRefreshSource(left), leftId, {
      isActive: () => active,
    })
    active = false
    left.add(leftId)
    await expect(leftWait).resolves.toBe(false)
    expect(left.listenerCount()).toBe(0)

    const aborted = createListSource()
    const controller = new AbortController()
    const abortedWait = waitForSessionListed(
      pendingRefreshSource(aborted),
      brandString<SessionId>('session-abort-during-refresh'),
      { signal: controller.signal },
    )
    controller.abort()
    await expect(abortedWait).resolves.toBe(false)
    expect(aborted.listenerCount()).toBe(0)

    const timedOut = createListSource()
    await expect(
      waitForSessionListed(
        pendingRefreshSource(timedOut),
        brandString<SessionId>('session-missing-during-refresh'),
        { timeoutMs: 10 },
      ),
    ).rejects.toThrow(/session did not appear in session list/)
    expect(timedOut.listenerCount()).toBe(0)
  })

  it('keeps waiting when a dirty shell was archived and the main view was cleared', () => {
    const draftId = brandString<SessionId>('session-draft')
    const otherId = brandString<SessionId>('session-other')
    expect(stillAwaitingCommittedSession(listOf([[draftId, { mainView: 1 }]]), [], draftId)).toBe(
      true,
    )
    expect(
      stillAwaitingCommittedSession(listOf([[otherId, { mainView: 1 }]]), [draftId], draftId),
    ).toBe(false)
    expect(stillAwaitingCommittedSession(listOf([]), [draftId], draftId)).toBe(true)
    expect(stillAwaitingCommittedSession(listOf([]), [], draftId)).toBe(false)
  })
})

describe('client local draft memory', () => {
  it('tracks pending local drafts until commit or the session leaves blank', () => {
    const local: HubDraftSessionView = {
      sessionId: 'session-local-draft',
      runtime: { kind: 'adapter', adapterId: 'fake-a' },
      owner: { kind: 'workspace', workspaceId: 'workspace-1' },
      config: null,
    }
    rememberHubDraft(local)
    expect(draftOfSession(undefined, local.sessionId)).toEqual(local)
    forgetHubDraft(local.sessionId)
    expect(draftOfSession(undefined, local.sessionId)).toBeUndefined()

    const used: HubDraftSessionView = {
      sessionId: 'session-used-draft',
      runtime: { kind: 'dsh' },
      owner: { kind: 'workspace', workspaceId: 'workspace-1' },
      config: null,
    }
    rememberHubDraft(used)
    forgetUsedDrafts({ [used.sessionId]: { blank: true } })
    expect(draftOfSession(undefined, used.sessionId)).toEqual(used)
    forgetUsedDrafts({ [used.sessionId]: { blank: false } })
    expect(draftOfSession(undefined, used.sessionId)).toBeUndefined()
  })
})
