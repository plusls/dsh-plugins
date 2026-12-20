import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { resolveReviewerRoute, rewriteReviewRequest } from '../src/review-route.ts'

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

describe('resolveReviewerRoute', () => {
  it('treats an empty configuration as disabled', () => {
    expect(resolveReviewerRoute({ provider: '', model: '', reasoningEffort: '' })).toBeUndefined()
    expect(
      resolveReviewerRoute({ provider: '  ', model: ' ', reasoningEffort: '' }),
    ).toBeUndefined()
  })

  it('trims the configured values', () => {
    expect(
      resolveReviewerRoute({ provider: ' review ', model: ' model ', reasoningEffort: ' high ' }),
    ).toEqual({ provider: 'review', model: 'model', reasoningEffort: 'high' })
  })

  it('omits the effort when it is not configured', () => {
    expect(
      resolveReviewerRoute({ provider: 'review', model: 'model', reasoningEffort: '' }),
    ).toEqual({ provider: 'review', model: 'model' })
  })

  it.each([
    ['provider only', { provider: 'review', model: '', reasoningEffort: '' }],
    ['model only', { provider: '', model: 'model', reasoningEffort: '' }],
    ['effort only', { provider: '', model: '', reasoningEffort: 'high' }],
  ] as const)('refuses a partial configuration (%s)', (_label, config) => {
    expect(() => resolveReviewerRoute(config)).toThrow(/provider and model/)
  })
})

describe('rewriteReviewRequest', () => {
  it('replaces the route and keeps every other field untouched', () => {
    const original = reviewOptions()
    const rewritten = rewriteReviewRequest(original, {
      provider: 'review',
      model: 'review-model',
      reasoningEffort: 'high',
    })
    expect(rewritten).not.toBe(original)
    expect(rewritten.provider).toBe('review')
    expect(rewritten.model).toBe('review-model')
    expect(rewritten.reasoningEffort).toBe('high')
    expect(rewritten.system).toBe(original.system)
    expect(rewritten.messages).toBe(original.messages)
    expect(rewritten.temperature).toBe(0)
    expect(rewritten.purpose).toBe('auto-review')
  })

  it('sets the max output tokens to 32k', () => {
    const rewritten = rewriteReviewRequest(
      { ...reviewOptions(), maxTokens: 1024 },
      { provider: 'review', model: 'review-model' },
    )
    expect(rewritten.maxTokens).toBe(32 * 1024)
  })

  it('leaves the original frozen request untouched', () => {
    const original = Object.freeze(reviewOptions())
    rewriteReviewRequest(original, { provider: 'review', model: 'review-model' })
    expect(original.provider).toBe('main-provider')
    expect(original.model).toBe('main-model')
  })

  it('freezes the copy when the original was frozen', () => {
    const frozen = Object.freeze(reviewOptions())
    const rewritten = rewriteReviewRequest(frozen, { provider: 'review', model: 'review-model' })
    expect(Object.isFrozen(rewritten)).toBe(true)
  })

  it('leaves an unfrozen request unfrozen so hand-built callers keep ownership', () => {
    const rewritten = rewriteReviewRequest(reviewOptions(), {
      provider: 'review',
      model: 'review-model',
    })
    expect(Object.isFrozen(rewritten)).toBe(false)
  })
})
