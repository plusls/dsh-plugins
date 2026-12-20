import { describe, expect, it } from 'vitest'
import { HIDDEN_BUNDLES } from '@deepseek-ai/dsh-official-bundles'
import type { RemoteBundle } from '../src/client/context.ts'
import { canToggle, hiddenBundles, type HiddenBundle } from '../src/client/view.ts'

function bundle(name: string, overrides: Partial<RemoteBundle> = {}): RemoteBundle {
  return {
    name,
    official: true,
    availability: 'installation',
    enabled: false,
    installed: false,
    optional: true,
    removable: false,
    ...overrides,
  }
}

describe('hiddenBundles', () => {
  it('keeps only bundles declared hidden by default, sorted by package name', () => {
    const items = hiddenBundles([
      bundle('zeta', { listedByDefault: false, meta: { title: 'Zeta' } }),
      bundle('listed', { listedByDefault: true }),
      bundle('plain'),
      bundle('alpha', { listedByDefault: false, enabled: true, version: '1.2.0' }),
      bundle('platform', { listedByDefault: false, error: { code: 'unsupported-platform' } }),
    ])
    expect(items.map((item) => item.name)).toEqual(['alpha', 'zeta'])
    expect(items[0]).toMatchObject({ enabled: true, version: '1.2.0' })
    expect(items[1]?.meta).toEqual({ title: 'Zeta' })
  })

  it('adds hidden optional bundles without adding hidden core bundles', () => {
    const [readOnly, optional, core] = [...HIDDEN_BUNDLES]
    if (readOnly === undefined || optional === undefined || core === undefined) {
      throw new Error('HIDDEN_BUNDLES 需要至少三个条目')
    }
    const items = hiddenBundles([
      bundle(optional),
      bundle(readOnly, { readOnlyReason: 'management-required' }),
      bundle(core, { optional: false }),
      bundle('not-in-hidden-bundles'),
    ])
    expect(items.map((item) => item.name).toSorted()).toEqual([optional, readOnly].toSorted())
    expect(items.find((item) => item.name === readOnly)).toMatchObject({
      readOnlyReason: 'management-required',
    })
  })
})

describe('canToggle', () => {
  const hidden: HiddenBundle = {
    name: 'bundle',
    version: undefined,
    meta: undefined,
    description: undefined,
    enabled: false,
    readOnlyReason: undefined,
    error: undefined,
  }
  it('locks before a successful list read, while busy, and for read-only bundles', () => {
    expect(canToggle(hidden, false, false)).toBe(false)
    expect(canToggle(hidden, true, true)).toBe(false)
    expect(canToggle({ ...hidden, readOnlyReason: 'management-required' }, false, true)).toBe(false)
  })
  it('allows a hidden off bundle, refuses an unavailable one, and still allows switching an enabled fault off', () => {
    expect(canToggle(hidden, false, true)).toBe(true)
    expect(canToggle({ ...hidden, error: { code: 'unsupported-platform' } }, false, true)).toBe(
      false,
    )
    expect(
      canToggle({ ...hidden, enabled: true, error: { code: 'operation-error' } }, false, true),
    ).toBe(true)
  })
})
