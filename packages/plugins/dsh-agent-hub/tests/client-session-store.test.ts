/** 前端共享会话状态 store 回归测试：并发订阅合并、精确通知刷新与释放缓存条目。 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { configureHubSession, type HubSessionState } from '../src/client/api.ts'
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
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

function sessionState(sessionId: string, status: HubSessionState['status']): HubSessionState {
  return {
    sessionId,
    adapterId: 'fake',
    status,
    selection: { model: 'fake-model' },
    config: { model: 'fake-model', providerOptions: {} },
    capabilities: {
      steer: true,
      modelSwitch: true,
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
      outputSchema: false,
      describeCatalog: true,
      inputs: ['text', 'image', 'file'],
    },
  }
}

describe('hub session shared store', () => {
  it('dedupes concurrent subscribers and refreshes on matching session-changed notifications', async () => {
    const sessionId = 'hub-fake-store-1'
    let current = sessionState(sessionId, 'cold')
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(current), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const listenerA = vi.fn()
    const listenerB = vi.fn()
    const unsubscribeA = subscribeHubSessionState(sessionId, listenerA)
    const unsubscribeB = subscribeHubSessionState(sessionId, listenerB)
    try {
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await waitFor(() => getHubSessionStateSnapshot(sessionId).session?.status === 'cold', 'cold session state')
      expect(listenerA).toHaveBeenCalled()
      expect(listenerB).toHaveBeenCalled()

      notifyHubSessionChanged('hub-fake-other')
      expect(fetchMock).toHaveBeenCalledTimes(1)

      current = sessionState(sessionId, 'idle')
      notifyHubSessionChanged(sessionId)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      await waitFor(() => getHubSessionStateSnapshot(sessionId).session?.status === 'idle', 'awakened session state')

      current = sessionState(sessionId, 'running')
      notifyHubEventsOpened()
      expect(fetchMock).toHaveBeenCalledTimes(3)
      await waitFor(() => getHubSessionStateSnapshot(sessionId).session?.status === 'running', 'reconnected state')
    } finally {
      unsubscribeA()
      unsubscribeB()
    }
  })

  it('releases a session cache entry after its last subscriber unmounts', async () => {
    const sessionId = 'hub-fake-store-2'
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(sessionState(sessionId, 'idle')), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const unsubscribe = subscribeHubSessionState(sessionId, () => {})
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await waitFor(() => getHubSessionStateSnapshot(sessionId).session?.status === 'idle', 'loaded session state')
    unsubscribe()
    expect(getHubSessionStateSnapshot(sessionId).session).toBeUndefined()
    const unsubscribeAgain = subscribeHubSessionState(sessionId, () => {})
    expect(fetchMock).toHaveBeenCalledTimes(2)
    unsubscribeAgain()
  })

  it('writes configure and model results into the shared store without another fetch', async () => {
    const sessionId = 'hub-fake-store-3'
    let current = sessionState(sessionId, 'idle')
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(current), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const listenerA = vi.fn()
    const listenerB = vi.fn()
    const unsubscribeA = subscribeHubSessionState(sessionId, listenerA)
    const unsubscribeB = subscribeHubSessionState(sessionId, listenerB)
    try {
      await waitFor(() => getHubSessionStateSnapshot(sessionId).session?.status === 'idle', 'initial state')
      expect(fetchMock).toHaveBeenCalledTimes(1)
      listenerA.mockClear()
      listenerB.mockClear()
      current = {
        ...sessionState(sessionId, 'idle'),
        config: { model: 'fake-model', mode: 'plan', providerOptions: {} },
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
