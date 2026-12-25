/** 客户端 Workspace 新建会话桥测试：原生新建接入 Hub Workspace 草稿，带作者意图的新建与 Hero 切换按实际会话认领草稿。 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { installWorkspaceNewSessionBridge } from '../src/client/dsh-compat/workspace-new-session-bridge.ts'
import { HUB_ACTION_PATH } from '../src/client/api.ts'
import type { StartSessionOptions } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

afterEach(() => {
  vi.unstubAllGlobals()
})

interface FakeSessionRow {
  retainedBy: { readonly mainView?: number }
  readonly updatedAt: number
  readonly blank: boolean
}

class FakeUiWorkspace {
  readonly startCalls: { readonly workspaceId: string | undefined; readonly options: unknown }[] =
    []
  readonly openWorkspaceCalls: string[] = []
  openTargetId = 'session-blank'
  noopOpenWorkspace = false

  constructor(
    private readonly sessionState: { byId: Record<string, FakeSessionRow | undefined> },
  ) {}

  startSession(workspaceId?: string, options?: StartSessionOptions) {
    this.startCalls.push({ workspaceId, options })
    if (options !== undefined) {
      void this.openWorkspace(workspaceId ?? 'workspace-1', undefined, {})
    }
  }
  openSession() {}
  async openWorkspace(
    workspaceId: string,
    _beforeOpen?: (sessionId: SessionId) => void,
    _options?: { readonly agentPreset?: string },
  ): Promise<void> {
    this.openWorkspaceCalls.push(workspaceId)
    if (this.noopOpenWorkspace) return
    for (const row of Object.values(this.sessionState.byId)) {
      if (row === undefined) continue
      row.retainedBy = { ...row.retainedBy, mainView: 0 }
    }
    const target = this.sessionState.byId[this.openTargetId]
    if (target === undefined) throw new Error('missing open target')
    target.retainedBy = { ...target.retainedBy, mainView: 1 }
  }
}

interface BridgeFixture {
  readonly workspace: FakeUiWorkspace
  readonly opened: string[]
  readonly errors: unknown[]
  readonly claims: string[]
  readonly requests: { readonly url: string; readonly body: unknown }[]
  readonly restore: () => void
}

function createFixture(
  options: {
    readonly failFetch?: boolean
    readonly failOpen?: boolean
    readonly failClaim?: boolean
  } = {},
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
  const sessionState = {
    byId: {
      'session-current': { retainedBy: { mainView: 1 }, updatedAt: 5, blank: false },
      'session-recent': { retainedBy: {}, updatedAt: 100, blank: false },
      'session-blank': { retainedBy: {}, updatedAt: 1, blank: true },
    } satisfies Record<string, FakeSessionRow | undefined>,
  }
  const workspace = new FakeUiWorkspace(sessionState)
  const opened: string[] = []
  const errors: unknown[] = []
  const claims: string[] = []
  const sessions = {
    list: {
      getSnapshot: () => sessionState,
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
      claimNativeDraft: async (sessionId, workspaceId) => {
        if (options.failClaim === true) throw new Error('claim failed')
        claims.push(sessionId + '@' + workspaceId)
      },
      onError: (caught) => {
        errors.push(caught)
      },
    },
  )
  return { workspace, opened, errors, claims, requests, restore }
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
      expect(fixture.claims).toEqual([])
    } finally {
      fixture.restore()
    }
  })

  it('surfaces draft creation, open, and claim failures', async () => {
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

    const claimFail = createFixture({ failClaim: true })
    try {
      await claimFail.workspace.openWorkspace('workspace-2')
      expect(claimFail.errors).toHaveLength(1)
      expect(String(claimFail.errors[0])).toMatch(/claim failed/)
    } finally {
      claimFail.restore()
    }
  })

  it('claims the actually opened native session after new-session and Hero workspace switches', async () => {
    const fixture = createFixture()
    try {
      fixture.workspace.startSession('workspace-2', { prompt: 'hello' })
      await vi.waitFor(() => {
        expect(fixture.claims).toEqual(['session-blank@workspace-2'])
      })
      expect(fixture.workspace.startCalls[0]).toEqual({
        workspaceId: 'workspace-2',
        options: { prompt: 'hello' },
      })
      expect(fixture.requests).toEqual([])

      fixture.workspace.startSession('workspace-2', { agentPreset: 'release' })
      await vi.waitFor(() => {
        expect(fixture.claims).toHaveLength(2)
      })
      expect(fixture.workspace.startCalls[1]?.workspaceId).toBe('workspace-2')
      expect(fixture.workspace.openWorkspaceCalls).toEqual(['workspace-2', 'workspace-2'])

      fixture.workspace.openTargetId = 'session-recent'
      await fixture.workspace.openWorkspace('workspace-1')
      await vi.waitFor(() => {
        expect(fixture.claims.at(-1)).toBe('session-recent@workspace-1')
      })
      fixture.workspace.noopOpenWorkspace = true
      await fixture.workspace.openWorkspace('workspace-2')
      expect(fixture.claims).toHaveLength(3)
    } finally {
      fixture.restore()
    }
  })
})
