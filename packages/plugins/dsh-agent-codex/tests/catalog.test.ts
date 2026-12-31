import { describe, expect, it } from 'vitest'
import {
  buildHubCatalog,
  catalogFromModelEntries,
  isEffortLevel,
  isModeId,
  MODE_DEFINITIONS,
  modeDefinitionOf,
  prepareModelCatalog,
  sandboxPolicyFor,
  withExplicitModel,
} from '../src/catalog.ts'
import { modelListResponseSchema } from '../src/protocol.ts'

const RAW_MODELS = [
  {
    id: 'sol',
    displayName: 'Sol',
    hidden: false,
    description: 'fast',
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'low' },
      { reasoningEffort: 'high', description: 'high' },
    ],
    defaultReasoningEffort: 'low',
    isDefault: true,
  },
  {
    id: 'haiku',
    displayName: 'Haiku',
    hidden: false,
    isDefault: false,
    description: '',
    supportedReasoningEfforts: [],
    defaultReasoningEffort: 'low',
  },
  {
    id: 'hidden',
    displayName: 'Hidden',
    description: '',
    hidden: true,
    isDefault: false,
    supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'low' }],
    defaultReasoningEffort: 'low',
  },
]

const noConfig = { model: null, reasoningEffort: null }

function catalogOf(raw: unknown, config = noConfig) {
  const entries = raw === undefined ? [] : modelListResponseSchema.parse(raw).data
  return catalogFromModelEntries(entries, config)
}

describe('Codex catalog', () => {
  it('normalizes the model catalog and filters hidden models', () => {
    const parsed = catalogOf({ data: RAW_MODELS, nextCursor: null })
    expect(parsed).toEqual({
      models: [
        {
          id: 'sol',
          name: 'Sol',
          description: 'fast',
          reasoningEfforts: ['low', 'high'],
          defaultReasoningEffort: 'low',
        },
        {
          id: 'haiku',
          name: 'Haiku',
          description: '',
          reasoningEfforts: [],
          defaultReasoningEffort: null,
        },
      ],
      defaultModelId: 'sol',
    })
    expect(withExplicitModel(parsed, 'custom').models.at(-1)).toEqual({
      id: 'custom',
      name: 'custom',
      description: '',
      reasoningEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      defaultReasoningEffort: null,
    })
    expect(withExplicitModel(parsed, 'sol')).toBe(parsed)
  })

  it('builds the Hub catalog with modes and default efforts', () => {
    const parsed = catalogOf({ data: RAW_MODELS, nextCursor: null })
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
        description: '',
        reasoningEfforts: [],
        defaultReasoningEffort: null,
      },
    ])
    expect(catalog.modes.map((mode) => mode.id)).toEqual([
      'default',
      'auto-review',
      'read-only',
      'full-access',
      'plan',
    ])
    expect(catalog.providerOptionsSchema).toEqual({
      type: 'object',
      properties: {},
      additionalProperties: false,
    })
  })

  it('uses model defaults and rejects missing or unsupported overrides', () => {
    const parsed = catalogOf({ data: RAW_MODELS, nextCursor: null })
    const derived = prepareModelCatalog(parsed, {
      defaultModel: 'sol',
      defaultReasoningEfforts: {},
    })
    const catalog = buildHubCatalog(derived.catalog, derived.defaults)
    expect(catalog.models.find((model) => model.id === 'sol')?.defaultReasoningEffort).toBe('low')
    expect(catalog.models.find((model) => model.id === 'haiku')?.defaultReasoningEffort).toBeNull()

    const missing = prepareModelCatalog(parsed, {
      defaultModel: 'custom',
      defaultReasoningEfforts: {},
    })
    expect(() => buildHubCatalog(missing.catalog, missing.defaults)).toThrow(
      /requires a default reasoning effort/,
    )
    const invalid = prepareModelCatalog(parsed, {
      defaultModel: 'sol',
      defaultReasoningEfforts: { sol: 'max' },
    })
    expect(() => buildHubCatalog(invalid.catalog, invalid.defaults)).toThrow(
      /does not support default reasoning effort/,
    )
  })

  it('rejects malformed model lists strictly at the zod boundary', () => {
    expect(() => modelListResponseSchema.parse({ data: [], nextCursor: null })).not.toThrow()
    expect(() => catalogOf({ data: [], nextCursor: null })).toThrow(/any usable models/)
    expect(() => modelListResponseSchema.parse({ data: [{ id: 'x' }], nextCursor: null })).toThrow()
    expect(() =>
      modelListResponseSchema.parse({
        data: [{ ...RAW_MODELS[0] }, { ...RAW_MODELS[0] }],
        nextCursor: null,
      }),
    ).not.toThrow()
    expect(() =>
      catalogOf({ data: [{ ...RAW_MODELS[0] }, { ...RAW_MODELS[0] }], nextCursor: null }),
    ).toThrow(/duplicate model/)
    expect(() =>
      modelListResponseSchema.parse({
        data: [
          {
            id: 'x',
            displayName: 'X',
            description: '',
            hidden: false,
            isDefault: false,
            supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }],
            defaultReasoningEffort: 'high',
          },
        ],
        nextCursor: null,
      }),
    ).toThrow(/defaultReasoningEffort/)
    expect(() =>
      modelListResponseSchema.parse({
        data: [{ id: 'x', displayName: 'X', description: '', supportedReasoningEfforts: [] }],
        nextCursor: null,
      }),
    ).toThrow()
    expect(() =>
      modelListResponseSchema.parse({
        data: [
          {
            id: 'x',
            displayName: 'X',
            description: '',
            hidden: false,
            isDefault: false,
            supportedReasoningEfforts: [
              { reasoningEffort: 'low', description: '' },
              { reasoningEffort: 'low', description: '' },
            ],
            defaultReasoningEffort: 'low',
          },
        ],
        nextCursor: null,
      }),
    ).toThrow(/duplicates/)
  })

  it('adds the configured default model with configured effort', () => {
    const entries = modelListResponseSchema.parse({
      data: [RAW_MODELS[0]],
      nextCursor: null,
    }).data
    const config = { model: 'custom-model', reasoningEffort: 'high' }
    const catalog = catalogFromModelEntries(entries, config)
    expect(catalog.defaultModelId).toBe('custom-model')
    expect(catalog.models.find((model) => model.id === 'custom-model')).toEqual({
      id: 'custom-model',
      name: 'custom-model',
      description: '',
      reasoningEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      defaultReasoningEffort: 'high',
    })
    const customEffort = catalogFromModelEntries(entries, {
      model: 'custom-model',
      reasoningEffort: 'custom-level',
    })
    expect(
      customEffort.models.find((model) => model.id === 'custom-model')?.reasoningEfforts,
    ).toContain('custom-level')
    const noEffort = catalogFromModelEntries(entries, {
      model: 'custom-model',
      reasoningEffort: null,
    })
    expect(
      noEffort.models.find((model) => model.id === 'custom-model')?.defaultReasoningEffort,
    ).toBeNull()
    const prepared = prepareModelCatalog(noEffort, {
      defaultModel: 'custom-model',
      defaultReasoningEfforts: {},
    })
    expect(() => buildHubCatalog(prepared.catalog, prepared.defaults)).toThrow(
      /requires a default reasoning effort/,
    )
  })

  it('maps modes to Codex approval, reviewer and sandbox policies', () => {
    expect(isModeId('plan')).toBe(true)
    expect(isModeId('auto-review')).toBe(true)
    expect(isModeId('auto')).toBe(false)
    expect(isEffortLevel('ultra')).toBe(true)
    expect(isEffortLevel('bogus')).toBe(false)
    expect(modeDefinitionOf('default')).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
    })
    expect(modeDefinitionOf('auto-review')).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandbox: 'workspace-write',
      collaborationMode: 'default',
    })
    for (const mode of MODE_DEFINITIONS) {
      expect(mode.approvalsReviewer).toBe(mode.id === 'auto-review' ? 'auto_review' : 'user')
    }
    expect(sandboxPolicyFor(modeDefinitionOf('default'))).toEqual({
      type: 'workspaceWrite',
      writableRoots: [],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    })
    expect(sandboxPolicyFor(modeDefinitionOf('read-only'))).toEqual({
      type: 'readOnly',
      networkAccess: false,
    })
    expect(sandboxPolicyFor(modeDefinitionOf('full-access'))).toEqual({ type: 'dangerFullAccess' })
  })
})
