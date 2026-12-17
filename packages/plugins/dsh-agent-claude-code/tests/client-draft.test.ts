import { describe, expect, it } from 'vitest'
import { buildInstanceOptions, draftFromInstance, EMPTY_DRAFT } from '../src/client/draft.ts'

describe('Claude Code settings instance draft', () => {
  it('round-trips nullable instance options and lossless environment JSON', () => {
    const env = { A: ' one ', B: 'two\nC=three', CUSTOM: 'x=y' }
    const draft = draftFromInstance({
      displayName: 'Claude (DS)',
      executable: '/opt/claude',
      configDir: null,
      env,
      defaultModel: null,
      defaultMode: 'auto',
      defaultReasoningEffort: 'high',
    })
    expect(draft.configDir).toBe('')
    expect(draft.defaultModel).toBe('')
    expect(draft.envText).toBe(JSON.stringify(env, null, 2))
    const rebuilt = buildInstanceOptions(draft)
    expect(rebuilt).toEqual({
      ok: true,
      value: {
        displayName: 'Claude (DS)',
        executable: '/opt/claude',
        configDir: null,
        env,
        defaultModel: null,
        defaultMode: 'auto',
        defaultReasoningEffort: 'high',
      },
    })
  })

  it('builds normalized instance options from trimmed values and env JSON', () => {
    const result = buildInstanceOptions({
      ...EMPTY_DRAFT,
      displayName: '  Claude (DS)  ',
      executable: '  /opt/claude  ',
      configDir: '   ',
      defaultModel: ' sonnet ',
      envText: '{"ANTHROPIC_BASE_URL":"http://127.0.0.1:1234","CUSTOM":"abc=def"}',
      defaultReasoningEffort: 'low',
    })
    expect(result).toEqual({
      ok: true,
      value: {
        displayName: 'Claude (DS)',
        executable: '/opt/claude',
        configDir: null,
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1234', CUSTOM: 'abc=def' },
        defaultModel: 'sonnet',
        defaultMode: 'default',
        defaultReasoningEffort: 'low',
      },
    })
  })

  it('rejects missing names, invalid env values and unsupported efforts', () => {
    expect(buildInstanceOptions({ ...EMPTY_DRAFT, displayName: '  ' })).toEqual({ ok: false, error: 'displayNameRequired' })
    expect(buildInstanceOptions({ ...EMPTY_DRAFT, displayName: 'Claude', envText: 'NOT_JSON' })).toEqual({ ok: false, error: 'envInvalid' })
    expect(buildInstanceOptions({ ...EMPTY_DRAFT, displayName: 'Claude', envText: '[]' })).toEqual({ ok: false, error: 'envInvalid' })
    expect(buildInstanceOptions({ ...EMPTY_DRAFT, displayName: 'Claude', envText: '{"A":1}' })).toEqual({ ok: false, error: 'envInvalid' })
    expect(buildInstanceOptions({ ...EMPTY_DRAFT, displayName: 'Claude', envText: '{"1BAD":"x"}' })).toEqual({ ok: false, error: 'envInvalid' })
    expect(buildInstanceOptions({ ...EMPTY_DRAFT, displayName: 'Claude', envText: '{"ANTHROPIC_AUTH_TOKEN":"x"}' })).toEqual({ ok: false, error: 'envInvalid' })
    expect(buildInstanceOptions({ ...EMPTY_DRAFT, displayName: 'Claude', configDir: '/tmp/claude', envText: '{"CLAUDE_CONFIG_DIR":"/other"}' })).toEqual({ ok: false, error: 'configDirConflict' })
    expect(buildInstanceOptions({ ...EMPTY_DRAFT, displayName: 'Claude', defaultReasoningEffort: 'off' })).toEqual({ ok: false, error: 'effortInvalid' })
  })
})
