/** 客户端归属视图测试：侧栏隐藏、空白页 Workspace 查询、归属链路、写回保护与订阅生命周期。 */

import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  SessionListState,
  SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {
  SessionStatus,
  SessionStatusSnapshot,
} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { HubState } from '../src/shared/schema/hub.ts'
import {
  deriveDescendantRunning,
  installHubStatusBridge,
} from '../src/client/dsh-compat/hub-status-bridge.ts'
import { installHubViewBridge } from '../src/client/dsh-compat/hub-view-bridge.ts'
import { buildOwnershipProjection, ownershipPathParts } from '../src/client/ownership.ts'

interface FakeStore<T> {
  getSnapshot: () => T
  subscribe: (listener: () => void) => () => void
  set: (next: T) => void
  invalidate: () => void
}

function fakeStore<T>(initial: T, clone: (value: T) => T): FakeStore<T> {
  let current = initial
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of Array.from(listeners)) listener()
  }
  return {
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set: (next) => {
      current = next
      notify()
    },
    invalidate: () => {
      current = clone(current)
      notify()
    },
  }
}

function id(value: string): SessionId {
  return brandString<SessionId>(value)
}

function summary(sessionId: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: id(sessionId),
    displayTitle: sessionId,
    running: false,
    retainedBy: {},
    blank: false,
    updatedAt: 1,
    cwd: '/repo',
    ...overrides,
  }
}

function hubState(): HubState {
  return {
    adapters: [],
    agents: [],
    sessionAdapters: [],
    relations: { births: [], dependencies: [] },
    sessionGroups: [
      { sessionId: 'child', parentSessionId: 'root' },
      { sessionId: 'grandchild', parentSessionId: 'child' },
      { sessionId: 'blank-child', parentSessionId: 'root' },
    ],
    workspaces: [{ id: 'ws-1', path: '/repo', title: 'Project', sessionIds: ['root'] }],
    drafts: [
      {
        sessionId: 'agent-draft',
        runtime: { kind: 'dsh' },
        owner: { kind: 'agent', sessionId: 'grandchild' },
        config: null,
      },
      {
        sessionId: 'workspace-draft',
        runtime: { kind: 'dsh' },
        owner: { kind: 'workspace', workspaceId: 'ws-1' },
        config: null,
      },
    ],
  }
}

function sessionState(): SessionListState {
  const rows = [
    summary('root'),
    summary('child'),
    summary('grandchild'),
    summary('blank-child', { blank: true }),
    summary('agent-draft', { blank: true }),
    summary('workspace-draft', { blank: true }),
  ]
  return {
    ids: rows.map((row) => row.id),
    byId: Object.fromEntries(rows.map((row) => [row.id, row])) as Record<SessionId, SessionSummary>,
    phase: 'ready',
    projectionsBySession: {},
  }
}

function workspaceState(): WorkspaceSnapshot {
  const workspaceId = brandString<WorkspaceSnapshot['items'][number]['workspaceId']>('ws-1')
  const environmentId =
    brandString<WorkspaceSnapshot['items'][number]['defaultEnvironmentId']>('env-1')
  return {
    items: [
      {
        workspaceId,
        path: '/repo',
        title: 'Project',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        defaultEnvironmentId: environmentId,
        sessionIds: [id('root')],
      },
    ],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
  }
}

function cloneSessionState(state: SessionListState): SessionListState {
  return { ...state, ids: [...state.ids], byId: { ...state.byId } }
}

function cloneWorkspaceState(state: WorkspaceSnapshot): WorkspaceSnapshot {
  return {
    ...state,
    items: state.items.map((item) => ({ ...item, sessionIds: [...item.sessionIds] })),
  }
}

function createHubSource(initial: HubState) {
  let hub = initial
  const listeners = new Set<() => void>()
  return {
    source: {
      current: () => hub,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    replace: (next: HubState) => {
      hub = next
      for (const listener of Array.from(listeners)) listener()
    },
    listenerCount: () => listeners.size,
  }
}

describe('Hub client ownership view', () => {
  it('derives agent ownership chains and only hides group sessions and agent drafts', () => {
    const hub = hubState()
    const projection = buildOwnershipProjection(hub)
    expect([...projection.hiddenSessionIds].toSorted()).toEqual([
      'agent-draft',
      'blank-child',
      'child',
      'grandchild',
    ])
    expect(projection.inheritedWorkspaceBySession.get('agent-draft')).toBe('ws-1')
    expect(projection.inheritedWorkspaceBySession.get('grandchild')).toBe('ws-1')
    expect(projection.workspaceDraftBySession.get('workspace-draft')).toBe('ws-1')
    expect(projection.hubParentBySession.get('child')).toBe('root')
    expect(projection.hubParentBySession.get('agent-draft')).toBe('grandchild')

    const titles = new Map([
      ['root', 'Root task'],
      ['child', 'Child task'],
      ['grandchild', 'Grandchild task'],
    ])
    expect(
      ownershipPathParts(hub, 'agent-draft', (sessionId) => titles.get(sessionId), '(untitled)'),
    ).toEqual(['Project', 'Root task', 'Child task', 'Grandchild task'])
    expect(
      ownershipPathParts(
        hub,
        'agent-draft',
        (sessionId) => titles.get(sessionId),
        '(untitled)',
        () => 'Renamed',
      ),
    ).toEqual(['Renamed', 'Root task', 'Child task', 'Grandchild task'])
    expect(
      ownershipPathParts(
        hub,
        'workspace-draft',
        (sessionId) => titles.get(sessionId),
        '(untitled)',
      ),
    ).toBeUndefined()
  })

  it('hides sidebar sessions by summary visibility while preserving full ids and writeback', () => {
    const sessions = fakeStore(sessionState(), cloneSessionState)
    const workspaces = fakeStore(workspaceState(), cloneWorkspaceState)
    const hub = createHubSource(hubState())
    const restore = installHubViewBridge({ list: sessions }, { list: workspaces }, hub.source)
    try {
      const sessionSnapshot = sessions.getSnapshot()
      expect(sessionSnapshot.ids.map(String)).toEqual([
        'root',
        'child',
        'grandchild',
        'blank-child',
        'agent-draft',
        'workspace-draft',
      ])
      expect(sessionSnapshot.byId[id('root')]?.origin).toBeUndefined()
      for (const hidden of ['child', 'grandchild', 'blank-child', 'agent-draft']) {
        expect(sessionSnapshot.byId[id(hidden)]?.origin).toBe('subagent')
      }
      expect(sessionSnapshot.byId[id('child')]?.parentId).toBe(id('root'))
      expect(sessionSnapshot.byId[id('grandchild')]?.parentId).toBe(id('child'))
      expect(sessionSnapshot.byId[id('agent-draft')]?.parentId).toBe(id('grandchild'))
      expect(sessionSnapshot.byId[id('agent-draft')]?.blank).toBe(true)
      expect(sessionSnapshot.byId[id('workspace-draft')]?.blank).toBe(true)
      expect(sessions.getSnapshot()).toBe(sessionSnapshot)

      const workspace = workspaces.getSnapshot().items[0]!
      expect(workspace.sessionIds.map(String)).toEqual(['root'])
      expect(workspace.sessionIds.length).toBe(1)
      for (const hidden of ['child', 'grandchild', 'blank-child', 'agent-draft']) {
        expect(workspace.sessionIds.includes(id(hidden))).toBe(true)
      }
      expect(workspace.sessionIds.includes(id('workspace-draft'))).toBe(true)
      expect(workspace.sessionIds.includes(id('unknown'))).toBe(false)

      const beforeWrite = sessionSnapshot
      const childRow = beforeWrite.byId[id('child')]!
      sessions.set({
        ...beforeWrite,
        byId: {
          ...beforeWrite.byId,
          [childRow.id]: { ...childRow, retainedBy: { testSource: 1 } },
        },
      })
      expect(sessions.getSnapshot().byId[id('child')]?.origin).toBe('subagent')
      expect(sessions.getSnapshot().byId[id('child')]?.retainedBy).toEqual({ testSource: 1 })

      const notifications: string[] = []
      const offSessions = sessions.subscribe(() => notifications.push('sessions'))
      const offWorkspaces = workspaces.subscribe(() => notifications.push('workspaces'))
      hub.replace({
        ...hubState(),
        drafts: hubState().drafts.filter((draft) => draft.sessionId !== 'agent-draft'),
      })
      expect(sessions.getSnapshot().byId[id('agent-draft')]?.origin).toBeUndefined()
      expect(workspaces.getSnapshot().items[0]!.sessionIds.includes(id('agent-draft'))).toBe(false)
      expect(workspaces.getSnapshot().items[0]!.sessionIds.includes(id('workspace-draft'))).toBe(
        true,
      )
      expect(notifications).toEqual(['sessions', 'workspaces'])
      offSessions()
      offWorkspaces()
    } finally {
      restore()
    }
    expect(sessions.getSnapshot().ids.map(String)).toEqual([
      'root',
      'child',
      'grandchild',
      'blank-child',
      'agent-draft',
      'workspace-draft',
    ])
    expect(sessions.getSnapshot().byId[id('child')]?.origin).toBeUndefined()
    expect(sessions.getSnapshot().byId[id('child')]?.parentId).toBeUndefined()
    expect(sessions.getSnapshot().byId[id('child')]?.retainedBy).toEqual({ testSource: 1 })
    expect(sessions.getSnapshot().byId[id('agent-draft')]?.blank).toBe(true)
    expect(workspaces.getSnapshot().items[0]!.sessionIds.includes(id('agent-draft'))).toBe(false)
  })

  it('keeps subscribers attached across hub updates, uninstall and reinstall', () => {
    const sessions = fakeStore(sessionState(), cloneSessionState)
    const workspaces = fakeStore(workspaceState(), cloneWorkspaceState)
    const hub = createHubSource(hubState())
    const events: string[] = []
    const preSessions = sessions.subscribe(() => events.push('pre:sessions'))
    const preWorkspaces = workspaces.subscribe(() => events.push('pre:workspaces'))
    const restore = installHubViewBridge({ list: sessions }, { list: workspaces }, hub.source)
    const postSessions = sessions.subscribe(() => events.push('post:sessions'))
    const postWorkspaces = workspaces.subscribe(() => events.push('post:workspaces'))
    try {
      hub.replace(hubState())
      expect(events).toContain('pre:sessions')
      expect(events).toContain('post:sessions')
      expect(events).toContain('pre:workspaces')
      expect(events).toContain('post:workspaces')
    } finally {
      restore()
    }
    events.length = 0
    sessions.set(cloneSessionState(sessions.getSnapshot()))
    expect(events).toEqual(['pre:sessions', 'post:sessions'])
    events.length = 0
    const reinstall = installHubViewBridge({ list: sessions }, { list: workspaces }, hub.source)
    try {
      hub.replace(hubState())
      expect(events).toContain('pre:sessions')
      expect(events).toContain('post:sessions')
      expect(events).toContain('pre:workspaces')
      expect(events).toContain('post:workspaces')
    } finally {
      reinstall()
      preSessions()
      preWorkspaces()
      postSessions()
      postWorkspaces()
    }
  })

  it('propagates running state to every Hub ancestor for sidebar and Agents panel', () => {
    const idle: SessionStatus = {
      running: false,
      pendingInteraction: undefined,
      completionUnread: false,
      completionFailed: false,
    }
    const base: SessionStatusSnapshot = new Map([
      [id('root'), idle],
      [id('child'), { ...idle, completionUnread: true }],
      [id('grandchild'), { ...idle, running: true }],
    ])
    const projection = buildOwnershipProjection(hubState())
    const derived = deriveDescendantRunning(base, projection.hubParentBySession)
    expect(derived.get(id('root'))?.running).toBe(true)
    expect(derived.get(id('child'))?.running).toBe(true)
    expect(derived.get(id('child'))?.completionUnread).toBe(true)
    expect(derived.get(id('grandchild'))?.running).toBe(true)

    const status = fakeStore(base, (value) => new Map(value))
    const hub1 = createHubSource(hubState())
    const events: boolean[] = []
    const restore = installHubStatusBridge(status, hub1.source)
    let reinstall: (() => void) | undefined
    try {
      expect(status.getSnapshot().get(id('root'))?.running).toBe(true)
      const stopped = new Map(base)
      stopped.set(id('grandchild'), idle)
      status.set(stopped)
      expect(status.getSnapshot().get(id('root'))?.running).toBe(false)
      status.set(new Map(base))
      expect(status.getSnapshot().get(id('root'))?.running).toBe(true)
      const off = status.subscribe(() => {
        events.push(status.getSnapshot().get(id('root'))?.running === true)
      })
      hub1.replace({ ...hubState() })
      expect(events).toEqual([true])
      restore()
      expect(hub1.listenerCount()).toBe(0)
      events.length = 0
      status.set(new Map(base))
      expect(events).toEqual([false])

      const hub2 = createHubSource(hubState())
      reinstall = installHubStatusBridge(status, hub2.source)
      expect(status.getSnapshot().get(id('root'))?.running).toBe(true)
      events.length = 0
      hub2.replace({ ...hubState() })
      expect(events).toEqual([true])
      hub1.replace({ ...hubState() })
      expect(events).toEqual([true])
      off()
    } finally {
      restore()
      reinstall?.()
    }
  })
})
