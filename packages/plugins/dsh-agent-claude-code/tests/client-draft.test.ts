import { describe, expect, it } from 'vitest'
import {
  buildInstanceOptions,
  buildInstanceQuery,
  draftFromInstance,
  EMPTY_DRAFT,
} from '../src/client/draft.ts'
import { parseCatalogQueryResult } from '../src/catalog-route.ts'

const MODELS = [
  { id: 'sonnet', reasoningEfforts: ['low', 'high'] as const },
  { id: 'haiku', reasoningEfforts: ['low', 'high'] as const },
]

const HAIKU_WITHOUT_EFFORTS = [
  { id: 'sonnet', reasoningEfforts: ['low', 'high'] as const },
  { id: 'haiku', reasoningEfforts: [] as const },
]

describe('Claude Code settings instance draft', () => {
  it('round-trips concrete default model, effort overrides and lossless environment JSON', () => {
    const env = { A: ' one ', B: 'two\nC=three', CUSTOM: 'x=y' }
    const draft = draftFromInstance({
      displayName: 'Claude (DS)',
      executable: '/opt/claude',
      configDir: null,
      env,
      defaultModel: 'sonnet',
      defaultMode: 'auto',
      defaultReasoningEfforts: { sonnet: 'high', haiku: 'low' },
    })
    expect(draft.configDir).toBe('')
    expect(draft.defaultModel).toBe('sonnet')
    expect(draft.defaultReasoningEfforts).toEqual({ sonnet: 'high', haiku: 'low' })
    expect(draft.envText).toBe(JSON.stringify(env, null, 2))
    const rebuilt = buildInstanceOptions(draft, MODELS)
    expect(rebuilt).toEqual({
      ok: true,
      value: {
        displayName: 'Claude (DS)',
        executable: '/opt/claude',
        configDir: null,
        env,
        defaultModel: 'sonnet',
        defaultMode: 'auto',
        defaultReasoningEfforts: { sonnet: 'high', haiku: 'low' },
      },
    })
  })

  it('migrates legacy default model and single effort values into the override map', () => {
    const draft = draftFromInstance({
      displayName: 'Legacy',
      env: {},
      defaultModel: null,
      defaultMode: 'default',
      defaultReasoningEffort: 'high',
    })
    expect(draft.defaultModel).toBe('')
    expect(draft.defaultReasoningEfforts).toEqual({ default: 'high' })
    expect(buildInstanceOptions(draft, MODELS)).toEqual({
      ok: false,
      error: 'defaultModelRequired',
    })
    expect(buildInstanceOptions({ ...draft, defaultModel: 'sonnet' }, MODELS)).toEqual({
      ok: true,
      value: {
        displayName: 'Legacy',
        executable: null,
        configDir: null,
        env: {},
        defaultModel: 'sonnet',
        defaultMode: 'default',
        defaultReasoningEfforts: { sonnet: 'high' },
      },
    })
  })

  it('builds normalized instance options from trimmed values and env JSON', () => {
    const result = buildInstanceOptions(
      {
        ...EMPTY_DRAFT,
        displayName: '  Claude (DS)  ',
        executable: '  /opt/claude  ',
        configDir: '   ',
        defaultModel: ' sonnet ',
        envText: '{"ANTHROPIC_BASE_URL":"http://127.0.0.1:1234","CUSTOM":"abc=def"}',
        defaultReasoningEfforts: { sonnet: 'low', haiku: 'high' },
      },
      MODELS,
    )
    expect(result).toEqual({
      ok: true,
      value: {
        displayName: 'Claude (DS)',
        executable: '/opt/claude',
        configDir: null,
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1234', CUSTOM: 'abc=def' },
        defaultModel: 'sonnet',
        defaultMode: 'default',
        defaultReasoningEfforts: { sonnet: 'low', haiku: 'high' },
      },
    })
  })

  it('requires a concrete model and concrete efforts for known and custom models', () => {
    expect(buildInstanceOptions({ ...EMPTY_DRAFT, displayName: 'Claude' }, MODELS)).toEqual({
      ok: false,
      error: 'defaultModelRequired',
    })
    expect(
      buildInstanceOptions(
        { ...EMPTY_DRAFT, displayName: 'Claude', defaultModel: 'default' },
        MODELS,
      ),
    ).toEqual({ ok: false, error: 'defaultModelInvalid' })
    expect(
      buildInstanceOptions(
        { ...EMPTY_DRAFT, displayName: 'Claude', defaultModel: 'sonnet' },
        MODELS,
      ),
    ).toEqual({ ok: false, error: 'effortRequired' })
    expect(
      buildInstanceOptions(
        {
          ...EMPTY_DRAFT,
          displayName: 'Claude',
          defaultModel: 'sonnet',
          defaultReasoningEfforts: { sonnet: 'max' },
        },
        MODELS,
      ),
    ).toEqual({ ok: false, error: 'effortInvalid' })
    expect(
      buildInstanceOptions(
        {
          ...EMPTY_DRAFT,
          displayName: 'Claude',
          defaultModel: 'sonnet',
          defaultReasoningEfforts: { sonnet: 'low', haiku: 'low' },
        },
        HAIKU_WITHOUT_EFFORTS,
      ),
    ).toEqual({ ok: false, error: 'effortInvalid' })
    expect(
      buildInstanceOptions(
        {
          ...EMPTY_DRAFT,
          displayName: 'Claude',
          defaultModel: 'sonnet',
          defaultReasoningEfforts: { sonnet: 'low', plain: 'high' },
        },
        MODELS,
      ),
    ).toEqual({
      ok: true,
      value: {
        displayName: 'Claude',
        executable: null,
        configDir: null,
        env: {},
        defaultModel: 'sonnet',
        defaultMode: 'default',
        defaultReasoningEfforts: { sonnet: 'low', plain: 'high' },
      },
    })
  })

  it('requires a standard effort for a model outside the queried catalog', () => {
    expect(
      buildInstanceOptions(
        {
          ...EMPTY_DRAFT,
          displayName: 'Claude',
          defaultModel: 'deepseek-flash',
        },
        MODELS,
      ),
    ).toEqual({ ok: false, error: 'effortRequired' })
    expect(
      buildInstanceOptions(
        {
          ...EMPTY_DRAFT,
          displayName: 'Claude',
          defaultModel: 'deepseek-flash',
          defaultReasoningEfforts: { 'deepseek-flash': 'high' },
        },
        MODELS,
      ),
    ).toEqual({
      ok: true,
      value: {
        displayName: 'Claude',
        executable: null,
        configDir: null,
        env: {},
        defaultModel: 'deepseek-flash',
        defaultMode: 'default',
        defaultReasoningEfforts: { 'deepseek-flash': 'high' },
      },
    })
  })

  it('omits effort configuration for a known model without reasoning efforts', () => {
    expect(
      buildInstanceOptions(
        {
          ...EMPTY_DRAFT,
          displayName: 'Claude',
          defaultModel: 'haiku',
          defaultReasoningEfforts: { haiku: 'low' },
        },
        HAIKU_WITHOUT_EFFORTS,
      ),
    ).toEqual({
      ok: true,
      value: {
        displayName: 'Claude',
        executable: null,
        configDir: null,
        env: {},
        defaultModel: 'haiku',
        defaultMode: 'default',
        defaultReasoningEfforts: {},
      },
    })
  })

  it('rejects missing names, invalid env values and conflicting config directories', () => {
    expect(buildInstanceOptions({ ...EMPTY_DRAFT, displayName: '  ' })).toEqual({
      ok: false,
      error: 'displayNameRequired',
    })
    expect(
      buildInstanceOptions({ ...EMPTY_DRAFT, displayName: 'Claude', envText: 'NOT_JSON' }),
    ).toEqual({ ok: false, error: 'envInvalid' })
    expect(buildInstanceOptions({ ...EMPTY_DRAFT, displayName: 'Claude', envText: '[]' })).toEqual({
      ok: false,
      error: 'envInvalid',
    })
    expect(
      buildInstanceOptions({ ...EMPTY_DRAFT, displayName: 'Claude', envText: '{"A":1}' }),
    ).toEqual({ ok: false, error: 'envInvalid' })
    expect(
      buildInstanceOptions({ ...EMPTY_DRAFT, displayName: 'Claude', envText: '{"1BAD":"x"}' }),
    ).toEqual({ ok: false, error: 'envInvalid' })
    expect(
      buildInstanceOptions({
        ...EMPTY_DRAFT,
        displayName: 'Claude',
        envText: '{"ANTHROPIC_AUTH_TOKEN":"x"}',
      }),
    ).toEqual({ ok: false, error: 'envInvalid' })
    expect(
      buildInstanceOptions({
        ...EMPTY_DRAFT,
        displayName: 'Claude',
        configDir: '/tmp/claude',
        envText: '{"CLAUDE_CONFIG_DIR":"/other"}',
      }),
    ).toEqual({ ok: false, error: 'configDirConflict' })
  })

  it('builds a catalog query from connection fields without requiring a default model', () => {
    expect(
      buildInstanceQuery({
        ...EMPTY_DRAFT,
        executable: '  /opt/claude  ',
        configDir: '  /tmp/claude  ',
        envText: '{"ANTHROPIC_BASE_URL":"http://127.0.0.1:1234"}',
      }),
    ).toEqual({
      ok: true,
      value: {
        executable: '/opt/claude',
        configDir: '/tmp/claude',
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1234' },
      },
    })
    expect(buildInstanceQuery({ ...EMPTY_DRAFT, envText: 'NOT_JSON' })).toEqual({
      ok: false,
      error: 'envInvalid',
    })
    expect(
      buildInstanceQuery({
        ...EMPTY_DRAFT,
        configDir: '/tmp/claude',
        envText: '{"CLAUDE_CONFIG_DIR":"/other"}',
      }),
    ).toEqual({ ok: false, error: 'configDirConflict' })
  })

  it('validates model catalog query responses from the Host', () => {
    expect(
      parseCatalogQueryResult({
        models: [{ id: 'sonnet', name: 'Sonnet', reasoningEfforts: ['low', 'high'] }],
        defaultModel: 'sonnet',
      }),
    ).toEqual({
      models: [{ id: 'sonnet', name: 'Sonnet', reasoningEfforts: ['low', 'high'] }],
      defaultModel: 'sonnet',
    })
    expect(parseCatalogQueryResult({ models: [], defaultModel: null })).toEqual({
      models: [],
      defaultModel: null,
    })
    expect(
      parseCatalogQueryResult({
        models: [{ id: 'x', reasoningEfforts: ['bogus'] }],
        defaultModel: null,
      }),
    ).toBeUndefined()
    expect(
      parseCatalogQueryResult({ models: [{ id: 'x', reasoningEfforts: [] }], defaultModel: 1 }),
    ).toBeUndefined()
    expect(parseCatalogQueryResult({ models: 'bad', defaultModel: null })).toBeUndefined()
  })
})
