import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import * as plugin from '../src/index.ts'
import { applyAutoDefault, type AutoDefaultState, type NewSessionCandidate } from '../src/index.ts'

interface Outcome {
  readonly selected: string[]
  readonly warnings: string[]
}

function run(
  candidate: NewSessionCandidate,
  options: { available?: boolean; selectError?: Error; state?: AutoDefaultState } = {},
): Outcome & { state: AutoDefaultState } {
  const selected: string[] = []
  const warnings: string[] = []
  const state = options.state ?? { unavailableWarned: false }
  applyAutoDefault(
    candidate,
    {
      available: options.available ?? true,
      select: () => {
        if (options.selectError !== undefined) throw options.selectError
        selected.push('auto')
      },
      warn: (message) => { warnings.push(message) },
    },
    state,
  )
  return { selected, warnings, state }
}

const fresh: NewSessionCandidate = { source: 'startup', header: { isSeeded: false } }

describe('applyAutoDefault', () => {
  it('selects Auto for a new ordinary Session when the integration is live', () => {
    const outcome = run(fresh)
    expect(outcome.selected).toEqual(['auto'])
    expect(outcome.warnings).toEqual([])
  })

  it.each<[string, NewSessionCandidate]>([
    ['resume', { source: 'resume', header: { isSeeded: false } }],
    ['clear', { source: 'clear', header: { isSeeded: false } }],
    ['compact', { source: 'compact', header: { isSeeded: false } }],
    ['seeded fork', { source: 'startup', header: { isSeeded: true } }],
    ['side conversation', { source: 'startup', header: { isSeeded: true, origin: 'side' } }],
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
  it('registers a serial agent/created listener that selects Auto for a new Session', async () => {
    expect(plugin.inject).toEqual(['permissionPresets'])
    const ctx = new Context()
    const selected: Array<{ session: unknown; name: string }> = []
    const serviceName: string = 'permissionPresets'
    ctx.provide(serviceName, {
      names: ['workspace-write', 'auto'],
      set: (session: unknown, name: string) => { selected.push({ session, name }) },
    })
    try {
      await ctx.plugin(plugin)
      const session = { header: { isSeeded: false } }
      await ctx.events.serial('agent/created', { source: 'startup', agent: { session } })
      expect(selected).toEqual([{ session, name: 'auto' }])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})