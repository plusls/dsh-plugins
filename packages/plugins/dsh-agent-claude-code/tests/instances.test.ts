import { describe, expect, it } from 'vitest'
import Schema from '@deepseek-ai/schemastery'
import { Config, instanceEnvironment, resolveInstances } from '../src/instances.ts'

function isSchemaOptions(value: unknown): value is Partial<Schema> {
  return typeof value === 'object' && value !== null
}

describe('Claude Code instance configuration', () => {
  it('defaults an empty configuration to no instances', () => {
    const config = Config({})
    expect(config.instances.get()).toEqual({})
  })

  it('parses explicit instance options and fills missing defaults on resolution', () => {
    const config = Config({
      instances: {
        claude: { displayName: 'Claude' },
        'claude-ds': {
          displayName: 'Claude (DS)',
          executable: '/opt/claude',
          configDir: '/tmp/claude-ds',
          env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1234' },
          defaultModel: 'sonnet',
          defaultMode: 'auto',
          defaultReasoningEffort: 'high',
        },
      },
    })
    expect(resolveInstances(config.instances.get())).toEqual([
      {
        id: 'claude',
        displayName: 'Claude',
        executable: null,
        configDir: null,
        env: {},
        defaultModel: null,
        defaultMode: 'default',
        defaultReasoningEffort: null,
      },
      {
        id: 'claude-ds',
        displayName: 'Claude (DS)',
        executable: '/opt/claude',
        configDir: '/tmp/claude-ds',
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1234' },
        defaultModel: 'sonnet',
        defaultMode: 'auto',
        defaultReasoningEffort: 'high',
      },
    ])
  })

  it('rejects invalid ids and invalid option values', () => {
    expect(() => Config({ instances: { Bad: { displayName: 'Bad' } } })).toThrow()
    expect(() => Config({ instances: { '': { displayName: 'Empty' } } })).toThrow()
    expect(() => Config({ instances: { claude: {} } })).toThrow()
    expect(() => Config({ instances: { claude: { displayName: '   ' } } })).toThrow()
    expect(() => Config({ instances: { claude: { displayName: 'Claude', executable: '' } } })).toThrow()
    // @ts-expect-error invalid mode is rejected by the runtime schema
    expect(() => Config({ instances: { claude: { displayName: 'Claude', defaultMode: 'bypassPermissions' } } })).toThrow()
    // @ts-expect-error invalid effort is rejected by the runtime schema
    expect(() => Config({ instances: { claude: { displayName: 'Claude', defaultReasoningEffort: 'off' } } })).toThrow()
    expect(() => Config({ instances: { claude: { displayName: 'Claude', env: { 'BAD KEY': 'x' } } } })).toThrow()
    expect(() => Config({ instances: { claude: { displayName: 'Claude', env: { ANTHROPIC_AUTH_TOKEN: 'x' } } } })).toThrow()
    expect(() => Config({ instances: { claude: { displayName: 'Claude', configDir: '/tmp/claude', env: { CLAUDE_CONFIG_DIR: '/other' } } } })).toThrow()
    // @ts-expect-error null instance value is rejected by the runtime schema
    expect(() => Config({ instances: { claude: null } })).toThrow()
    // @ts-expect-error null environment value is rejected by the runtime schema
    expect(() => Config({ instances: { claude: { displayName: 'Claude', env: { SAFE: null } } } })).toThrow()
  })

  it('serializes a plain settings schema without transform callbacks', () => {
    const serialized = JSON.stringify(Config.toJSON())
    expect(serialized).toContain('"instances"')
    expect(serialized).not.toContain('"type":"transform"')
    expect(serialized).not.toContain('"callback"')
    const raw: unknown = JSON.parse(serialized)
    if (!isSchemaOptions(raw)) throw new Error('serialized Config is not a schema')
    const rebuilt = new Schema(raw)
    expect(() => rebuilt({ instances: { claude: { displayName: 'Claude' } } })).not.toThrow()
  })

  it('normalizes resolved instances', () => {
    const resolved = resolveInstances({
      'claude-ds': {
        displayName: 'Claude (DS)',
        executable: '  /opt/claude  ',
        configDir: '  /tmp/claude-ds  ',
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1234' },
        defaultModel: 'sonnet',
        defaultMode: 'auto',
        defaultReasoningEffort: 'low',
      },
    })
    expect(resolved).toEqual([{
      id: 'claude-ds',
      displayName: 'Claude (DS)',
      executable: '/opt/claude',
      configDir: '/tmp/claude-ds',
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1234' },
      defaultModel: 'sonnet',
      defaultMode: 'auto',
      defaultReasoningEffort: 'low',
    }])
  })

  it('builds the instance process environment', () => {
    const env = instanceEnvironment({
      configDir: '/tmp/claude-ds',
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1234' },
    }, { PATH: '/bin', CLAUDE_CODE_ENTRYPOINT: 'host' })
    expect(env['ANTHROPIC_BASE_URL']).toBe('http://127.0.0.1:1234')
    expect(env['CLAUDE_CONFIG_DIR']).toBe('/tmp/claude-ds')
    expect(env['CLAUDE_CODE_ENTRYPOINT']).toBe('host')
    expect(env['CLAUDE_CODE_ENTRYPOINT_ON_REQUESTS']).toBe('cli')
    expect(env['PATH']).toBe('/bin')
    const inherited = instanceEnvironment({ configDir: null, env: {} }, { PATH: '/bin' })
    expect(inherited['CLAUDE_CONFIG_DIR']).toBeUndefined()
    expect(inherited['CLAUDE_CODE_ENTRYPOINT']).toBe('cli')
  })
})
