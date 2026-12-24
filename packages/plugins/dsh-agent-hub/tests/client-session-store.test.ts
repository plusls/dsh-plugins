/** 前端共享会话状态 store 回归测试：并发订阅合并、精确通知刷新与释放缓存条目。 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ISessions,
  SessionListState,
  SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { configureHubSession, type HubSessionState } from '../src/client/api.ts'
import { createMessageRevertController, isRevertableMessage } from '../src/client/message-revert.ts'
import {
  getHubSessionStateSnapshot,
  notifyHubEventsOpened,
  notifyHubSessionChanged,
  subscribeHubSessionState,
} from '../src/client/useHubSession.ts'

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + label)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

function sessionState(sessionId: string, status: HubSessionState['status']): HubSessionState {
  const base = {
    sessionId,
    adapterId: 'fake',
    workspaceId: null,
    selection: { model: 'fake-model', reasoningEffort: null },
    config: { model: 'fake-model', reasoningEffort: null, providerOptions: {} },
    capabilities: {
      steer: true,
      modelSwitch: true,
      modes: false,
      resume: true,
      fork: true,
      revertConversation: true,
      streaming: true,
      timeline: true,
      externalTools: true,
      commands: true,
      skills: true,
      listSessions: true,
      history: true,
      configure: true,
      archive: true,
      describeCatalog: true,
      inputs: ['text' as const, 'image' as const, 'file' as const],
    },
    revertableMessageIds: [],
  }
  if (status === 'cold') return { ...base, status: 'cold', parentSessionId: null, catalog: null }
  return {
    ...base,
    status,
    parentSessionId: null,
    catalog: {
      models: [],
      modes: [],
      providerOptionsSchema: { type: 'object', additionalProperties: true },
    },
  }
}

describe('hub session shared store', () => {
  it('dedupes concurrent subscribers and refreshes on matching session-changed notifications', async () => {
    const sessionId = 'hub-fake-store-1'
    let current = sessionState(sessionId, 'cold')
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(current), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const listenerA = vi.fn()
    const listenerB = vi.fn()
    const unsubscribeA = subscribeHubSessionState(sessionId, listenerA)
    const unsubscribeB = subscribeHubSessionState(sessionId, listenerB)
    try {
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await waitFor(
        () => getHubSessionStateSnapshot(sessionId).session?.status === 'cold',
        'cold session state',
      )
      expect(listenerA).toHaveBeenCalled()
      expect(listenerB).toHaveBeenCalled()

      notifyHubSessionChanged('hub-fake-other')
      expect(fetchMock).toHaveBeenCalledTimes(1)

      current = sessionState(sessionId, 'idle')
      notifyHubSessionChanged(sessionId)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      await waitFor(
        () => getHubSessionStateSnapshot(sessionId).session?.status === 'idle',
        'awakened session state',
      )

      current = sessionState(sessionId, 'running')
      notifyHubEventsOpened()
      expect(fetchMock).toHaveBeenCalledTimes(3)
      await waitFor(
        () => getHubSessionStateSnapshot(sessionId).session?.status === 'running',
        'reconnected state',
      )
    } finally {
      unsubscribeA()
      unsubscribeB()
    }
  })

  it('releases a session cache entry after its last subscriber unmounts', async () => {
    const sessionId = 'hub-fake-store-2'
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(sessionState(sessionId, 'idle')), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const unsubscribe = subscribeHubSessionState(sessionId, () => {})
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await waitFor(
      () => getHubSessionStateSnapshot(sessionId).session?.status === 'idle',
      'loaded session state',
    )
    unsubscribe()
    expect(getHubSessionStateSnapshot(sessionId).session).toBeUndefined()
    const unsubscribeAgain = subscribeHubSessionState(sessionId, () => {})
    expect(fetchMock).toHaveBeenCalledTimes(2)
    unsubscribeAgain()
  })

  it('exposes HTTP error status for session 404 responses', async () => {
    const sessionId = 'hub-fake-store-404'
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: 'session has no Agent Hub record: ' + sessionId,
            }),
            {
              status: 404,
              headers: { 'content-type': 'application/json' },
            },
          ),
      ),
    )
    const unsubscribe = subscribeHubSessionState(sessionId, () => {})
    try {
      await waitFor(() => !getHubSessionStateSnapshot(sessionId).loading, '404 session state')
      expect(getHubSessionStateSnapshot(sessionId)).toMatchObject({
        session: undefined,
        error: 'session has no Agent Hub record: ' + sessionId,
        errorStatus: 404,
      })
    } finally {
      unsubscribe()
    }
  })

  it('writes configure and model results into the shared store without another fetch', async () => {
    const sessionId = 'hub-fake-store-3'
    let current = sessionState(sessionId, 'idle')
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(current), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const listenerA = vi.fn()
    const listenerB = vi.fn()
    const unsubscribeA = subscribeHubSessionState(sessionId, listenerA)
    const unsubscribeB = subscribeHubSessionState(sessionId, listenerB)
    try {
      await waitFor(
        () => getHubSessionStateSnapshot(sessionId).session?.status === 'idle',
        'initial state',
      )
      expect(fetchMock).toHaveBeenCalledTimes(1)
      listenerA.mockClear()
      listenerB.mockClear()
      const updated = sessionState(sessionId, 'idle')
      if (updated.catalog === null) throw new Error('missing catalog')
      current = {
        ...updated,
        capabilities: { ...updated.capabilities, modes: true },
        catalog: { ...updated.catalog, modes: [{ id: 'plan', name: 'Plan' }] },
        config: { ...updated.config, mode: 'plan' },
      }
      await configureHubSession(sessionId, { mode: 'plan' })
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(getHubSessionStateSnapshot(sessionId).session?.config.mode).toBe('plan')
      expect(listenerA).toHaveBeenCalled()
      expect(listenerB).toHaveBeenCalled()
    } finally {
      unsubscribeA()
      unsubscribeB()
    }
  })
})

const revertSession = (): HubSessionState => sessionState('hub-fake-revert', 'idle')

describe('message revert availability', () => {
  it('requires a main Hub session with capability and a stored revertable message id', () => {
    const hub = { ...revertSession(), revertableMessageIds: ['message-1'] }
    expect(
      isRevertableMessage({
        origin: undefined,
        session: hub,
        messageId: 'message-1',
      }),
    ).toBe(true)
    expect(
      isRevertableMessage({
        origin: undefined,
        session: undefined,
        messageId: 'message-1',
      }),
    ).toBe(false)
    expect(
      isRevertableMessage({
        origin: 'subagent',
        session: hub,
        messageId: 'message-1',
      }),
    ).toBe(false)
    expect(
      isRevertableMessage({
        origin: 'side',
        session: hub,
        messageId: 'message-1',
      }),
    ).toBe(false)
    expect(
      isRevertableMessage({
        origin: undefined,
        session: hub,
        messageId: 'message-2',
      }),
    ).toBe(false)
    expect(
      isRevertableMessage({
        origin: undefined,
        session: { ...hub, capabilities: { ...hub.capabilities, revertConversation: false } },
        messageId: 'message-1',
      }),
    ).toBe(false)
  })
})

function sessionListState(
  viewed: string | undefined,
  listed: readonly string[] = [],
): SessionListState {
  const rows: [SessionId, SessionSummary][] = []
  const ids = new Set(listed)
  if (viewed !== undefined) ids.add(viewed)
  for (const value of ids) {
    const id = brandString<SessionId>(value)
    rows.push([
      id,
      {
        id,
        displayTitle: value,
        running: false,
        blank: false,
        retainedBy: viewed === value ? { mainView: 1 } : {},
        updatedAt: 0,
      },
    ])
  }
  return {
    ids: rows.map(([id]) => id),
    byId: Object.fromEntries(rows),
    phase: 'ready',
    projectionsBySession: {},
  }
}

function sessionListStore(initial: SessionListState): {
  readonly source: ISessions['list']
  set: (next: SessionListState) => void
} {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    source: {
      getSnapshot: () => snapshot,
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    set(next) {
      snapshot = next
      for (const listener of listeners) listener()
    },
  }
}

function revertChildResponse(childId: string): Response {
  return new Response(
    JSON.stringify({
      sessionId: childId,
      adapterId: 'fake',
      parentSessionId: null,
      status: 'idle',
    }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    },
  )
}

describe('message revert controller', () => {
  it('waits for the child to be listed and opens it while the main view stays on source', async () => {
    const sourceId = 'hub-fake-controller-source'
    const childId = 'hub-fake-controller-child'
    let resolveFetch: ((response: Response) => void) | undefined
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const store = sessionListStore(sessionListState(sourceId))
    const openSession = vi.fn()
    const notifyFailure = vi.fn()
    const controller = createMessageRevertController({
      sessions: { list: store.source },
      openSession,
      failureLabel: () => 'Action failed',
      notifyFailure,
    })
    try {
      const pending = controller.revert(sourceId, 'message-1')
      await waitFor(() => fetchMock.mock.calls.length === 1, 'revert request')
      expect(controller.reverting.getSnapshot().get(sourceId)).toBe('message-1')
      if (resolveFetch === undefined) throw new Error('missing fetch resolver')
      resolveFetch(revertChildResponse(childId))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(openSession).not.toHaveBeenCalled()
      store.set(sessionListState(sourceId, [childId]))
      await pending
      expect(openSession).toHaveBeenCalledWith(childId)
      expect(notifyFailure).not.toHaveBeenCalled()
      expect(controller.reverting.getSnapshot().size).toBe(0)
    } finally {
      controller.dispose()
    }
  })

  it('does not jump when the main view already moved to another session', async () => {
    const sourceId = 'hub-fake-controller-source-2'
    const childId = 'hub-fake-controller-child-2'
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => revertChildResponse(childId)),
    )
    const store = sessionListStore(sessionListState(sourceId))
    const openSession = vi.fn()
    const notifyFailure = vi.fn()
    const controller = createMessageRevertController({
      sessions: { list: store.source },
      openSession,
      failureLabel: () => 'Action failed',
      notifyFailure,
    })
    try {
      const pending = controller.revert(sourceId, 'message-1')
      store.set(sessionListState('other-session', [sourceId, childId]))
      await pending
      expect(openSession).not.toHaveBeenCalled()
      expect(notifyFailure).not.toHaveBeenCalled()
    } finally {
      controller.dispose()
    }
  })

  it('notifies failure when the revert request fails', async () => {
    const sourceId = 'hub-fake-controller-source-3'
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'boom' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    )
    const store = sessionListStore(sessionListState(sourceId))
    const openSession = vi.fn()
    const notifyFailure = vi.fn()
    const controller = createMessageRevertController({
      sessions: { list: store.source },
      openSession,
      failureLabel: () => 'Action failed',
      notifyFailure,
    })
    try {
      await controller.revert(sourceId, 'message-1')
      expect(openSession).not.toHaveBeenCalled()
      expect(notifyFailure).toHaveBeenCalledWith('Action failed: boom')
      expect(controller.reverting.getSnapshot().size).toBe(0)
    } finally {
      controller.dispose()
    }
  })
})
