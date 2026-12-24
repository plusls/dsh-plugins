/** 客户端 Workspace 新建会话桥测试：原生新建接入 Hub Workspace 草稿，带作者意图的新建保留原生路径并排除 adapter 草稿。 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { installWorkspaceNewSessionBridge } from '../src/client/dsh-compat/workspace-new-session-bridge.ts'
import { HUB_ACTION_PATH } from '../src/client/api.ts'
import type { StartSessionOptions } from '@deepseek-ai/dsh-client-ui-workspace/client'

afterEach(() => {
  vi.unstubAllGlobals()
})

class FakeUiWorkspace {
  readonly startCalls: { readonly workspaceId: string | undefined; readonly options: unknown }[] =
    []
  startSession(workspaceId?: string, options?: StartSessionOptions) {
    this.startCalls.push({ workspaceId, options })
  }
  openSession() {}
  async connectWorkspace(): Promise<never> {
    throw new Error('unused')
  }
}

interface BridgeFixture {
  readonly workspace: FakeUiWorkspace
  readonly opened: string[]
  readonly errors: unknown[]
  readonly resets: string[]
  readonly requests: { readonly url: string; readonly body: unknown }[]
  readonly restore: () => void
}

function createFixture(
  options: { readonly failFetch?: boolean; readonly failOpen?: boolean } = {},
): BridgeFixture {
  const requests: { readonly url: string; readonly body: unknown }[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const body = init?.body
    if (typeof body !== 'string') throw new Error('expected JSON string body')
    requests.push({ url, body: JSON.parse(body) })
    if (options.failFetch === true) {
      return new Response(JSON.stringify({ error: 'hub unavailable' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ sessionId: 'draft-workspace-1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
  const workspace = new FakeUiWorkspace()
  const opened: string[] = []
  const errors: unknown[] = []
  const resets: string[] = []
  const sessions = {
    list: {
      getSnapshot: () => ({
        byId: {
          'session-current': { retainedBy: { mainView: 1 }, updatedAt: 5, blank: false },
          'session-recent': { retainedBy: {}, updatedAt: 100, blank: false },
          'session-blank': {
            retainedBy: {},
            updatedAt: 1,
            blank: true,
            cwd: '/repo/two',
            projectionValues: {},
          },
        },
      }),
    },
  }
  const workspaces = {
    list: {
      getSnapshot: () => ({
        items: [
          {
            workspaceId: 'workspace-1',
            path: '/repo/one',
            sessionIds: ['session-recent'],
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          {
            workspaceId: 'workspace-2',
            path: '/repo/two',
            sessionIds: ['session-current', 'session-blank'],
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        archivedSessionIds: [],
      }),
    },
  }
  const restore = installWorkspaceNewSessionBridge(
    workspace,
    sessions,
    workspaces,
    (sessionId) => {
      if (options.failOpen === true) throw new Error('open failed')
      opened.push(sessionId)
    },
    {
      isAdapterDraft: (sessionId) => sessionId === 'session-blank',
      resetDraftRuntime: async (sessionId) => {
        resets.push(sessionId)
      },
      onError: (caught) => {
        errors.push(caught)
      },
    },
  )
  return { workspace, opened, errors, resets, requests, restore }
}

describe('client workspace new session bridge', () => {
  it('routes plain native new session calls through the main-view Workspace draft', async () => {
    const fixture = createFixture()
    try {
      fixture.workspace.startSession()
      await vi.waitFor(() => {
        expect(fixture.opened).toEqual(['draft-workspace-1'])
      })
      fixture.workspace.startSession('workspace-2', { clearPreviousDraft: false })
      await vi.waitFor(() => {
        expect(fixture.requests).toHaveLength(2)
      })
      expect(fixture.requests).toEqual([
        {
          url: HUB_ACTION_PATH,
          body: {
            type: 'beginDraftSession',
            owner: { kind: 'workspace', workspaceId: 'workspace-2' },
          },
        },
        {
          url: HUB_ACTION_PATH,
          body: {
            type: 'beginDraftSession',
            owner: { kind: 'workspace', workspaceId: 'workspace-2' },
          },
        },
      ])
      expect(fixture.workspace.startCalls).toEqual([])
    } finally {
      fixture.restore()
    }
  })

  it('surfaces draft creation and openSession failures without creating a native session', async () => {
    const writeFail = createFixture({ failFetch: true })
    try {
      writeFail.workspace.startSession('workspace-2')
      await vi.waitFor(() => {
        expect(writeFail.errors).toHaveLength(1)
      })
      expect(writeFail.workspace.startCalls).toEqual([])
      expect(writeFail.opened).toEqual([])
    } finally {
      writeFail.restore()
    }

    const openFail = createFixture({ failOpen: true })
    try {
      openFail.workspace.startSession('workspace-2')
      await vi.waitFor(() => {
        expect(openFail.errors).toHaveLength(1)
      })
      expect(openFail.workspace.startCalls).toEqual([])
      expect(String(openFail.errors[0])).toMatch(/open failed/)
    } finally {
      openFail.restore()
    }
  })

  it('resets an adapter draft before native prompt reuse and keeps native options otherwise', async () => {
    const fixture = createFixture()
    try {
      fixture.workspace.startSession('workspace-2', { prompt: 'hello' })
      await vi.waitFor(() => {
        expect(fixture.workspace.startCalls).toHaveLength(1)
      })
      expect(fixture.resets).toEqual(['session-blank'])
      expect(fixture.workspace.startCalls[0]).toEqual({
        workspaceId: 'workspace-2',
        options: { prompt: 'hello' },
      })

      fixture.workspace.startSession('workspace-2', { agentPreset: 'release' })
      await vi.waitFor(() => {
        expect(fixture.workspace.startCalls).toHaveLength(2)
      })
      expect(fixture.resets).toEqual(['session-blank', 'session-blank'])
      expect(fixture.workspace.startCalls[1]?.workspaceId).toBe('workspace-2')
    } finally {
      fixture.restore()
    }
  })
})
