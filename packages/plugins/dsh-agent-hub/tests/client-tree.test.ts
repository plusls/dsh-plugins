import { describe, expect, it } from 'vitest'
import type {
  SessionListState,
  SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { buildSidebarTree } from '../src/client/hub-data.ts'
import { hubStateSchema } from '../src/shared/schema/hub.ts'

function sid(value: string): SessionId {
  return brandString<SessionId>(value)
}

function session(id: string, title: string): [SessionId, SessionSummary] {
  const sessionId = sid(id)
  return [
    sessionId,
    {
      id: sessionId,
      displayTitle: title,
      running: false,
      blank: false,
      retainedBy: {},
      updatedAt: 0,
    },
  ]
}

const sessions: SessionListState = {
  ids: [sid('active'), sid('archived')],
  byId: Object.fromEntries([session('active', 'Active'), session('archived', 'Archived')]),
  phase: 'ready',
  projectionsBySession: {},
}

function hubWith(archivedCheckout: boolean) {
  return hubStateSchema.parse({
    adapters: [],
    agents: [],
    sessionAdapters: [],
    relations: { births: [], dependencies: [] },
    workspaces: [{ id: 'workspace', path: '/workspace', title: 'Workspace', sessionIds: [] }],
    checkouts: [
      {
        id: 'single',
        path: '/workspace',
        title: 'Single',
        kind: 'local',
        archived: false,
        createdAt: 1,
        workspaceId: 'workspace',
        firstSessionId: 'active',
        sessionIds: ['active'],
      },
      {
        id: 'archived-only',
        path: '/workspace',
        title: 'Archived only',
        kind: 'local',
        archived: false,
        createdAt: 2,
        workspaceId: 'workspace',
        firstSessionId: 'archived',
        sessionIds: ['archived'],
      },
      {
        id: 'empty',
        path: '/workspace',
        title: 'Empty',
        kind: 'local',
        archived: false,
        createdAt: 3,
        workspaceId: 'workspace',
        firstSessionId: 'empty-session',
        sessionIds: [],
      },
      {
        id: 'archived-checkout',
        path: '/workspace',
        title: 'Archived checkout',
        kind: 'local',
        archived: archivedCheckout,
        createdAt: 4,
        workspaceId: 'workspace',
        firstSessionId: 'archived-checkout-session',
        sessionIds: [],
      },
    ],
  })
}

describe('buildSidebarTree', () => {
  it('keeps empty checkouts visible and filters archived sessions from their children', () => {
    const tree = buildSidebarTree(
      hubWith(false),
      sessions,
      new Set([sid('archived')]),
      new Set([sid('active')]),
      new Map(),
    )
    expect(tree.workspaces[0]?.checkouts.map((group) => group.checkout.id)).toEqual([
      'single',
      'archived-only',
      'empty',
      'archived-checkout',
    ])
    expect(tree.workspaces[0]?.checkouts[1]?.sessions).toEqual([])
    expect(tree.workspaces[0]?.checkouts[0]?.sessions.map((entry) => entry.id)).toEqual(['active'])
  })

  it('uses native pending interaction and running status over the list baseline', () => {
    const interaction: SessionPendingInteraction = {
      key: 'active:approval',
      kind: 'approval',
      sessionId: sid('active'),
    }
    const statuses: SessionStatusSnapshot = new Map([
      [
        sid('active'),
        {
          running: true,
          pendingInteraction: interaction,
          completionUnread: false,
          completionFailed: false,
        },
      ],
    ])
    const tree = buildSidebarTree(
      hubWith(false),
      sessions,
      new Set([sid('archived')]),
      new Set([sid('active')]),
      statuses,
    )
    expect(tree.workspaces[0]?.checkouts[0]?.sessions[0]).toMatchObject({
      id: 'active',
      running: true,
      pendingInteraction: 'approval',
    })
  })

  it('hides a checkout after its own archive flag is set', () => {
    const tree = buildSidebarTree(
      hubWith(true),
      sessions,
      new Set([sid('archived')]),
      new Set([sid('active')]),
      new Map(),
    )
    expect(tree.workspaces[0]?.checkouts.map((group) => group.checkout.id)).toEqual([
      'single',
      'archived-only',
      'empty',
    ])
  })

  it('omits workspaces without visible checkouts', () => {
    const hub = hubStateSchema.parse({
      adapters: [],
      agents: [],
      sessionAdapters: [],
      relations: { births: [], dependencies: [] },
      workspaces: [
        { id: 'hidden', path: '/hidden', title: 'Hidden', sessionIds: [] },
        { id: 'shown', path: '/workspace', title: 'Workspace', sessionIds: [] },
      ],
      checkouts: [
        {
          id: 'archived',
          path: '/hidden',
          title: 'Archived',
          kind: 'local',
          archived: true,
          createdAt: 1,
          workspaceId: 'hidden',
          firstSessionId: 'archived-session',
          sessionIds: [],
        },
        {
          id: 'visible',
          path: '/workspace',
          title: 'Visible',
          kind: 'local',
          archived: false,
          createdAt: 2,
          workspaceId: 'shown',
          firstSessionId: 'visible-session',
          sessionIds: [],
        },
      ],
    })
    const tree = buildSidebarTree(hub, sessions, new Set(), new Set(), new Map())
    expect(tree.workspaces.map((group) => group.id)).toEqual(['shown'])
  })
})
