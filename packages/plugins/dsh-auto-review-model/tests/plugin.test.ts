import { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import * as plugin from '../src/index.ts'

async function* noChunks(): AsyncGenerator<StreamChunk> {
  yield* [] as StreamChunk[]
}

function conversationOptions(): GenerateOptions {
  return { provider: 'main-provider', model: 'main-model', messages: [] }
}

function reviewOptions(): GenerateOptions {
  return {
    provider: 'main-provider',
    model: 'main-model',
    system: 'policy',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'env' }] }],
    temperature: 0,
    purpose: 'auto-review',
  }
}

interface Harness {
  readonly seen: GenerateOptions[]
  dispatch: (options: GenerateOptions) => AsyncIterable<StreamChunk>
  dispose: () => Promise<void>
}

async function harness(config: Record<string, string> = {}): Promise<Harness> {
  const ctx = new Context()
  const seen: GenerateOptions[] = []
  const adapter = {
    stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      seen.push(options)
      return noChunks()
    },
  }
  // 假 llm 也必须像 LlmRuntime 一样重新进入 waterfall，否则插件的克隆请求不会重入，
  // 防递归用例就覆盖不到 WeakSet 守卫。
  const llm = {
    stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      return ctx.waterfall('llm/stream', options, () => adapter.stream(options))
    },
  }
  const serviceName: string = 'llm'
  ctx.provide(serviceName, llm)
  await ctx.plugin(plugin, config)
  return {
    seen,
    dispatch: (options) => llm.stream(options),
    dispose: () => ctx.fiber.dispose(),
  }
}

async function drain(stream: AsyncIterable<StreamChunk>): Promise<void> {
  for await (const chunk of stream) {
    // 审查流的内容不影响本插件的断言，消费到终止分片即可。
    if (chunk.type === 'finish') break
  }
}

describe('apply', () => {
  it('declares the llm service as its only requirement', () => {
    expect(plugin.inject).toEqual(['llm'])
  })

  it('routes a review request to the configured model once', async () => {
    const h = await harness({ provider: 'review', model: 'review-model', reasoningEffort: 'high' })
    try {
      await drain(h.dispatch(reviewOptions()))
      expect(h.seen).toHaveLength(1)
      expect(h.seen[0]?.provider).toBe('review')
      expect(h.seen[0]?.model).toBe('review-model')
      expect(h.seen[0]?.reasoningEffort).toBe('high')
      expect(h.seen[0]?.purpose).toBe('auto-review')
      expect(h.seen[0]?.temperature).toBe(0)
      expect(h.seen[0]?.maxTokens).toBe(32768)
    } finally {
      await h.dispose()
    }
  })

  it('keeps the configured effort optional', async () => {
    const h = await harness({ provider: 'review', model: 'review-model' })
    try {
      await drain(h.dispatch(reviewOptions()))
      expect(h.seen[0]?.provider).toBe('review')
      expect(h.seen[0]?.reasoningEffort).toBeUndefined()
    } finally {
      await h.dispose()
    }
  })

  it('leaves conversation requests on their own route', async () => {
    const h = await harness({ provider: 'review', model: 'review-model' })
    try {
      await drain(h.dispatch(conversationOptions()))
      expect(h.seen).toHaveLength(1)
      expect(h.seen[0]?.provider).toBe('main-provider')
      expect(h.seen[0]?.model).toBe('main-model')
    } finally {
      await h.dispose()
    }
  })

  it('passes review requests through when nothing is configured', async () => {
    const h = await harness()
    try {
      await drain(h.dispatch(reviewOptions()))
      expect(h.seen).toHaveLength(1)
      expect(h.seen[0]?.provider).toBe('main-provider')
      expect(h.seen[0]?.model).toBe('main-model')
    } finally {
      await h.dispose()
    }
  })

  it('refuses a partial configuration instead of silently falling back', async () => {
    const h = await harness({ provider: 'review' })
    try {
      expect(() => h.dispatch(reviewOptions())).toThrow(/provider and model/)
      expect(h.seen).toHaveLength(0)
    } finally {
      await h.dispose()
    }
  })

  it('does not rewrite its own cloned request again', async () => {
    const h = await harness({ provider: 'review', model: 'review-model' })
    try {
      await drain(h.dispatch(reviewOptions()))
      // 克隆请求会重新进入 waterfall；没有 WeakSet 标记时这里会无限递归。
      expect(h.seen).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })
})
