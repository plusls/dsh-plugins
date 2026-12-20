import { describe, expect, it } from 'vitest'
import {
  buildHubCatalog,
  isEffortLevel,
  isModeId,
  modeDefinitionOf,
  parseModelCatalog,
  prepareModelCatalog,
  sandboxPolicyFor,
  withExplicitModel,
} from '../src/catalog.ts'
import { withConfiguredDefaultModel } from '../src/query.ts'

const RAW_MODELS = [
  {
    id: 'sol',
    displayName: 'Sol',
    description: 'fast',
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'low' },
      { reasoningEffort: 'high', description: 'high' },
      { reasoningEffort: 'low', description: 'duplicate' },
    ],
    defaultReasoningEffort: 'low',
    isDefault: true,
  },
  {
    id: 'haiku',
    displayName: 'Haiku',
    supportedReasoningEfforts: [],
  },
  {
    id: 'hidden',
    displayName: 'Hidden',
    hidden: true,
    supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
  },
]

describe('Codex catalog', () => {
  it('normalizes the model catalog and filters hidden models', () => {
    const parsed = parseModelCatalog(RAW_MODELS)
    expect(parsed).toEqual({
      models: [
        { id: 'sol', name: 'Sol', description: 'fast', reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low' },
        { id: 'haiku', name: 'Haiku', reasoningEfforts: [] },
      ],
      defaultModelId: 'sol',
    })
    expect(withExplicitModel(parsed, 'custom').models.at(-1)).toEqual({
      id: 'custom',
      reasoningEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    })
    expect(withExplicitModel(parsed, 'sol')).toBe(parsed)
  })

  it('builds the Hub catalog with modes and default efforts', () => {
    const parsed = parseModelCatalog(RAW_MODELS)
    const prepared = prepareModelCatalog(parsed, {
      defaultModel: 'sol',
      defaultReasoningEfforts: { sol: 'high' },
    })
    const catalog = buildHubCatalog(prepared.catalog, prepared.defaults)
    expect(catalog.models).toEqual([
      {
        id: 'sol',
        name: 'Sol',
        description: 'fast',
        reasoningEfforts: [{ id: 'low' }, { id: 'high' }],
        defaultReasoningEffort: 'high',
      },
      {
        id: 'haiku',
        name: 'Haiku',
        reasoningEfforts: [],
        defaultReasoningEffort: null,
      },
    ])
    expect(catalog.modes.map(mode => mode.id)).toEqual(['default', 'read-only', 'full-access', 'plan'])
    expect(catalog.providerOptionsSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false })
  })

  it('uses model defaults and rejects missing or unsupported overrides', () => {
    const parsed = parseModelCatalog(RAW_MODELS)
    const derived = prepareModelCatalog(parsed, { defaultModel: 'sol', defaultReasoningEfforts: {} })
    const catalog = buildHubCatalog(derived.catalog, derived.defaults)
    expect(catalog.models.find(model => model.id === 'sol')?.defaultReasoningEffort).toBe('low')
    expect(catalog.models.find(model => model.id === 'haiku')?.defaultReasoningEffort).toBeNull()

    const missing = prepareModelCatalog(parsed, { defaultModel: 'custom', defaultReasoningEfforts: {} })
    expect(() => buildHubCatalog(missing.catalog, missing.defaults)).toThrow(/requires a default reasoning effort/)
    const invalid = prepareModelCatalog(parsed, { defaultModel: 'sol', defaultReasoningEfforts: { sol: 'max' } })
    expect(() => buildHubCatalog(invalid.catalog, invalid.defaults)).toThrow(/does not support default reasoning effort/)
    const inherited = prepareModelCatalog(parsed, { defaultModel: 'sol', defaultReasoningEfforts: { sol: 'high' } })
    expect(buildHubCatalog(inherited.catalog, inherited.defaults).models.find(model => model.id === 'haiku')?.reasoningEfforts).toEqual([])
  })

  it('rejects malformed model catalogs', () => {
    expect(() => parseModelCatalog([])).toThrow(/any usable models/)
    expect(() => parseModelCatalog([{ id: 'x' }, { id: 'x' }])).toThrow(/duplicate model/)
    expect(() => parseModelCatalog([{ id: 'x', supportedReasoningEfforts: [{ reasoningEffort: 'low' }], defaultReasoningEffort: 'high' }]))
      .toThrow(/default reasoning effort is not supported/)
    expect(() => parseModelCatalog([{ id: 'x', supportedReasoningEfforts: [], defaultReasoningEffort: 'low' }]))
      .toThrow(/without supported efforts/)
    expect(() => parseModelCatalog([{ displayName: 'No id' }])).toThrow(/no usable id/)
  })

  it('fills a configured default model missing from model/list', () => {
    const raw = [{ id: 'sol', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }]
    const filled = withConfiguredDefaultModel(raw, { model: 'custom-model', reasoningEffort: 'high' })
    expect(filled).toHaveLength(2)
    expect(filled[1]).toMatchObject({
      id: 'custom-model',
      defaultReasoningEffort: 'high',
      isDefault: false,
    })
    expect(withConfiguredDefaultModel(raw, { model: 'sol', reasoningEffort: 'high' })).toHaveLength(1)
    const empty = withConfiguredDefaultModel([], { model: 'only', reasoningEffort: 'bogus' })
    expect(empty[0]).toMatchObject({ id: 'only', defaultReasoningEffort: 'medium', isDefault: true })
  })

  it('maps modes to Codex approval and sandbox policies', () => {
    expect(isModeId('plan')).toBe(true)
    expect(isModeId('auto')).toBe(false)
    expect(isEffortLevel('ultra')).toBe(true)
    expect(isEffortLevel('bogus')).toBe(false)
    expect(modeDefinitionOf('default')).toMatchObject({ approvalPolicy: 'on-request', sandbox: 'workspace-write' })
    expect(sandboxPolicyFor(modeDefinitionOf('default'))).toEqual({
      type: 'workspaceWrite',
      writableRoots: [],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    })
    expect(sandboxPolicyFor(modeDefinitionOf('read-only'))).toEqual({ type: 'readOnly', networkAccess: false })
    expect(sandboxPolicyFor(modeDefinitionOf('full-access'))).toEqual({ type: 'dangerFullAccess' })
  })
})
