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
          disableNativeSubagents: false,
        },
      },
    })
    expect(resolveInstances(config.instances.get(), '/home/test')).toEqual([
      {
        id: 'codex',
        displayName: 'Codex',
        executable: null,
        configDir: null,
        env: {},
        defaultModel: null,
        defaultMode: 'default',
        defaultReasoningEfforts: {},
        disableNativeSubagents: true,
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
        disableNativeSubagents: false,
      },
    ])
  })

  it('accepts auto review as the default mode', () => {
    const config = Config({
      instances: { codex: { displayName: 'Codex', defaultMode: 'auto-review' } },
    })
    expect(resolveInstances(config.instances.get(), '/home/test')[0]?.defaultMode).toBe(
      'auto-review',
    )
  })

  it('rejects invalid ids and invalid option values', () => {
    expect(() => Config({ instances: { Bad: { displayName: 'Bad' } } })).toThrow()
    expect(() => Config({ instances: { '': { displayName: 'Empty' } } })).toThrow()
    expect(() => Config({ instances: { codex: {} } })).toThrow()
    expect(() => Config({ instances: { codex: { displayName: '   ' } } })).toThrow()
    expect(() =>
      Config({ instances: { codex: { displayName: 'Codex', executable: '' } } }),
    ).toThrow()
    expect(() =>
      Config({
        instances: {
          codex: {
            displayName: 'Codex',
            // @ts-expect-error 运行期 schema 会拒绝非法模式
            defaultMode: 'auto',
          },
        },
      }),
    ).toThrow()
    expect(() =>
      Config({
        instances: {
          codex: {
            displayName: 'Codex',
            defaultReasoningEfforts: {
              // @ts-expect-error 运行期 schema 会拒绝非法推理强度
              sol: 'off',
            },
          },
        },
      }),
    ).toThrow()
    expect(() =>
      Config({
        instances: {
          codex: {
            displayName: 'Codex',
            defaultReasoningEfforts: {
              // @ts-expect-error 运行期 schema 会拒绝为空的推理强度覆盖
              sol: null,
            },
          },
        },
      }),
    ).toThrow()
    expect(() =>
      Config({ instances: { codex: { displayName: 'Codex', env: { 'BAD KEY': 'x' } } } }),
    ).toThrow()
    expect(() =>
      Config({ instances: { codex: { displayName: 'Codex', env: { OPENAI_API_KEY: 'x' } } } }),
    ).toThrow()
    expect(() =>
      Config({
        instances: {
          codex: { displayName: 'Codex', configDir: '/tmp/codex', env: { CODEX_HOME: '/other' } },
        },
      }),
    ).toThrow()
    expect(() =>
      Config({
        // @ts-expect-error 运行期 schema 会拒绝为空的实例值
        instances: { codex: null },
      }),
    ).toThrow()
    expect(() =>
      Config({
        instances: {
          codex: {
            displayName: 'Codex',
            env: {
              // @ts-expect-error 运行期 schema 会拒绝为空的环境变量值
              SAFE: null,
            },
          },
        },
      }),
    ).toThrow()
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
    const resolved = resolveInstances(
      {
        'codex-ds': {
          displayName: 'Codex (DS)',
          executable: '  /opt/codex  ',
          configDir: '  /tmp/codex-ds  ',
          env: { HTTP_PROXY: 'http://127.0.0.1:1234' },
          defaultModel: '  gpt-6.2-sol  ',
          defaultMode: 'read-only',
          defaultReasoningEfforts: { 'gpt-6.2-sol': 'low' },
          disableNativeSubagents: false,
        },
      },
      '/home/test',
    )
    expect(resolved).toEqual([
      {
        id: 'codex-ds',
        displayName: 'Codex (DS)',
        executable: '/opt/codex',
        configDir: '/tmp/codex-ds',
        env: { HTTP_PROXY: 'http://127.0.0.1:1234' },
        defaultModel: 'gpt-6.2-sol',
        defaultMode: 'read-only',
        defaultReasoningEfforts: { 'gpt-6.2-sol': 'low' },
        disableNativeSubagents: false,
      },
    ])
  })

  it('rejects blank normalized values and trims model ids', () => {
    expect(() =>
      resolveInstances(
        {
          codex: {
            displayName: 'Codex',
            executable: '   ',
            env: {},
            defaultMode: 'default',
            defaultReasoningEfforts: {},
            disableNativeSubagents: true,
          },
        },
        '/home/test',
      ),
    ).toThrow(/invalid Codex instance/)
    expect(
      resolveInstances(
        {
          codex: {
            displayName: 'Codex',
            defaultModel: '  gpt-6.2-sol  ',
            env: {},
            defaultMode: 'default',
            defaultReasoningEfforts: { 'gpt-6.2-sol': 'low' },
            disableNativeSubagents: true,
          },
        },
        '/home/test',
      )[0]?.defaultModel,
    ).toBe('gpt-6.2-sol')
  })

  it('builds the instance process environment', () => {
    const env = instanceEnvironment(
      {
        configDir: '/tmp/codex-ds',
        env: { HTTP_PROXY: 'http://127.0.0.1:1234' },
      },
      { PATH: '/bin', CODEX_HOME: '/old' },
    )
    expect(env['HTTP_PROXY']).toBe('http://127.0.0.1:1234')
    expect(env['CODEX_HOME']).toBe('/tmp/codex-ds')
    expect(env['PATH']).toBe('/bin')
    const inherited = instanceEnvironment(
      { configDir: null, env: { CODEX_HOME: '/custom' } },
      { PATH: '/bin' },
    )
    expect(inherited['CODEX_HOME']).toBe('/custom')
    const none = instanceEnvironment({ configDir: null, env: {} }, { PATH: '/bin' })
    expect(none['CODEX_HOME']).toBeUndefined()
  })
})
