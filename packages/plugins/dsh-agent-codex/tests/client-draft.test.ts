import { describe, expect, it } from 'vitest'
import {
  buildInstanceOptions,
  buildInstanceQuery,
  draftFromInstance,
  EMPTY_DRAFT,
} from '../src/client/draft.ts'
import { parseCatalogQueryResult } from '../src/catalog-route.ts'

const MODELS = [
  {
    id: 'gpt-6.2-sol',
    name: 'Sol',
    description: '',
    reasoningEfforts: ['low', 'high'],
    defaultReasoningEffort: 'low',
  },
  {
    id: 'gpt-6.2-luna',
    name: 'Luna',
    description: '',
    reasoningEfforts: ['low', 'high'],
    defaultReasoningEffort: 'low',
  },
]

const LUNA_WITHOUT_EFFORTS = [
  {
    id: 'gpt-6.2-sol',
    name: 'Sol',
    description: '',
    reasoningEfforts: ['low', 'high'],
    defaultReasoningEffort: 'low',
  },
  {
    id: 'gpt-6.2-luna',
    name: 'Luna',
    description: '',
    reasoningEfforts: [],
    defaultReasoningEffort: null,
  },
]

const CUSTOM_WITHOUT_DEFAULT = [
  {
    id: 'custom',
    name: 'Custom',
    description: '',
    reasoningEfforts: ['low', 'high'],
    defaultReasoningEffort: null,
  },
]

describe('Codex settings instance draft', () => {
  it('round-trips concrete default model, effort overrides and lossless environment JSON', () => {
    const env = { A: ' one ', B: 'two\nC=three', CUSTOM: 'x=y' }
    const draft = draftFromInstance({
      displayName: 'Codex (DS)',
      executable: '/opt/codex',
      configDir: null,
      env,
      defaultModel: 'gpt-6.2-sol',
      defaultMode: 'plan',
      defaultReasoningEfforts: { 'gpt-6.2-sol': 'high', 'gpt-6.2-luna': 'low' },
      disableNativeSubagents: false,
    })
    expect(draft.configDir).toBe('')
    expect(draft.defaultModel).toBe('gpt-6.2-sol')
    expect(draft.defaultReasoningEfforts).toEqual({ 'gpt-6.2-sol': 'high', 'gpt-6.2-luna': 'low' })
    expect(draft.disableNativeSubagents).toBe(false)
    expect(draft.envText).toBe(JSON.stringify(env, null, 2))
    const rebuilt = buildInstanceOptions(draft, MODELS)
    expect(rebuilt).toEqual({
      ok: true,
      value: {
        displayName: 'Codex (DS)',
        executable: '/opt/codex',
        configDir: null,
        env,
        defaultModel: 'gpt-6.2-sol',
        defaultMode: 'plan',
        defaultReasoningEfforts: { 'gpt-6.2-sol': 'high', 'gpt-6.2-luna': 'low' },
        disableNativeSubagents: false,
      },
    })
  })

  it('builds normalized instance options from trimmed values and env JSON', () => {
    const result = buildInstanceOptions(
      {
        ...EMPTY_DRAFT,
        displayName: '  Codex (DS)  ',
        executable: '  /opt/codex  ',
        configDir: '   ',
        defaultModel: ' gpt-6.2-sol ',
        envText: '{"HTTP_PROXY":"http://127.0.0.1:1234","CUSTOM":"abc=def"}',
        defaultReasoningEfforts: { 'gpt-6.2-sol': 'low', 'gpt-6.2-luna': 'high' },
      },
      MODELS,
    )
    expect(result).toEqual({
      ok: true,
      value: {
        displayName: 'Codex (DS)',
        executable: '/opt/codex',
        configDir: null,
        env: { HTTP_PROXY: 'http://127.0.0.1:1234', CUSTOM: 'abc=def' },
        defaultModel: 'gpt-6.2-sol',
        defaultMode: 'default',
        disableNativeSubagents: true,
        defaultReasoningEfforts: { 'gpt-6.2-sol': 'low', 'gpt-6.2-luna': 'high' },
      },
    })
  })

  it('accepts catalog models without an explicit effort and validates explicit efforts', () => {
    expect(buildInstanceOptions({ ...EMPTY_DRAFT, displayName: 'Codex' }, MODELS)).toEqual({
      ok: true,
      value: {
        displayName: 'Codex',
        executable: null,
        configDir: null,
        env: {},
        defaultModel: null,
        defaultMode: 'default',
        disableNativeSubagents: true,
        defaultReasoningEfforts: {},
      },
    })

    expect(
      buildInstanceOptions(
        {
          ...EMPTY_DRAFT,
          displayName: 'Codex',
          defaultModel: 'gpt-6.2-sol',
        },
        MODELS,
      ),
    ).toEqual({
      ok: true,
      value: {
        displayName: 'Codex',
        executable: null,
        configDir: null,
        env: {},
        defaultModel: 'gpt-6.2-sol',
        defaultMode: 'default',
        disableNativeSubagents: true,
        defaultReasoningEfforts: {},
      },
    })
    expect(
      buildInstanceOptions(
        {
          ...EMPTY_DRAFT,
          displayName: 'Codex',
          defaultModel: 'gpt-6.2-sol',
          defaultReasoningEfforts: { 'gpt-6.2-sol': 'minimal' },
        },
        MODELS,
      ),
    ).toEqual({ ok: false, error: 'effortInvalid' })
    expect(
      buildInstanceOptions(
        {
          ...EMPTY_DRAFT,
          displayName: 'Codex',
          defaultModel: 'gpt-6.2-sol',
          defaultReasoningEfforts: { 'gpt-6.2-sol': 'low', 'gpt-6.2-luna': 'low' },
        },
        LUNA_WITHOUT_EFFORTS,
      ),
    ).toEqual({ ok: false, error: 'effortInvalid' })
    expect(
      buildInstanceOptions(
        {
          ...EMPTY_DRAFT,
          displayName: 'Codex',
          defaultModel: 'gpt-6.2-sol',
          defaultReasoningEfforts: { 'gpt-6.2-sol': 'low', 'gpt-6.3-astra': 'high' },
        },
        MODELS,
      ),
    ).toEqual({
      ok: true,
      value: {
        displayName: 'Codex',
        executable: null,
        configDir: null,
        env: {},
        defaultModel: 'gpt-6.2-sol',
        defaultMode: 'default',
        disableNativeSubagents: true,
        defaultReasoningEfforts: { 'gpt-6.2-sol': 'low', 'gpt-6.3-astra': 'high' },
      },
    })
  })

  it('requires a standard effort for a model outside the queried catalog', () => {
    expect(
      buildInstanceOptions(
        {
          ...EMPTY_DRAFT,
          displayName: 'Codex',
          defaultModel: 'gpt-6.3-astra',
        },
        MODELS,
      ),
    ).toEqual({ ok: false, error: 'effortRequired' })
    expect(
      buildInstanceOptions(
        {
          ...EMPTY_DRAFT,
          displayName: 'Codex',
          defaultModel: 'gpt-6.3-astra',
          defaultReasoningEfforts: { 'gpt-6.3-astra': 'high' },
        },
        MODELS,
      ),
    ).toEqual({
      ok: true,
      value: {
        displayName: 'Codex',
        executable: null,
        configDir: null,
        env: {},
        defaultModel: 'gpt-6.3-astra',
        defaultMode: 'default',
        disableNativeSubagents: true,
        defaultReasoningEfforts: { 'gpt-6.3-astra': 'high' },
      },
    })
  })

  it('allows saving without a catalog query and requires effort for models without a default effort', () => {
    expect(
      buildInstanceOptions(
        { ...EMPTY_DRAFT, displayName: 'Codex', defaultModel: 'gpt-6.2-sol' },
        null,
      ),
    ).toEqual({
      ok: true,
      value: {
        displayName: 'Codex',
        executable: null,
        configDir: null,
        env: {},
        defaultModel: 'gpt-6.2-sol',
        defaultMode: 'default',
        disableNativeSubagents: true,
        defaultReasoningEfforts: {},
      },
    })
    expect(
      buildInstanceOptions(
        { ...EMPTY_DRAFT, displayName: 'Codex', defaultModel: 'custom' },
        CUSTOM_WITHOUT_DEFAULT,
      ),
    ).toEqual({ ok: false, error: 'effortRequired' })
    expect(
      buildInstanceOptions(
        {
          ...EMPTY_DRAFT,
          displayName: 'Codex',
          defaultModel: 'custom',
          defaultReasoningEfforts: { custom: 'low' },
        },
        CUSTOM_WITHOUT_DEFAULT,
      ),
    ).toEqual({
      ok: true,
      value: {
        displayName: 'Codex',
        executable: null,
        configDir: null,
        env: {},
        defaultModel: 'custom',
        defaultMode: 'default',
        disableNativeSubagents: true,
        defaultReasoningEfforts: { custom: 'low' },
      },
    })
  })

  it('omits effort configuration for a known model without reasoning efforts', () => {
    expect(
      buildInstanceOptions(
        {
          ...EMPTY_DRAFT,
          displayName: 'Codex',
          defaultModel: 'gpt-6.2-luna',
          defaultReasoningEfforts: { 'gpt-6.2-luna': 'low' },
        },
        LUNA_WITHOUT_EFFORTS,
      ),
    ).toEqual({
      ok: true,
      value: {
        displayName: 'Codex',
        executable: null,
        configDir: null,
        env: {},
        defaultModel: 'gpt-6.2-luna',
        defaultMode: 'default',
        disableNativeSubagents: true,
        defaultReasoningEfforts: {},
      },
    })
  })

  it('rejects missing names, invalid env values and conflicting config directories', () => {
    expect(buildInstanceOptions({ ...EMPTY_DRAFT, displayName: '  ' }, null)).toEqual({
      ok: false,
      error: 'displayNameRequired',
    })
    expect(
      buildInstanceOptions({ ...EMPTY_DRAFT, displayName: 'Codex', envText: 'NOT_JSON' }, null),
    ).toEqual({ ok: false, error: 'envInvalid' })
    expect(
      buildInstanceOptions({ ...EMPTY_DRAFT, displayName: 'Codex', envText: '[]' }, null),
    ).toEqual({ ok: false, error: 'envInvalid' })
    expect(
      buildInstanceOptions({ ...EMPTY_DRAFT, displayName: 'Codex', envText: '{"A":1}' }, null),
    ).toEqual({ ok: false, error: 'envInvalid' })
    expect(
      buildInstanceOptions({ ...EMPTY_DRAFT, displayName: 'Codex', envText: '{"1BAD":"x"}' }, null),
    ).toEqual({ ok: false, error: 'envInvalid' })
    expect(
      buildInstanceOptions(
        { ...EMPTY_DRAFT, displayName: 'Codex', envText: '{"OPENAI_API_KEY":"x"}' },
        null,
      ),
    ).toEqual({ ok: false, error: 'envInvalid' })
    expect(
      buildInstanceOptions(
        {
          ...EMPTY_DRAFT,
          displayName: 'Codex',
          configDir: '/tmp/codex',
          envText: '{"CODEX_HOME":"/other"}',
        },
        null,
      ),
    ).toEqual({ ok: false, error: 'configDirConflict' })
    expect(
      buildInstanceOptions(
        {
          ...EMPTY_DRAFT,
          displayName: 'Codex',
          configDir: '/tmp/codex',
          envText: '{"codex_home":"/other"}',
        },
        null,
      ),
    ).toEqual({ ok: false, error: 'configDirConflict' })
  })

  it('builds a catalog query from connection fields without requiring a default model', () => {
    expect(
      buildInstanceQuery({
        ...EMPTY_DRAFT,
        executable: '  /opt/codex  ',
        configDir: '  /tmp/codex  ',
        envText: '{"HTTP_PROXY":"http://127.0.0.1:1234"}',
      }),
    ).toEqual({
      ok: true,
      value: {
        executable: '/opt/codex',
        configDir: '/tmp/codex',
        env: { HTTP_PROXY: 'http://127.0.0.1:1234' },
      },
    })
    expect(buildInstanceQuery({ ...EMPTY_DRAFT, envText: 'NOT_JSON' })).toEqual({
      ok: false,
      error: 'envInvalid',
    })
    expect(
      buildInstanceQuery({
        ...EMPTY_DRAFT,
        configDir: '/tmp/codex',
        envText: '{"CODEX_HOME":"/other"}',
      }),
    ).toEqual({ ok: false, error: 'configDirConflict' })
    expect(
      buildInstanceQuery({
        ...EMPTY_DRAFT,
        configDir: '/tmp/codex',
        envText: '{"codex_home":"/other"}',
      }),
    ).toEqual({ ok: false, error: 'configDirConflict' })
  })

  it('validates model catalog query responses from the Host', () => {
    expect(
      parseCatalogQueryResult({
        models: [
          {
            id: 'gpt-6.2-sol',
            name: 'Sol',
            description: '',
            reasoningEfforts: ['low', 'ultra'],
            defaultReasoningEffort: 'low',
          },
        ],
        defaultModel: 'gpt-6.3-astra',
      }),
    ).toEqual({
      models: [
        {
          id: 'gpt-6.2-sol',
          name: 'Sol',
          description: '',
          reasoningEfforts: ['low', 'ultra'],
          defaultReasoningEffort: 'low',
        },
      ],
      defaultModel: 'gpt-6.3-astra',
    })
    expect(parseCatalogQueryResult({ models: [], defaultModel: null })).toEqual({
      models: [],
      defaultModel: null,
    })
    expect(
      parseCatalogQueryResult({
        models: [
          {
            id: 'x',
            name: 'X',
            description: '',
            reasoningEfforts: ['low'],
            defaultReasoningEffort: null,
          },
        ],
        defaultModel: null,
      }),
    ).toEqual({
      models: [
        {
          id: 'x',
          name: 'X',
          description: '',
          reasoningEfforts: ['low'],
          defaultReasoningEffort: null,
        },
      ],
      defaultModel: null,
    })
    expect(() =>
      parseCatalogQueryResult({
        models: [{ id: 'x', reasoningEfforts: [''] }],
        defaultModel: null,
      }),
    ).toThrow()
    expect(() =>
      parseCatalogQueryResult({
        models: [{ id: 'x', reasoningEfforts: [], defaultReasoningEffort: 1 }],
        defaultModel: null,
      }),
    ).toThrow()
    expect(() =>
      parseCatalogQueryResult({ models: [{ id: 'x', reasoningEfforts: [] }], defaultModel: null }),
    ).toThrow()
    expect(() => parseCatalogQueryResult({ models: 'bad', defaultModel: null })).toThrow()
  })
})
