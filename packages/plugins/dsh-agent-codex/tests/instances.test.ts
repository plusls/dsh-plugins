import { describe, expect, it } from 'vitest'
import Schema from '@deepseek-ai/schemastery'
import { Config, instanceEnvironment, resolveInstances } from '../src/instances.ts'

function isSchemaOptions(value: unknown): value is Partial<Schema> {
  return typeof value === 'object' && value !== null
}

describe('Codex instance configuration', () => {
  it('defaults an empty configuration to no instances', () => {
    const config = Config({})
    expect(config.instances.get()).toEqual({})
  })

  it('parses explicit instance options and fills missing defaults on resolution', () => {
    const config = Config({
      instances: {
        codex: { displayName: 'Codex' },
        'codex-ds': {
          displayName: 'Codex (DS)',
          executable: '/opt/codex',
          configDir: '/tmp/codex-ds',
          env: { HTTP_PROXY: 'http://127.0.0.1:1234' },
          defaultModel: 'gpt-6.2-sol',
          defaultMode: 'plan',
          defaultReasoningEfforts: { 'gpt-6.2-sol': 'high', 'gpt-6-luna': 'low' },
        },
        legacy: { displayName: 'Legacy', defaultReasoningEffort: 'high' },
        'legacy-concrete': { displayName: 'Legacy concrete', defaultModel: 'gpt-6.2-sol', defaultReasoningEffort: 'xhigh' },
      },
    })
    expect(resolveInstances(config.instances.get())).toEqual([
      {
        id: 'codex',
        displayName: 'Codex',
        executable: null,
        configDir: null,
        env: {},
        defaultModel: 'default',
        defaultMode: 'default',
        defaultReasoningEfforts: {},
      },
      {
        id: 'codex-ds',
        displayName: 'Codex (DS)',
        executable: '/opt/codex',
        configDir: '/tmp/codex-ds',
        env: { HTTP_PROXY: 'http://127.0.0.1:1234' },
        defaultModel: 'gpt-6.2-sol',
        defaultMode: 'plan',
        defaultReasoningEfforts: { 'gpt-6.2-sol': 'high', 'gpt-6-luna': 'low' },
      },
      {
        id: 'legacy',
        displayName: 'Legacy',
        executable: null,
        configDir: null,
        env: {},
        defaultModel: 'default',
        defaultMode: 'default',
        defaultReasoningEfforts: { default: 'high' },
      },
      {
        id: 'legacy-concrete',
        displayName: 'Legacy concrete',
        executable: null,
        configDir: null,
        env: {},
        defaultModel: 'gpt-6.2-sol',
        defaultMode: 'default',
        defaultReasoningEfforts: { 'gpt-6.2-sol': 'xhigh' },
      },
    ])
  })

  it('rejects invalid ids and invalid option values', () => {
    expect(() => Config({ instances: { Bad: { displayName: 'Bad' } } })).toThrow()
    expect(() => Config({ instances: { '': { displayName: 'Empty' } } })).toThrow()
    expect(() => Config({ instances: { codex: {} } })).toThrow()
    expect(() => Config({ instances: { codex: { displayName: '   ' } } })).toThrow()
    expect(() => Config({ instances: { codex: { displayName: 'Codex', executable: '' } } })).toThrow()
    // @ts-expect-error invalid mode is rejected by the runtime schema
    expect(() => Config({ instances: { codex: { displayName: 'Codex', defaultMode: 'auto' } } })).toThrow()
    // @ts-expect-error invalid effort is rejected by the runtime schema
    expect(() => Config({ instances: { codex: { displayName: 'Codex', defaultReasoningEfforts: { sol: 'off' } } } })).toThrow()
    // @ts-expect-error null override effort is rejected by the runtime schema
    expect(() => Config({ instances: { codex: { displayName: 'Codex', defaultReasoningEfforts: { sol: null } } } })).toThrow()
    expect(() => Config({ instances: { codex: { displayName: 'Codex', env: { 'BAD KEY': 'x' } } } })).toThrow()
    expect(() => Config({ instances: { codex: { displayName: 'Codex', env: { OPENAI_API_KEY: 'x' } } } })).toThrow()
    expect(() => Config({ instances: { codex: { displayName: 'Codex', configDir: '/tmp/codex', env: { CODEX_HOME: '/other' } } } })).toThrow()
    // @ts-expect-error null instance value is rejected by the runtime schema
    expect(() => Config({ instances: { codex: null } })).toThrow()
    // @ts-expect-error null environment value is rejected by the runtime schema
    expect(() => Config({ instances: { codex: { displayName: 'Codex', env: { SAFE: null } } } })).toThrow()
  })

  it('serializes a plain settings schema without transform callbacks', () => {
    const serialized = JSON.stringify(Config.toJSON())
    expect(serialized).toContain('"instances"')
    expect(serialized).not.toContain('"type":"transform"')
    expect(serialized).not.toContain('"callback"')
    const raw: unknown = JSON.parse(serialized)
    if (!isSchemaOptions(raw)) throw new Error('serialized Config is not a schema')
    const rebuilt = new Schema(raw)
    expect(() => rebuilt({ instances: { codex: { displayName: 'Codex' } } })).not.toThrow()
  })

  it('normalizes resolved instances', () => {
    const resolved = resolveInstances({
      'codex-ds': {
        displayName: 'Codex (DS)',
        executable: '  /opt/codex  ',
        configDir: '  /tmp/codex-ds  ',
        env: { HTTP_PROXY: 'http://127.0.0.1:1234' },
        defaultModel: 'gpt-6.2-sol',
        defaultMode: 'read-only',
        defaultReasoningEfforts: { 'gpt-6.2-sol': 'low' },
        defaultReasoningEffort: 'high',
      },
    })
    expect(resolved).toEqual([{
      id: 'codex-ds',
      displayName: 'Codex (DS)',
      executable: '/opt/codex',
      configDir: '/tmp/codex-ds',
      env: { HTTP_PROXY: 'http://127.0.0.1:1234' },
      defaultModel: 'gpt-6.2-sol',
      defaultMode: 'read-only',
      defaultReasoningEfforts: { 'gpt-6.2-sol': 'low' },
    }])
  })

  it('builds the instance process environment', () => {
    const env = instanceEnvironment({
      configDir: '/tmp/codex-ds',
      env: { HTTP_PROXY: 'http://127.0.0.1:1234' },
    }, { PATH: '/bin', CODEX_HOME: '/old' })
    expect(env['HTTP_PROXY']).toBe('http://127.0.0.1:1234')
    expect(env['CODEX_HOME']).toBe('/tmp/codex-ds')
    expect(env['PATH']).toBe('/bin')
    const inherited = instanceEnvironment({ configDir: null, env: { CODEX_HOME: '/custom' } }, { PATH: '/bin' })
    expect(inherited['CODEX_HOME']).toBe('/custom')
    const none = instanceEnvironment({ configDir: null, env: {} }, { PATH: '/bin' })
    expect(none['CODEX_HOME']).toBeUndefined()
  })
})
