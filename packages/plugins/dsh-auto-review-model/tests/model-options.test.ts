import { describe, expect, it } from 'vitest'
import {
  effortOptions,
  modelOptions,
  routeAvailable,
  type CatalogGroup,
} from '../src/client/model-options.ts'

const groups: readonly CatalogGroup[] = [
  {
    id: 'ds',
    name: 'DeepSeek',
    models: [
      {
        id: 'flash',
        name: 'Flash',
        reasoning: {
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High' },
          ],
          defaultEffort: 'low',
        },
      },
      { id: 'plain', name: 'Plain' },
    ],
  },
  { id: 'other', name: 'Other', models: [{ id: 'only', name: 'Only' }] },
]

describe('modelOptions', () => {
  it('flattens every provider group in catalog order', () => {
    expect(modelOptions(groups)).toEqual([
      { provider: 'ds', model: 'flash', label: 'DeepSeek / Flash' },
      { provider: 'ds', model: 'plain', label: 'DeepSeek / Plain' },
      { provider: 'other', model: 'only', label: 'Other / Only' },
    ])
  })

  it('returns nothing for an empty catalog', () => {
    expect(modelOptions([])).toEqual([])
  })
})

describe('effortOptions', () => {
  it('returns the efforts the selected model declares', () => {
    expect(effortOptions(groups, 'ds', 'flash')).toEqual([
      { id: 'low', label: 'Low' },
      { id: 'high', label: 'High' },
    ])
  })

  it('returns nothing for a model without reasoning metadata', () => {
    expect(effortOptions(groups, 'ds', 'plain')).toEqual([])
  })

  it('returns nothing for an unknown route', () => {
    expect(effortOptions(groups, 'missing', 'flash')).toEqual([])
  })
})

describe('routeAvailable', () => {
  it('accepts an unconfigured route so an empty form is never marked missing', () => {
    expect(routeAvailable(groups, '', '')).toBe(true)
  })

  it('accepts a route the catalog still lists', () => {
    expect(routeAvailable(groups, 'ds', 'flash')).toBe(true)
  })

  it('rejects a route the catalog no longer lists', () => {
    expect(routeAvailable(groups, 'ds', 'gone')).toBe(false)
    expect(routeAvailable(groups, 'gone', 'flash')).toBe(false)
  })
})
