import { brandString } from '@deepseek-ai/dsh-brand'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { inject as clientInject, install } from '../src/client/index.ts'
import { describe, expect, it } from 'vitest'
import { thresholdFor } from '../src/threshold.ts'
import { createMeter } from '../src/client/meter.ts'

const flash = { provider: 'ds', model: 'deepseek-flash' }
const astra = { provider: 'openai', model: 'gpt-6.3-astra' }
const policy = {
  auto: true,
  thresholdRatio: 0.9,
  headroomTokens: 32_768,
  retainTail: false,
  retainRatio: 0.16,
  maxTokens: 65_536,
  minSummaryTokens: 16_384,
  summarizationProvider: '',
  modelPolicies: [
    { ...flash, thresholdRatio: 0.256 },
    { ...astra, thresholdRatio: 0.24 },
  ],
}

describe('当前会话的压缩策略', () => {
  it.each([
    [flash, 1_000_000, 256_000],
    [astra, 1_050_000, 252_000],
    [{ ...flash, provider: 'other' }, 1_000_000, 900_000],
    [{ ...flash, model: 'small' }, 128_000, 95_232],
    [flash, 32_768, null],
  ] as const)('按 provider 和 model 匹配策略并预留空间 %o，窗口 %i', (route, window, expected) => {
    const result = thresholdFor({ config: policy }, route, window, 0)
    expect(result).toBe(expected)
  })

  it('自动压缩关闭时不计算阈值', () => {
    const engine = { config: { ...policy, auto: false } }
    expect(thresholdFor(engine, flash, 1_000_000, 0)).toBeNull()
  })

  it('模型覆盖的保留比例替换全局绝对保留量', () => {
    const engine = {
      config: {
        ...policy,
        retainTail: true,
        headroomTokens: 0,
        retainRatio: undefined,
        retainTokens: 200_000,
        maxTokens: 8_192,
        minSummaryTokens: 1,
        modelPolicies: [{ ...flash, thresholdRatio: 0.6, retainRatio: 0.2 }],
      },
    }
    expect(thresholdFor(engine, flash, 2_000, 0)).toBe(1_200)
  })

  it('尾部保留比例没有可用的消息空间时不显示阈值', () => {
    const engine = { config: { ...policy, retainTail: true, modelPolicies: [] } }
    expect(thresholdFor(engine, flash, 128_000, 128_000)).toBeNull()
  })

  it.each([
    ['摘要空间不足', { thresholdRatio: 0.95, headroomTokens: 8_192 }],
    ['保留尾部不可行', { retainTail: true, retainTokens: 100_000 }],
  ] as const)('%s 时不显示不会执行的阈值', (_, changes) => {
    expect(
      thresholdFor({ config: { ...policy, ...changes, modelPolicies: [] } }, flash, 128_000, 0),
    ).toBeNull()
  })
})

function source<T>(value: T) {
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (notify: () => void) => {
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
    set: (next: T) => {
      value = next
      for (const notify of listeners) notify()
    },
  }
}

const original = { contextWindow: 1_000_000, projectedTokens: 84_000 }
function example({
  selection = { next: flash },
  preset = null,
  running = false,
}: { selection?: unknown; preset?: string | null; running?: boolean } = {}) {
  const pressure = source({ ...original })
  const model = source(selection)
  const agentPreset = source<string | null>(preset)
  const refresh = source(0)
  const session = source({ running, openState: 'open' as const })
  const pending: Array<ReturnType<typeof Promise.withResolvers<number | null>>> = []
  const meter = createMeter(
    { pressure, selection: model, preset: agentPreset, refresh, session },
    () => {
      const result = Promise.withResolvers<number | null>()
      pending.push(result)
      return result.promise
    },
  )
  return { meter, pressure, selection: model, preset: agentPreset, refresh, session, pending }
}

describe('原生输入框的上下文用量', () => {
  it('声明模型目录服务，避免真实 Client 运行时撤下原生输入框', () => {
    expect(clientInject).toContain('modelDirectories')
  })

  it('只改显示分母，保留原始用量和引用稳定性，用量变化时不重新查询', async () => {
    const { meter, pressure, pending } = example()
    const before = pressure.getSnapshot()
    const readings: unknown[] = []
    const stop = meter.subscribe(() => readings.push(meter.getSnapshot()))
    expect(meter.getSnapshot()).toBe(before)
    pending[0]!.resolve(256_000)
    await pending[0]!.promise
    expect(meter.active()).toBe(true)
    expect(readings.at(-1)).toEqual({ ...original, contextWindow: 256_000 })
    expect(meter.getSnapshot()).toBe(readings.at(-1))
    expect(pressure.getSnapshot()).toEqual(original)
    pressure.set({ ...original, projectedTokens: 77_153 })
    expect(readings.at(-1)).toEqual({ contextWindow: 256_000, projectedTokens: 77_153 })
    expect(pending).toHaveLength(1)
    stop()
  })

  it('切换模型后不沿用旧分母，迟到的结果不能覆盖当前读数', async () => {
    const { meter, selection, pending, pressure } = example()
    const stop = meter.subscribe(() => {})
    selection.set({ next: astra })
    pending[1]!.resolve(252_000)
    await pending[1]!.promise
    pending[0]!.resolve(256_000)
    await pending[0]!.promise
    expect(meter.getSnapshot()).toEqual({ ...original, contextWindow: 252_000 })
    selection.set({ next: flash })
    expect(meter.getSnapshot()).toBe(pressure.getSnapshot())
    stop()
    pending[2]!.resolve(256_000)
    await pending[2]!.promise
    expect(meter.getSnapshot()).toBe(pressure.getSnapshot())
  })

  it('冷会话恢复运行后才有引擎，恢复前保留原生读数', async () => {
    const { meter, session, pressure, pending } = example()
    const stop = meter.subscribe(() => {})
    pending[0]!.resolve(null)
    await pending[0]!.promise
    expect(meter.getSnapshot()).toBe(pressure.getSnapshot())
    session.set({ running: true, openState: 'open' })
    pending[1]!.resolve(256_000)
    await pending[1]!.promise
    expect(meter.getSnapshot()).toEqual({ ...original, contextWindow: 256_000 })
    stop()
  })

  it('使用目录默认模型，并在 preset 或模型目录刷新时重新读取', async () => {
    const { meter, pressure, preset, refresh, pending } = example({
      selection: { current: flash },
      preset: 'first',
      running: true,
    })
    const stop = meter.subscribe(() => {})
    pending[0]!.resolve(256_000)
    await pending[0]!.promise
    preset.set('second')
    pending[1]!.resolve(null)
    await pending[1]!.promise
    expect(meter.getSnapshot()).toBe(pressure.getSnapshot())
    refresh.set(1)
    pending[2]!.resolve(252_000)
    await pending[2]!.promise
    expect(meter.getSnapshot()).toEqual({ ...original, contextWindow: 252_000 })
    stop()
  })

  it('启停只改变输入框的上下文用量，保留明细和无会话时的输入框', async () => {
    const pressure = source(original)
    const selection = source({ next: flash })
    const breakdown = source({ systemTokens: 12_000, toolsTokens: 20_000, messageTokens: 52_000 })
    const projections = new Map<string, ObservableSnapshot<unknown>>([
      ['contextPressure', pressure],
      ['modelSelection', selection],
      ['contextBreakdown', breakdown],
      ['agentPreset', source(null)],
    ])
    const session = {
      ...source({ running: true, openState: 'open' as const }),
      projections: { faceOf: (key: string) => projections.get(key)! },
    }
    const native = { keyboard: {}, keyedHooks: { access: () => source(true) } }
    const inject = () => native
    const bar: Parameters<typeof install>[1] = { inject, locale: 'conversation' }
    const result = Promise.withResolvers<number | null>()
    const locale = source({ active: 'zh', revision: 1, locales: [] })
    const directory = source({ current: flash })
    const disable = install(
      {
        sessions: { binding: () => ({ session }) },
        modelDirectories: {
          directoryFor: () => ({ store: directory }),
          catalogState: source(0),
        },
        uiSession: { provide: () => () => {} },
        locale: {
          ...locale,
          bind: (ns: string) => (key: string) => ns + '.' + key,
          register: () => () => {},
        },
      },
      bar,
      () => () => result.promise,
    )
    expect(bar.inject!(undefined)).toBe(native)
    const id = brandString<SessionId>('s1')
    const props = bar.inject!(id)
    expect(props.keyboard).toBe(native.keyboard)
    expect(props.keyedHooks!.access).toBe(native.keyedHooks.access)
    const projection = props.keyedHooks!.projection!
    expect(projection('contextBreakdown')).toBe(breakdown)
    const reading = projection('contextPressure')!
    const stop = reading.subscribe(() => {})
    expect(props.t!('context.aria')).toBe('conversation.context.aria')
    result.resolve(256_000)
    await result.promise
    expect(reading.getSnapshot()).toEqual({ ...original, contextWindow: 256_000 })
    expect(session.projections.faceOf('contextPressure').getSnapshot()).toBe(original)
    expect(props.t!('context.aria')).toBe('compaction-meter.context.aria')
    expect(props.t!('context.system')).toBe('conversation.context.system')
    locale.set({ active: 'en', revision: 2, locales: [] })
    expect(bar.inject!(id).keyedHooks!.projection!('contextPressure')).toBe(reading)
    stop()
    disable()
    expect(bar.inject).toBe(inject)
  })
})
