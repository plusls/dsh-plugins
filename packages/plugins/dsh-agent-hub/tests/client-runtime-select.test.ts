/** 运行时控件可见性测试：隐藏会话的伪造 origin 不应隐藏草稿或 adapter 控件。 */

import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { HubDraftSessionView } from '../src/shared/schema/hub.ts'
import { runtimeControlVisible } from '../src/client/runtime-visibility.ts'

function summary(sessionId: string, origin?: SessionSummary['origin']): SessionSummary {
  return {
    id: brandString<SessionId>(sessionId),
    displayTitle: sessionId,
    running: false,
    retainedBy: {},
    blank: true,
    updatedAt: 1,
    cwd: '/repo',
    ...(origin === undefined ? {} : { origin }),
  }
}

const draft: HubDraftSessionView = {
  sessionId: 'agent-draft',
  runtime: { kind: 'dsh' },
  owner: { kind: 'agent', sessionId: 'parent' },
  config: null,
}

describe('RuntimeSelect visibility', () => {
  it('shows the runtime selector for a hidden agent draft with forged subagent origin', () => {
    expect(runtimeControlVisible(summary('agent-draft', 'subagent'), undefined, draft)).toBe(true)
  })

  it('shows the runtime badge for a hidden adapter session with forged subagent origin', () => {
    const adapter = { adapterType: 'fake', adapterId: 'fake', adapterLabel: 'Fake' }
    expect(runtimeControlVisible(summary('child', 'subagent'), adapter, undefined)).toBe(true)
  })

  it('hides the runtime control for native subagent sessions and missing summaries', () => {
    expect(runtimeControlVisible(summary('subagent', 'subagent'), undefined, undefined)).toBe(false)
    expect(runtimeControlVisible(undefined, undefined, draft)).toBe(false)
  })
})
