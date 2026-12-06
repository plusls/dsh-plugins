import { describe, expect, it } from 'vitest'
import { EMPTY_DAY } from '../src/host/stats.ts'
import { typingSpeedOf } from '../src/client/state.ts'

describe('typingSpeedOf', () => {
  it('divides typed characters by active typing time', () => {
    expect(typingSpeedOf({ ...EMPTY_DAY, typedChars: 30, activeTypingMs: 10_000 })).toBeCloseTo(3)
  })

  it('has no speed without active typing time', () => {
    expect(typingSpeedOf({ ...EMPTY_DAY, typedChars: 30 })).toBeUndefined()
  })
})