/** 会话运行时分流判定单元测试。 */

import { describe, expect, it } from 'vitest'
import {
  isAdapterSessionRouting,
  isEarlyStageHubAdapterSessionId,
  type SessionIdentityRelations,
} from '../src/host/session-identity.ts'
import { adapterSessionRecordSchema } from '../src/shared/schema/storage.ts'

const adapterRecord = adapterSessionRecordSchema.parse({
  adapterType: 'fake',
  adapterId: 'fake-a',
  origin: { kind: 'new' },
  createdAt: 1,
})

function relationsOf(record?: typeof adapterRecord): SessionIdentityRelations {
  return {
    adapterSession: (sessionId) =>
      sessionId === 'session-1' || sessionId === 'hub-fake-1' ? record : undefined,
  }
}

describe('session identity', () => {
  it('routes adapter records, live instances and reserved namespace away from native paths', () => {
    expect(isAdapterSessionRouting(relationsOf(), 'session-1')).toBe(false)
    expect(isAdapterSessionRouting(relationsOf(), 'session-1', { live: true })).toBe(true)
    expect(isAdapterSessionRouting(relationsOf(adapterRecord), 'session-1')).toBe(true)
    expect(isAdapterSessionRouting(relationsOf(adapterRecord), 'other-session')).toBe(false)
    expect(isAdapterSessionRouting(relationsOf(), 'hub-fake-1')).toBe(true)
    expect(isEarlyStageHubAdapterSessionId('hub-fake-1')).toBe(true)
    expect(isEarlyStageHubAdapterSessionId('session-1')).toBe(false)
  })
})
