import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import * as plugin from '../src/index.ts'
import {
  applyAutoDefault,
  hasPermissionEvent,
  type AutoDefaultState,
  type NewSessionCandidate,
  type NewSessionHeader,
} from '../src/index.ts'

interface Outcome {
  readonly selected: string[]
  readonly warnings: string[]
}

interface RunOptions {
  available?: boolean
  hasExplicitPermission?: boolean
  selectError?: Error
  state?: AutoDefaultState
}

function run(
  candidate: NewSessionCandidate,
  options: RunOptions = {},
): Outcome & { state: AutoDefaultState } {
  const selected: string[] = []
  const warnings: string[] = []
  const state = options.state ?? { unavailableWarned: false }
  applyAutoDefault(
    candidate,
    options.hasExplicitPermission ?? false,
    {
      available: options.available ?? true,
      select: () => {
        if (options.selectError !== undefined) throw options.selectError
        selected.push('auto')
      },
      warn: (message) => {
        warnings.push(message)
      },
    },
    state,
  )
  return { selected, warnings, state }
}

interface LoggedEvent {
  readonly type: string
  readonly data?: unknown
}

function makeSession(
  initial: readonly LoggedEvent[] = [],
  header: NewSessionHeader = { isSeeded: false },
) {
  const events = [...initial]
  return {
    header,
    get seq() {
      return events.length
    },
    readEvents: async () => events.slice(),
  }
}

const fresh: NewSessionCandidate = { source: 'startup', header: { isSeeded: false } }

describe('hasPermissionEvent', () => {
  it.each(['permission/preset', 'sandbox/mode', 'approval/policy'])(
    'detects an existing %s event',
    (type) => {
      expect(hasPermissionEvent([{ type: 'turn/start' }, { type }])).toBe(true)
    },
  )

  it('returns false for an empty or unrelated log', () => {
    expect(hasPermissionEvent([])).toBe(false)
    expect(hasPermissionEvent([{ type: 'session/title' }, { type: 'turn/start' }])).toBe(false)
  })
})

describe('applyAutoDefault', () => {
  it('selects Auto for a new ordinary Session without permission events when the integration is live', () => {
    const outcome = run(fresh)
    expect(outcome.selected).toEqual(['auto'])
    expect(outcome.warnings).toEqual([])
  })

  it('leaves a Session with explicit permission untouched without warnings', () => {
    const outcome = run(fresh, { hasExplicitPermission: true, available: false })
    expect(outcome.selected).toEqual([])
    expect(outcome.warnings).toEqual([])
  })

  it.each<[string, NewSessionCandidate]>([
    ['resume', { source: 'resume', header: { isSeeded: false } }],
    ['clear', { source: 'clear', header: { isSeeded: false } }],
    ['compact', { source: 'compact', header: { isSeeded: false } }],
    ['seeded fork', { source: 'startup', header: { isSeeded: true } }],
    ['side conversation', { source: 'startup', header: { isSeeded: true, origin: 'side' } }],
    ['rewind child', { source: 'startup', header: { isSeeded: true, origin: 'rewind' } }],
    ['subagent child', { source: 'startup', header: { isSeeded: false, origin: 'subagent' } }],
  ])('leaves the %s Session untouched without warnings', (_label, candidate) => {
    const outcome = run(candidate, { available: false })
    expect(outcome.selected).toEqual([])
    expect(outcome.warnings).toEqual([])
  })

  it('warns once when Auto is unavailable', () => {
    const state: AutoDefaultState = { unavailableWarned: false }
    const first = run(fresh, { available: false, state })
    const second = run(fresh, { available: false, state })
    expect(first.selected).toEqual([])
    expect(first.warnings).toHaveLength(1)
    expect(first.warnings[0]).toContain('"auto"')
    expect(second.warnings).toEqual([])
  })

  it('reports a rejected selection instead of failing Session creation', () => {
    const outcome = run(fresh, { selectError: new Error('auto-review: integration is closing') })
    expect(outcome.selected).toEqual([])
    expect(outcome.warnings).toHaveLength(1)
    expect(outcome.warnings[0]).toContain('auto-review: integration is closing')
  })
})

describe('apply', () => {
  const serviceName: string = 'permissionPresets'

  it('registers a serial agent/created listener that selects Auto for a new Session', async () => {
    expect(plugin.inject).toEqual(['permissionPresets'])
    const ctx = new Context()
    const selected: Array<{ session: unknown; name: string }> = []
    ctx.provide(serviceName, {
      names: ['workspace-write', 'auto'],
      set: (session: unknown, name: string) => {
        selected.push({ session, name })
      },
    })
    try {
      await ctx.plugin(plugin)
      const session = makeSession()
      await ctx.events.serial('agent/created', { source: 'startup', agent: { session } })
      expect(selected).toEqual([{ session, name: 'auto' }])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['permission/preset', 'sandbox/mode', 'approval/policy'])(
    'skips a new Session that already records a %s event',
    async (type) => {
      const ctx = new Context()
      const selected: unknown[] = []
      ctx.provide(serviceName, {
        names: ['workspace-write', 'auto'],
        set: () => {
          selected.push('auto')
        },
      })
      try {
        await ctx.plugin(plugin)
        const session = makeSession([{ type, data: {} }])
        await ctx.events.serial('agent/created', { source: 'startup', agent: { session } })
        expect(selected).toEqual([])
      } finally {
        await ctx.fiber.dispose()
      }
    },
  )

  it.each<[string, NewSessionCandidate]>([
    ['resume', { source: 'resume', header: { isSeeded: false } }],
    ['seeded fork', { source: 'startup', header: { isSeeded: true } }],
    ['subagent', { source: 'startup', header: { isSeeded: false, origin: 'subagent' } }],
  ])('leaves the %s Session untouched without reading its log', async (_label, input) => {
    const ctx = new Context()
    const selected: unknown[] = []
    const reads: number[] = []
    ctx.provide(serviceName, {
      names: ['workspace-write', 'auto'],
      set: () => {
        selected.push('auto')
      },
    })
    try {
      await ctx.plugin(plugin)
      const session = {
        header: input.header,
        get seq() {
          return 0
        },
        readEvents: async () => {
          reads.push(1)
          return []
        },
      }
      await ctx.events.serial('agent/created', { source: input.source, agent: { session } })
      expect(reads).toEqual([])
      expect(selected).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('runs before the permission-presets default filler registered with prepend', async () => {
    const order: string[] = []
    class FakePermissionPresets extends Service {
      constructor(ctx: Context) {
        super(ctx, 'permissionPresets')
      }
      get names(): readonly string[] {
        return ['workspace-write', 'auto']
      }
      set(_session: unknown, name: string): void {
        order.push(`select:${name}`)
      }
      async [Service.init](): Promise<void> {
        this.ctx.on(
          'agent/created',
          () => {
            order.push('pin')
          },
          { prepend: true },
        )
      }
    }
    const ctx = new Context()
    try {
      await ctx.plugin(FakePermissionPresets)
      await ctx.plugin(plugin)
      const session = {
        header: { isSeeded: false },
        get seq() {
          return 0
        },
        readEvents: async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 5))
          return []
        },
      }
      await ctx.events.serial('agent/created', { source: 'startup', agent: { session } })
      expect(order).toEqual(['select:auto', 'pin'])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps concurrent explicit permission appended while reading the log', async () => {
    const ctx = new Context()
    const selected: unknown[] = []
    ctx.provide(serviceName, {
      names: ['workspace-write', 'auto'],
      set: () => {
        selected.push('auto')
      },
    })
    try {
      await ctx.plugin(plugin)
      const events: Array<{ type: string; data?: unknown }> = []
      let reads = 0
      const session = {
        header: { isSeeded: false },
        get seq() {
          return events.length
        },
        readEvents: async () => {
          reads += 1
          const snapshot = events.slice()
          if (reads === 1)
            events.push({ type: 'permission/preset', data: { preset: 'workspace-write' } })
          return snapshot
        },
      }
      await ctx.events.serial('agent/created', { source: 'startup', agent: { session } })
      expect(selected).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('still selects Auto when unrelated events are appended while reading', async () => {
    const ctx = new Context()
    const selected: unknown[] = []
    ctx.provide(serviceName, {
      names: ['workspace-write', 'auto'],
      set: () => {
        selected.push('auto')
      },
    })
    try {
      await ctx.plugin(plugin)
      const events: Array<{ type: string; data?: unknown }> = []
      let reads = 0
      const session = {
        header: { isSeeded: false },
        get seq() {
          return events.length
        },
        readEvents: async () => {
          reads += 1
          const snapshot = events.slice()
          if (reads === 1) events.push({ type: 'session/title', data: { title: 't' } })
          return snapshot
        },
      }
      await ctx.events.serial('agent/created', { source: 'startup', agent: { session } })
      expect(selected).toEqual(['auto'])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('logs a failed permission event read without rejecting the creation event', async () => {
    const ctx = new Context()
    ctx.provide(serviceName, {
      names: ['auto'],
      set: () => {
        throw new Error('should not select Auto')
      },
    })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    try {
      await ctx.plugin(plugin)
      const session = {
        header: { isSeeded: false },
        get seq() {
          return 0
        },
        readEvents: async () => {
          throw new Error('session data is closed')
        },
      }
      await expect(
        ctx.events.serial('agent/created', { source: 'startup', agent: { session } }),
      ).resolves.toBeUndefined()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]?.[0])).toContain('session data is closed')
    } finally {
      warn.mockRestore()
      await ctx.fiber.dispose()
    }
  })
})
