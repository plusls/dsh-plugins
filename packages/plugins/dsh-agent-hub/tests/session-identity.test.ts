/** 会话运行时分流判定单元测试。 */

import { describe, expect, it } from 'vitest'
import {
  isAdapterSessionRouting,
  isEarlyStageHubAdapterSessionId,
  type SessionIdentityRelations,
} from '../src/host/session-identity.ts'
import { storedSessionRecordSchema } from '../src/shared/schema/storage.ts'

const nativeRecord = storedSessionRecordSchema.parse({
  checkout_id: 'checkout-1',
  created_at: 1,
  adapter_type: null,
  adapter_id: null,
  origin: null,
})
const adapterRecord = storedSessionRecordSchema.parse({
  checkout_id: 'checkout-1',
  created_at: 1,
  adapter_type: 'fake',
  adapter_id: 'fake-a',
  origin: { kind: 'new' },
})

function relationsOf(record?: typeof nativeRecord): SessionIdentityRelations {
  return {
    sessionRecord: (sessionId) =>
      sessionId === 'session-1' || sessionId === 'hub-fake-1' ? record : undefined,
  }
}

describe('session identity', () => {
  it('routes adapter records, live instances and reserved namespace away from native paths', () => {
    expect(isAdapterSessionRouting(relationsOf(), 'session-1')).toBe(false)
    expect(isAdapterSessionRouting(relationsOf(), 'session-1', { live: true })).toBe(true)
    expect(isAdapterSessionRouting(relationsOf(nativeRecord), 'session-1')).toBe(false)
    expect(isAdapterSessionRouting(relationsOf(adapterRecord), 'session-1')).toBe(true)
    expect(isAdapterSessionRouting(relationsOf(nativeRecord), 'hub-fake-1')).toBe(true)
    expect(isAdapterSessionRouting(relationsOf(), 'hub-fake-1')).toBe(true)
    expect(isEarlyStageHubAdapterSessionId('hub-fake-1')).toBe(true)
    expect(isEarlyStageHubAdapterSessionId('session-1')).toBe(false)
  })
})
