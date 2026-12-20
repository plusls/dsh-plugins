import { describe, expect, it } from 'vitest'
import type {
  SessionListState,
  SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  SessionStatus,
  SessionStatusSnapshot,
} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  attentionSessions,
  buildSidebarTree,
  checkoutDisplayTitle,
  hubSessionAdapter,
  hubSessionCold,
  sessionEntries,
} from '../src/client/hub-data.ts'
import { hubStateSchema } from '../src/shared/schema/hub.ts'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    workingDirectory: string | null
  }
}

function sid(value: string): SessionId {
  return brandString<SessionId>(value)
}

function row(
  id: string,
  options: {
    readonly title?: string
    readonly running?: boolean
    readonly blank?: boolean
    readonly origin?: SessionSummary['origin']
    readonly updatedAt?: number
  } = {},
): [SessionId, SessionSummary] {
  const sessionId = sid(id)
  return [
    sessionId,
    {
      id: sessionId,
      displayTitle: options.title ?? id,
      ...(options.title === undefined ? {} : { title: options.title }),
      running: options.running ?? false,
      blank: options.blank ?? false,
      ...(options.origin === undefined ? {} : { origin: options.origin }),
      retainedBy: {},
      updatedAt: options.updatedAt ?? 0,
    },
  ]
}

function list(...rows: [SessionId, SessionSummary][]): SessionListState {
  return {
    ids: rows.map(([id]) => id),
    byId: Object.fromEntries(rows),
    phase: 'ready',
    projectionsBySession: {},
  }
}

function pending(sessionId: SessionId, kind: string): SessionPendingInteraction {
  return { key: sessionId + ':' + kind, kind, sessionId }
}

function status(options: Partial<SessionStatus>): SessionStatus {
  return {
    running: options.running ?? false,
    pendingInteraction: options.pendingInteraction,
    completionUnread: options.completionUnread ?? false,
    completionFailed: options.completionFailed ?? false,
  }
}

const hub = hubStateSchema.parse({
  adapters: [],
  agents: [],
  sessionAdapters: [],
  relations: { births: [], dependencies: [] },
  workspaces: [{ id: 'workspace', path: '/workspace', title: 'Workspace', sessionIds: [] }],
  checkouts: [
    {
      id: 'checkout',
      path: '/workspace',
      title: 'Checkout',
      kind: 'local',
      archived: false,
      createdAt: 1,
      workspaceId: 'workspace',
      firstSessionId: 'waiting',
      sessionIds: ['waiting', 'running', 'idle', 'blank'],
    },
  ],
})

describe('sessionEntries', () => {
  it('sorts waiting, then running, then recently updated sessions', () => {
    const sessions = list(
      row('idle', { updatedAt: 100 }),
      row('running', { running: true, updatedAt: 10 }),
      row('waiting', { running: true, updatedAt: 1 }),
    )
    const statuses: SessionStatusSnapshot = new Map([
      [
        sid('waiting'),
        status({ running: true, pendingInteraction: pending(sid('waiting'), 'approval') }),
      ],
    ])
    const entries = sessionEntries(
      ['idle', 'running', 'waiting'],
      sessions,
      new Set(),
      new Set(),
      statuses,
    )
    expect(entries.map((entry) => entry.id)).toEqual(['waiting', 'running', 'idle'])
    expect(entries[0]).toMatchObject({ pendingInteraction: 'approval', running: true })
  })

  it('projects native unread and failure reminders', () => {
    const sessions = list(row('done'))
    const statuses: SessionStatusSnapshot = new Map([
      [sid('done'), status({ completionUnread: true, completionFailed: true })],
    ])
    const entries = sessionEntries(['done'], sessions, new Set(), new Set(), statuses)
    expect(entries[0]).toMatchObject({ unread: true, failed: true, pendingInteraction: undefined })
  })

  it('shows the projected working directory instead of the creation-time cwd', () => {
    const sessionId = sid('moved')
    const moved: [SessionId, SessionSummary] = [
      sessionId,
      {
        id: sessionId,
        displayTitle: 'moved',
        cwd: '/project',
        projectionValues: { workingDirectory: '/project/.agents/worktrees/w' },
        running: false,
        blank: false,
        retainedBy: {},
        updatedAt: 0,
      },
    ]
    const sessions: SessionListState = {
      ids: [sessionId],
      byId: Object.fromEntries([moved]),
      phase: 'ready',
      projectionsBySession: {},
    }
    const entries = sessionEntries(['moved'], sessions, new Set(), new Set(), new Map())
    expect(entries[0]?.cwd).toBe('/project/.agents/worktrees/w')
  })

  it('derives adapter labels and cold state for external hub sessions', () => {
    const hubWithAdapter = hubStateSchema.parse({
      adapters: [
        {
          id: 'fake',
          type: 'fake',
          displayName: 'Fake Harness',
          status: { available: true, warnings: [], info: [] },
          capabilities: {
            steer: false,
            modelSwitch: false,
            modes: false,
            resume: false,
            fork: false,
            revertConversation: false,
            streaming: false,
            timeline: false,
            externalTools: false,
            commands: false,
            skills: false,
            listSessions: false,
            history: false,
            configure: false,
            archive: false,
            describeCatalog: false,
            inputs: [],
          },
        },
      ],
      agents: [
        {
          sessionId: 'hub-fake-live',
          adapterId: 'fake',
          checkoutId: 'checkout',
          status: 'idle',
          title: null,
          model: null,
          cwd: '/workspace',
          createdBy: null,
        },
      ],
      sessionAdapters: [
        { sessionId: 'hub-fake-live', adapterType: 'fake-type', adapterId: 'fake' },
        { sessionId: 'hub-fake-cold', adapterType: 'fake-type', adapterId: 'fake' },
        { sessionId: 'custom-adapter-id', adapterType: 'fake-type', adapterId: 'fake' },
      ],
      relations: { births: [], dependencies: [] },
      workspaces: [{ id: 'workspace', path: '/workspace', title: 'Workspace', sessionIds: [] }],
      checkouts: [
        {
          id: 'checkout',
          path: '/workspace',
          title: 'Checkout',
          kind: 'local',
          archived: false,
          createdAt: 1,
          workspaceId: 'workspace',
          firstSessionId: 'hub-fake-live',
          sessionIds: ['hub-fake-live', 'hub-fake-cold'],
        },
      ],
    })
    const sessions = list(row('hub-fake-live'), row('hub-fake-cold'), row('native'))
    const entries = sessionEntries(
      ['hub-fake-live', 'hub-fake-cold', 'native'],
      sessions,
      new Set(),
      new Set(),
      new Map(),
      hubWithAdapter,
    )
    expect(entries.find((entry) => entry.id === 'hub-fake-live')).toMatchObject({
      adapterId: 'fake',
      adapterLabel: 'Fake Harness',
      cold: false,
    })
    expect(entries.find((entry) => entry.id === 'hub-fake-cold')).toMatchObject({
      adapterId: 'fake',
      adapterLabel: 'Fake Harness',
      cold: true,
    })
    expect(entries.find((entry) => entry.id === 'native')).toMatchObject({ cold: false })
    expect(entries.find((entry) => entry.id === 'native')).not.toHaveProperty('adapterLabel')
    expect(hubSessionAdapter(hubWithAdapter, 'hub-fake-cold')).toEqual({
      adapterType: 'fake-type',
      adapterId: 'fake',
      adapterLabel: 'Fake Harness',
    })
    expect(hubSessionAdapter(hubWithAdapter, 'custom-adapter-id')).toEqual({
      adapterType: 'fake-type',
      adapterId: 'fake',
      adapterLabel: 'Fake Harness',
    })
    expect(hubSessionAdapter(hubWithAdapter, 'hub-fake-unknown')).toBeUndefined()
    expect(hubSessionCold(hubWithAdapter, 'hub-fake-live')).toBe(false)
    expect(hubSessionCold(hubWithAdapter, 'hub-fake-cold')).toBe(true)
    expect(hubSessionCold(hubWithAdapter, 'native')).toBe(false)
    expect(hubSessionCold(undefined, 'hub-fake-cold')).toBe(false)
  })
})

describe('attentionSessions', () => {
  it('collects waiting sessions from every main checkout session and excludes subagent, side, archived and blank rows', () => {
    const sessions = list(
      row('waiting', { running: true, updatedAt: 5 }),
      row('running', { running: true, updatedAt: 4 }),
      row('idle', { updatedAt: 3 }),
      row('blank', { blank: true, updatedAt: 2 }),
      row('subagent', { origin: 'subagent', running: true, updatedAt: 1 }),
      row('side', { origin: 'side', running: true, updatedAt: 1 }),
      row('archived', { running: true, updatedAt: 1 }),
    )
    const statuses: SessionStatusSnapshot = new Map([
      [
        sid('waiting'),
        status({ running: true, pendingInteraction: pending(sid('waiting'), 'question') }),
      ],
    ])
    const attention = attentionSessions(hub, sessions, new Set([sid('archived')]), statuses)
    expect(attention.waiting.map((entry) => entry.id)).toEqual(['waiting'])
    expect(attention.waiting[0]).toMatchObject({
      checkoutTitle: 'Checkout',
      pendingInteraction: 'question',
    })
    expect(attention.running.map((entry) => entry.id)).toEqual(['running'])
  })

  it('returns discriminated waiting and running attention entries without empty interaction sentinels', () => {
    const sessions = list(row('waiting', { running: true }), row('running', { running: true }))
    const statuses: SessionStatusSnapshot = new Map([
      [
        sid('waiting'),
        status({ running: true, pendingInteraction: pending(sid('waiting'), 'approval') }),
      ],
    ])
    const attention = attentionSessions(hub, sessions, new Set(), statuses)
    expect(attention.waiting[0]).toMatchObject({
      id: 'waiting',
      state: 'waiting',
      pendingInteraction: 'approval',
    })
    expect(attention.running[0]).toMatchObject({ id: 'running', state: 'running' })
    expect(attention.running[0]).not.toHaveProperty('pendingInteraction')
  })
})

describe('buildSidebarTree aggregation', () => {
  it('counts waiting and running sessions on checkout and workspace rows', () => {
    const sessions = list(row('waiting'), row('running', { running: true }), row('idle'))
    const statuses: SessionStatusSnapshot = new Map([
      [sid('waiting'), status({ pendingInteraction: pending(sid('waiting'), 'plan-review') })],
    ])
    const tree = buildSidebarTree(hub, sessions, new Set(), new Set(), statuses)
    expect(tree.workspaces[0]).toMatchObject({ waitingCount: 1, runningCount: 1 })
    expect(tree.workspaces[0]?.checkouts[0]).toMatchObject({ waitingCount: 1, runningCount: 1 })
  })
})

describe('checkoutDisplayTitle', () => {
  const titled = list(
    row('first', { title: 'First session title' }),
    row('second', { title: 'Second session title' }),
  )

  it('prefers explicit titles', () => {
    expect(
      checkoutDisplayTitle(
        { title: 'Manual', path: '/work/project', firstSessionId: 'first' },
        titled,
      ),
    ).toBe('Manual')
  })

  it('follows the first created session title and falls back to the path basename', () => {
    expect(
      checkoutDisplayTitle({ title: null, path: '/work/project', firstSessionId: 'first' }, titled),
    ).toBe('First session title')
    expect(
      checkoutDisplayTitle(
        { title: null, path: '/work/project', firstSessionId: 'missing' },
        titled,
      ),
    ).toBe('project')
    expect(
      checkoutDisplayTitle({ title: null, path: '/work/project', firstSessionId: 'first' }),
    ).toBe('project')
  })

  it('uses checkout display title in attention metadata', () => {
    const followingHub = hubStateSchema.parse({
      ...hub,
      checkouts: [
        {
          ...hub.checkouts[0],
          title: null,
          firstSessionId: 'running',
          sessionIds: ['running'],
        },
      ],
    })
    const attention = attentionSessions(
      followingHub,
      list(row('running', { running: true, title: 'Running session title' })),
      new Set(),
      new Map(),
    )
    expect(attention.running[0]?.checkoutTitle).toBe('Running session title')
  })
})
